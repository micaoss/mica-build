import { spawnSync } from 'node:child_process'
import { createPrivateKey } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { artifactFile, packSupport, type ContentSigning } from './component-build.ts'
import { canonicalJson, componentId, type BootIdentity, type KernelComponent } from './components.ts'
import type { Toolbox } from './toolbox.ts'
import { REPO_ROOT } from './paths.ts'
import { parseBoardEnv } from './verify-package.ts'
import { firmwareTarget, parseFirmware, type Firmware } from './firmware.ts'
import { Signer } from '../shared/update-envelope.ts'
import { loadBoardFacts, type Profile } from './board-facts.ts'
import { BACKENDS } from './backends/index.ts'
import { FIRMWARE_FORMATS } from './firmware-formats.ts'
import { kernelFloorRefusal } from '../boards/kernel-features.ts'
import { MODULE_SIG_ENFORCEMENT, signsModules, untrustedSigner } from './module-signing.ts'
import { ARCH, type Arch } from '../rootfs/runtime/arch.ts'
import { coreCarriesDataEncryption, type DataEncryption, policyProblem } from '../product/data-encryption.ts'
import { type Watchdog, watchdogProblem } from '../product/watchdog.ts'
import { hostPath } from '../shared/host-path.ts'
import { finishPrepared, readPrepared, signingWork } from './prepared.ts'
import { loadLayout, partitionOf } from './file-layout.ts'

export type { Profile }

const BOOT_TOOLS = { X64: 'ai-agent/mica-boot-tools-amd64', AA64: 'ai-agent/mica-boot-tools-arm64' }
const FIT_TOOLS = 'ai-agent/mica-fit-tools'

// Every EFI packaging tools image is linux/amd64 (src/boot/build-tools.ts; the target selects only the EFI ABI it
// packs), so on an arm64 host it runs under emulation: the platform is named and the budget covers it. The FIT
// tools image runs on the platform of the board's own U-Boot host tools (src/product/build.ts), read off the image.
const TOOLS_PLATFORM = 'linux/amd64'
const DOCKER_TIMEOUT_MS = 1800000

function docker(args: string[]) {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: DOCKER_TIMEOUT_MS })
  if (result.error || result.signal) throw new Error(`Boot packaging failed: docker ${args[0]} ${result.signal ? `was killed by ${result.signal} after the ${DOCKER_TIMEOUT_MS} ms budget` : result.error!.message}`)
  if (result.status !== 0) throw new Error(`Boot packaging failed: ${result.stderr}`)
  return result.stdout.trim()
}

/**
 * The packager a kernel component names: the pinned inputs of its tools image (the label mica.boot.inputs,
 * src/boot/build-tools.ts and src/product/build.ts), never the local image id, which a rebuild of the same
 * inputs moves.
 */
export function packagerInputs(image: string) {
  const inputs = docker(['image', 'inspect', '--format', '{{index .Config.Labels "mica.boot.inputs"}}', image])
  if (!/^[0-9a-f]{64}$/.test(inputs)) throw new Error(`Packaging tools image ${image} carries no mica.boot.inputs label; rebuild it with src/boot/build-tools.ts`)
  return inputs
}

/** The platform the FIT tools image was built for. */
function fitToolsPlatform(): string {
  const arch = docker(['image', 'inspect', '--format', '{{.Architecture}}', FIT_TOOLS])
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error(`Unsupported FIT tools architecture: ${arch}`)
  return `linux/${arch}`
}

/** `docker run` of a packaging tools image, on the platform that image is built for. */
function runTools(image: string, mounts: string[], command: string[], platform = TOOLS_PLATFORM) {
  return docker(['run', '--rm', '--label', 'ai-agent=true', '--network', 'traefik', '--platform', platform, ...mounts, image, ...command])
}

function packageBoot(mode: 'kernel' | 'firmware' | 'fit', input: string, output: string, signing: ContentSigning, efiArch: 'X64' | 'AA64' | undefined) {
  if (mode !== 'fit' && efiArch === undefined) throw new Error(`The ${mode} boot object is EFI, and the board's architecture has no EFI target`)
  runTools(mode === 'fit' ? FIT_TOOLS : BOOT_TOOLS[efiArch!],
    ['-v', `${hostPath(input)}:/input:ro`, '-v', `${hostPath(output)}:/output`,
      '-v', `${hostPath(signing.key)}:/signing/key.pem:ro`, '-v', `${hostPath(signing.certificate)}:/signing/cert.pem:ro`],
    ['bash', ...(mode === 'fit' ? ['/tools/fit.sh'] : ['/tools/kernel.sh', mode, efiArch!.toLowerCase()])],
    mode === 'fit' ? fitToolsPlatform() : TOOLS_PLATFORM)
}

/** Static PIE may have relocations, but never a loader or a needed library. */
function staticLifecycle(bytes: Buffer, wide: boolean) {
  const refuse = () => { throw new Error('Invalid static lifecycle ELF') }
  // ELF64 and ELF32 differ in the width of an address and so in every offset after it.
  const word = (at: number) => (wide ? bytes.readBigUInt64LE(at) : BigInt(bytes.readUInt32LE(at)))
  const bounded = (value: bigint) => { if (value > BigInt(bytes.length)) refuse(); return Number(value) }
  const header = wide ? 64 : 52, entrySize = wide ? 56 : 32, dynSize = wide ? 16 : 8
  const start = bounded(word(wide ? 32 : 28)), count = bytes.readUInt16LE(wide ? 56 : 44)
  if (count < 1 || count > 128 || bytes.readUInt16LE(wide ? 54 : 42) !== entrySize || start < header || start + count * entrySize > bytes.length) refuse()
  let loads = 0, dynamic = false
  for (let n = 0; n < count; n++) {
    const at = start + n * entrySize, kind = bytes.readUInt32LE(at)
    const offset = bounded(word(at + (wide ? 8 : 4))), size = bounded(word(at + (wide ? 32 : 16)))
    if (offset + size > bytes.length || kind === 3) refuse()
    if (kind === 1) loads++
    if (kind === 2) {
      if (dynamic || size < dynSize || size > 65536 || size % dynSize !== 0) refuse()
      dynamic = true
      let terminated = false
      for (let entry = offset; entry < offset + size; entry += dynSize) {
        const tag = word(entry)
        if (tag === 0n) { terminated = true; break }
        if (tag === 1n || tag === 15n || tag === 29n) refuse()
      }
      if (!terminated) refuse()
    }
  }
  if (loads === 0) refuse()
}

/**
 * The required native executable is part of the authenticated kernel identity:
 * mica-runkit, which the initramfs reaches as /init and as exitrd/shutdown.
 */
export function kernelExecutables(runkit: string, arch: Arch) {
  const { elfClass, elfMachine } = ARCH[arch], wide = elfClass === 2
  const inspect = (path: string) => {
    if (typeof path !== 'string' || !path) throw new Error('Missing required native lifecycle input')
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size < 64 || stat.size > 32 * 1024 * 1024 || (stat.mode & 0o7022) !== 0 || (stat.mode & 0o500) !== 0o500) throw new Error('Invalid native lifecycle file or permissions')
    const bytes = readFileSync(path)
    if (!bytes.subarray(0, 7).equals(Buffer.from([0x7f, 69, 76, 70, elfClass, 1, 1])) || ![2, 3].includes(bytes.readUInt16LE(16)) || bytes.readUInt32LE(20) !== 1 || bytes.readUInt16LE(wide ? 52 : 40) !== (wide ? 64 : 52)) throw new Error('Invalid native lifecycle ELF')
    if (bytes.readUInt16LE(18) !== elfMachine) throw new Error('Native lifecycle architecture mismatch')
    staticLifecycle(bytes, wide)
    return artifactFile(path)
  }
  return { runkit: inspect(runkit) }
}

/**
 * The signed kernel command line of a product: the board's arguments, on a prod
 * image of a kernel that checks module signatures the enforcement
 * (MODULE_SIG_ENFORCEMENT), and exactly one `mica.profile=<profile>` token,
 * written for prod too so its presence can be asserted. The board's arguments may carry neither a profile nor a recovery
 * intent: the kernel component is the only writer of both, and a second token
 * would make the reader's answer depend on which one it met.
 */
export function profileCommandLine(board: string, profile: Profile, signsModules = false): string {
  if (profile !== 'dev' && profile !== 'prod') throw new Error(`Invalid image profile: ${String(profile)}`)
  const tokens = board.split(/\s+/).filter(Boolean)
  if (tokens.some(token => token.startsWith('mica.profile') || token.startsWith('mica.recovery'))) throw new Error('Board command line names mica.profile or mica.recovery')
  if (tokens.some(token => token.startsWith('module.sig_enforce') || token.startsWith('lockdown='))) throw new Error('Board command line names module.sig_enforce or lockdown; the profile decides them')
  return [...tokens, ...(signsModules && profile === 'prod' ? MODULE_SIG_ENFORCEMENT : []), `mica.profile=${profile}`].join(' ')
}

export interface KernelInputs {
  /** A pinned, fetched board: its facts (board.env) decide the packaging. */
  board: string
  /** The product's image profile, carried on the signed command line. */
  profile: Profile
  storageLayout?: string
  kernelDirectory: string
  runkit: string
  publicKeys: string[]
  /** SYSTEM's and DATA's partition UUIDs on a gpt board; a ubi board's policy carries neither (its volumes are
   * named). */
  systemPartUuid?: string
  dataPartUuid?: string
  output: string
  contentSigning: ContentSigning
  bootSigning: ContentSigning
  /** The mica driver key of the build's channel: a kernel that enforces module signatures has its modules signed
   * with it, and its builtin keyring must hold the certificate. */
  moduleSigning?: ContentSigning
  /** The product trusts an enrolled owner certificate only once it is confirmed on the device's console: the signed
   * policy's product.ownerEnrolment.requirePhysicalConfirmation (mica-core:docs/mica-core.md 6.5). Absent, the policy
   * carries no product section, which a runkit before it requires. */
  ownerConfirmation?: boolean
  /** The signed policy's board.watchdog (src/product/watchdog.ts): the watchdog the device arms, by its driver's
   * identity, for a product whose board registers more than one or not the one at watchdog0 (mica-core board.rs), and
   * the handover timeout and trial confirm budget. Absent, the policy carries none and core's defaults hold. */
  watchdog?: Watchdog
  /** The product encrypts DATA: the signed policy's top-level `dataEncryption` (src/product/data-encryption.ts,
   * mica-core W1.4). Absent, the policy carries none and DATA is plain. */
  dataEncryption?: DataEncryption
}

interface PreparedKernel {
  board: string
  storageLayout?: string
  release: string
  /** What the buildId covers besides the support image, the packager and the boot certificate, which signing adds. */
  buildInputs: Record<string, unknown>
  /** boot.json without its identity, which signing derives (kernelBuildId, supportId). */
  policy: Record<string, unknown>
  executables: ReturnType<typeof kernelExecutables>
  features?: string[]
  signsModules: boolean
}

/** What a product's boot policy is derived from: the board, the product's declarations and the metadata trust set. */
export type PolicyInputs = Pick<KernelInputs, 'board' | 'storageLayout' | 'publicKeys' | 'systemPartUuid' | 'dataPartUuid' | 'ownerConfirmation' | 'watchdog' | 'dataEncryption'>

function kernelPolicyParts(inputs: PolicyInputs) {
  const { board, systemPartUuid, dataPartUuid, publicKeys } = inputs
  const facts = loadBoardFacts(board, inputs.storageLayout)
  if (facts.storage === 'ubi') {
    if (systemPartUuid !== undefined || dataPartUuid !== undefined) throw new Error(`${board} stores on UBI, whose policy carries no partition UUID`)
  }
  else { for (const uuid of [systemPartUuid, dataPartUuid]) if (uuid === undefined || !/^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(uuid)) throw new Error('Invalid storage partition UUID') }
  const partitions = facts.storage === 'ubi' ? {} : { systemPartUuid, dataPartUuid }
  const product = inputs.ownerConfirmation ? { product: { ownerEnrolment: { requirePhysicalConfirmation: true } } } : {}
  if (inputs.dataEncryption !== undefined) {
    const problem = policyProblem(inputs.dataEncryption)
    if (problem !== undefined) throw new Error(`Kernel policy refused: ${problem}`)
    if (!coreCarriesDataEncryption()) throw new Error('Kernel policy refused: dataEncryption needs a mica-core pin that reads it (W1); the pinned core\'s contract fixture has no dataEncryption cases')
  }
  const encryption = inputs.dataEncryption === undefined ? {} : { dataEncryption: inputs.dataEncryption }
  if (inputs.watchdog !== undefined) {
    const problem = watchdogProblem(inputs.watchdog)
    if (problem !== undefined) throw new Error(`Kernel policy refused: ${problem}`)
  }
  const boardPolicy = inputs.watchdog === undefined ? facts.policy : { ...facts.policy, watchdog: inputs.watchdog }
  return { partitions, product, encryption, boardPolicy, policy: { board: boardPolicy, publicKeys, ...partitions, ...product, ...encryption } }
}

/** SYSTEM's and DATA's partition UUIDs a gpt board's policy names, out of the fetched board's layout; none on UBI. */
export function kernelPartitions(board: string, storageLayout: string): { systemPartUuid?: string, dataPartUuid?: string } {
  if (loadBoardFacts(board, storageLayout).storage === 'ubi') return {}
  const layout = loadLayout(join(REPO_ROOT, '_out', 'boards', board), storageLayout)
  return { systemPartUuid: partitionOf(layout, 'system').guid, dataPartUuid: partitionOf(layout, 'data').guid }
}

/** The boot policy (boot.json without its identity) a kernel of this board and product is prepared with: what
 *  assembly holds a bundle's kernel/prepared.json to before it signs the boot object. */
export function kernelPolicy(inputs: PolicyInputs): Record<string, unknown> {
  return kernelPolicyParts(inputs).policy
}

/**
 * The kernel, prepared: every check of its board, its configuration and its command line, and every input of its
 * support image and its boot object, unsigned. modules.tar (and the board's radio firmware with the regulatory
 * database), config (and trusted-keys.pem for a kernel that checks module signatures), and input/, the boot
 * object's inputs without boot.json. Nothing is signed and no key is read. The kernel producer never opens a
 * user-space rootfs.
 */
export function prepareKernel(inputs: Omit<KernelInputs, 'contentSigning' | 'bootSigning' | 'moduleSigning'>) {
  const { board, profile, kernelDirectory, runkit, publicKeys, output } = inputs
  const facts = loadBoardFacts(board, inputs.storageLayout)
  const { arch, kernelImage: kernelName } = facts
  const backend = BACKENDS[facts.backend]
  const executables = kernelExecutables(runkit, arch)
  if (existsSync(output)) throw new Error(`Kernel output exists: ${output}`)
  if (publicKeys.length < 1 || publicKeys.length > 8 || publicKeys.some(key => Buffer.from(key, 'base64').length !== 32 || Buffer.from(key, 'base64').toString('base64') !== key)) throw new Error('Invalid metadata trust set')
  const { partitions, product, encryption, policy, boardPolicy } = kernelPolicyParts(inputs)
  const release = readFileSync(join(kernelDirectory, 'kernel.release'), 'utf8').trim()
  const config = readFileSync(join(kernelDirectory, 'config'), 'utf8')
  const cmdline = profileCommandLine(facts.cmdline, profile, signsModules(config))
  // DATA is ext4 on a disk and the UBI volume `data` on raw flash.
  for (const symbol of ['RD_ZSTD', 'BLK_DEV_LOOP', 'BLK_DEV_DM', 'DM_VERITY', 'DM_VERITY_VERIFY_ROOTHASH_SIG', 'SYSTEM_TRUSTED_KEYRING', 'SQUASHFS', 'WATCHDOG_NOWAYOUT',
    ...(facts.storage === 'ubi' ? ['MTD_UBI', 'UBIFS_FS'] : ['EXT4_FS']), ...backend.kernelSymbols(facts)])
    if (!config.split('\n').includes(`CONFIG_${symbol}=y`)) throw new Error(`Kernel is missing built-in ${symbol}`)

  if (!/^CONFIG_SYSTEM_TRUSTED_KEYS="[^"\n]+"$/m.test(config)) throw new Error('Kernel has no embedded content anchor')
  const declared = parseBoardEnv(readFileSync(join(REPO_ROOT, '_out', 'boards', board, 'board.env'), 'utf8'), 'board.env')
  const floorRefusal = kernelFloorRefusal(readFileSync(join(kernelDirectory, 'mica-required.fragment'), 'utf8'), config,
    (declared.values.get('KERNEL_FEATURES') ?? '').split(/\s+/).filter(Boolean))
  if (floorRefusal !== undefined) throw new Error(`Kernel floor differs from the board: ${floorRefusal}`)
  backend.verifyKernel(facts, kernelDirectory, config, cmdline, profile)
  mkdirSync(dirname(output), { recursive: true })
  const work = `${output}.building`
  mkdirSync(work)
  try {
    copyFileSync(join(kernelDirectory, 'modules.tar'), join(work, 'modules.tar'))
    copyFileSync(join(kernelDirectory, 'config'), join(work, 'config'))
    if (signsModules(config)) copyFileSync(join(kernelDirectory, 'trusted-keys.pem'), join(work, 'trusted-keys.pem'))
    // The board's radio firmware and the signed regulatory database: a board without a wireless radio has neither.
    const radio = (declared.values.get('BOARD_FEATURES') ?? '').split(/\s+/).includes('wifi')
    if (backend.supportFirmware && radio) {
      const firmware = join(work, 'firmware')
      mkdirSync(firmware)
      const files = declared.values.get('BOARD_FIRMWARE_FILES')!.split(' ')
      for (const file of files) {
        if (!/^\/usr\/lib\/firmware\/[a-zA-Z0-9_.-]+$/.test(file)) throw new Error('Invalid board firmware path')
        const name = file.slice('/usr/lib/firmware/'.length)
        const source = join(REPO_ROOT, '_out', 'boards', board, 'firmware', name)
        artifactFile(source)
        copyFileSync(source, join(firmware, name))
      }
      const regulatoryTrust = join(kernelDirectory, 'regdb-certs.pem')
      artifactFile(regulatoryTrust)
      runTools(FIT_TOOLS, ['-v', `${hostPath(firmware)}:/output`, '-v', `${hostPath(regulatoryTrust)}:/regdb-certs.pem:ro`],
        ['sh', '/tools/regdb.sh', '/regdb-certs.pem', '/output'], fitToolsPlatform())
      copyFileSync(join(REPO_ROOT, '_out', 'boards', board, 'component-copyright'), join(firmware, 'mica-component-copyright'))
    }
    const input = join(work, 'input')
    mkdirSync(input)
    writeFileSync(join(input, 'cmdline'), cmdline)
    writeFileSync(join(input, 'os-release'), 'ID=mica\nPRETTY_NAME="Mica OS"\n')
    copyFileSync(join(kernelDirectory, kernelName), join(input, 'kernel'))
    backend.stageBoot(facts, kernelDirectory, input)
    copyFileSync(join(kernelDirectory, 'kernel.release'), join(input, 'kernel.release'))
    copyFileSync(runkit, join(input, 'mica-runkit'))
    if (canonicalJson(kernelExecutables(join(input, 'mica-runkit'), arch)) !== canonicalJson(executables)) throw new Error('Native lifecycle inputs changed during packaging')
    const features = kernelFeatures((declared.values.get('KERNEL_FEATURES') ?? '').split(/\s+/).filter(Boolean), config, arch)
    const parameters: PreparedKernel = {
      board, storageLayout: inputs.storageLayout, release,
      buildInputs: { board, arch, kernel: artifactFile(join(kernelDirectory, kernelName)), config: artifactFile(join(kernelDirectory, 'config')),
        ...backend.buildInputs(facts, kernelDirectory), ...executables, publicKeys, ...partitions, ...product, ...encryption, policy: boardPolicy, cmdline },
      policy,
      executables, ...(features ? { features } : {}), signsModules: signsModules(config),
    }
    finishPrepared(work, output, 'kernel', { ...parameters })
  }
  finally { rmSync(work, { recursive: true, force: true }) }
}

/**
 * The kernel, signed, out of a prepared kernel (prepareKernel), in the order the signatures nest: its modules with
 * the module key (a kernel that checks module signatures), the support image's root hash with the content key, then
 * boot.json, whose identity names the support image, inside the boot object the boot key signs (UKI by sbsign, or
 * the FIT configuration).
 */
export async function signKernel(prepared: string, o: { output: string, contentSigning: ContentSigning, bootSigning: ContentSigning, moduleSigning?: ContentSigning }, tb: Toolbox): Promise<KernelComponent> {
  const { output, contentSigning, bootSigning } = o
  if (existsSync(output)) throw new Error(`Kernel output exists: ${output}`)
  const p = readPrepared<PreparedKernel>(prepared, 'kernel')
  const facts = loadBoardFacts(p.board, p.storageLayout)
  const { arch, efiArch } = facts
  const backend = BACKENDS[facts.backend]
  const bootFile = backend.bootFile
  if (p.buildInputs.board !== p.board || p.buildInputs.arch !== arch) throw new Error(`${prepared}: a kernel prepared for another board`)
  const moduleSigning = p.signsModules ? o.moduleSigning : undefined
  if (p.signsModules) {
    if (moduleSigning === undefined) throw new Error('Kernel checks module signatures (CONFIG_MODULE_SIG); the module signing key is required')
    const untrusted = untrustedSigner(readFileSync(moduleSigning.certificate, 'utf8'), readFileSync(join(prepared, 'trusted-keys.pem'), 'utf8'))
    if (untrusted !== undefined) throw new Error(`Kernel refuses its modules: ${untrusted}`)
  }
  mkdirSync(dirname(output), { recursive: true })
  const work = `${output}.building`
  mkdirSync(work)
  try {
    const firmware = existsSync(join(prepared, 'firmware')) ? join(prepared, 'firmware') : undefined
    const support = await packSupport(join(prepared, 'modules.tar'), p.release, firmware, join(work, 'support'), contentSigning, tb, moduleSigning)
    const input = join(work, 'input')
    const boot = join(work, 'boot')
    cpSync(join(prepared, 'input'), input, { recursive: true })
    mkdirSync(boot)
    if (canonicalJson(kernelExecutables(join(input, 'mica-runkit'), arch)) !== canonicalJson(p.executables)) throw new Error('Native lifecycle inputs changed during packaging')
    const buildId = componentId({ ...p.buildInputs, supportId: componentId(support), packager: packagerInputs(backend.packager(facts)), bootCertificate: artifactFile(bootSigning.certificate) })
    const identity: BootIdentity = { board: p.board, arch, kernelBuildId: buildId, kernelRelease: p.release, supportId: componentId(support) }
    writeFileSync(join(input, 'boot.json'), canonicalJson({ identity, ...p.policy }))
    packageBoot(backend.packMode, input, boot, bootSigning, efiArch)
    // A ubi board's loader reads k-<kernelId> whole into a buffer of FIT_UBI_LIMIT bytes.
    const ubiLimit = facts.fit?.ubi?.limit
    if (ubiLimit !== undefined && artifactFile(join(boot, bootFile)).bytes > ubiLimit) throw new Error(`${bootFile} is larger than ${p.board}'s FIT_UBI_LIMIT of ${ubiLimit} bytes, all its loader reads`)
    const component: KernelComponent = { schema: 'mica/kernel/v1', id: '', board: p.board, arch,
      buildId, release: p.release, boot: { format: backend.bootFormat, artifact: artifactFile(join(boot, bootFile)) }, support, ...(p.features ? { features: p.features } : {}) }
    component.id = componentId(component)
    for (const name of readdirSync(join(work, 'support'))) renameSync(join(work, 'support', name), join(work, name))
    for (const name of readdirSync(boot)) renameSync(join(boot, name), join(work, name))
    copyFileSync(join(input, 'boot.json'), join(work, 'boot.json'))
    copyFileSync(join(prepared, 'config'), join(work, 'config'))
    rmSync(input, { recursive: true })
    rmSync(boot, { recursive: true })
    rmSync(join(work, 'support'), { recursive: true })
    writeFileSync(join(work, 'kernel.json'), canonicalJson(component))
    renameSync(work, output)
    return component
  }
  finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** The kernel, prepared then signed (prepareKernel, signKernel). */
export async function packKernel(inputs: KernelInputs, tb: Toolbox): Promise<KernelComponent> {
  const prepared = `${inputs.output}.prepared`
  try {
    prepareKernel({ ...inputs, output: prepared })
    return await signKernel(prepared, { output: inputs.output, contentSigning: inputs.contentSigning, bootSigning: inputs.bootSigning, ...(inputs.moduleSigning ? { moduleSigning: inputs.moduleSigning } : {}) }, tb)
  }
  finally { rmSync(prepared, { recursive: true, force: true }) }
}

/**
 * The kernel component's `features`, written only for a kernel that takes driver extensions: one that checks module
 * signatures with the owner keyring (module-signing, mica-linux CONFIG_MICA_OWNER_KEYRING) and builds its
 * architecture's driver classes. Its claim is the board's KERNEL_FEATURES and `driver-ext`, which extension-install
 * requires (mica-core:docs/mica-core.md, Driver extensions). Every other kernel makes no claim: a claim without
 * `netdev` or `wireguard` would make micad refuse those interfaces.
 */
export function kernelFeatures(declared: readonly string[], config: string, arch: string): string[] | undefined {
  const takes = declared.includes('module-signing') && declared.includes(`drivers-${arch}`) && config.split('\n').includes('CONFIG_MICA_OWNER_KEYRING=y')
  return takes ? [...new Set([...declared, 'driver-ext'])].sort() : undefined
}

export type FirmwareInputs = {
  output: string, metadataKey: string, generation: number, version: string
  /** A pinned, fetched board; its firmware format decides which of the two shapes applies. */
  board: string
  storageLayout?: string
} & ({ bootSigning: ContentSigning } | { input: string })

interface PreparedFirmware { board: string, storageLayout?: string, version: string }

/**
 * The firmware, prepared: a FIT board's loader (`input`), checked by its format; a UEFI board's is built and signed
 * at signing (systemd-boot out of the boot tools image), so its prepared firmware holds no file. Nothing is signed.
 */
export function prepareBootFirmware(o: { output: string, board: string, storageLayout?: string, version: string, input?: string }) {
  if (existsSync(o.output)) throw new Error(`Firmware output exists: ${o.output}`)
  mkdirSync(dirname(o.output), { recursive: true })
  const work = `${o.output}.building`
  mkdirSync(work)
  try {
    const fw = loadBoardFacts(o.board, o.storageLayout).firmware
    const format = FIRMWARE_FORMATS[fw.format]
    if (format.builtHere) {
      if (o.input !== undefined) throw new Error(`Board ${o.board} boots ${fw.format}: the firmware is built and signed here (--boot-key, --boot-cert), not taken from --input`)
    }
    else {
      if (o.input === undefined) throw new Error(`Board ${o.board} boots a ${fw.format}: the firmware is the board's loader, taken from --input`)
      const refusal = format.checkLoader(fw, readFileSync(o.input))
      if (refusal !== undefined) throw new Error(refusal)
      copyFileSync(o.input, join(work, format.loaderFile(fw)))
    }
    const parameters: PreparedFirmware = { board: o.board, storageLayout: o.storageLayout, version: o.version }
    finishPrepared(work, o.output, 'firmware', { ...parameters })
  }
  finally { rmSync(work, { recursive: true, force: true }) }
}

/** The firmware, signed: a prepared firmware (prepareBootFirmware), a UEFI board's loader built and signed with the
 * boot key, and its record of generation `generation` signed with the metadata key (firmware.json). */
export function signBootFirmware(prepared: string, o: { output: string, metadataKey: string, generation: number, bootSigning?: ContentSigning }): Firmware {
  if (existsSync(o.output)) throw new Error(`Firmware output exists: ${o.output}`)
  const p = readPrepared<PreparedFirmware>(prepared, 'firmware')
  const work = signingWork(prepared, o.output)
  try {
    const facts = loadBoardFacts(p.board, p.storageLayout)
    const fw = facts.firmware
    const format = FIRMWARE_FORMATS[fw.format]
    const filename = format.loaderFile(fw)
    if (format.builtHere) {
      if (o.bootSigning === undefined) throw new Error(`Board ${p.board} boots ${fw.format}: the firmware is built and signed here (--boot-key, --boot-cert), not taken from --input`)
      packageBoot('firmware', work, work, o.bootSigning, facts.efiArch)
    }
    else {
      const refusal = format.checkLoader(fw, readFileSync(join(work, filename)))
      if (refusal !== undefined) throw new Error(refusal)
    }
    const value = { schema: 'mica/firmware/v1', id: '', board: p.board, arch: facts.arch,
      generation: o.generation, version: p.version, artifact: artifactFile(join(work, filename)), target: firmwareTarget(facts) }
    value.id = componentId(value)
    const component = parseFirmware(canonicalJson(value), facts)
    const signer = new Signer(createPrivateKey(readFileSync(o.metadataKey)), false)
    writeFileSync(join(work, 'firmware.json'), JSON.stringify(signer.sign(JSON.parse(canonicalJson(component)))))
    renameSync(work, o.output)
    return component
  }
  finally { rmSync(work, { recursive: true, force: true }) }
}

/** Firmware maintenance has its own signed artifact, independent of deployments: prepared, then signed. */
export function packBootFirmware(inputs: FirmwareInputs): Firmware {
  const prepared = `${inputs.output}.prepared`
  try {
    prepareBootFirmware({ output: prepared, board: inputs.board, storageLayout: inputs.storageLayout, version: inputs.version, ...('input' in inputs ? { input: inputs.input } : {}) })
    return signBootFirmware(prepared, { output: inputs.output, metadataKey: inputs.metadataKey, generation: inputs.generation, ...('bootSigning' in inputs ? { bootSigning: inputs.bootSigning } : {}) })
  }
  finally { rmSync(prepared, { recursive: true, force: true }) }
}
