// The root and the core set in two steps (docs/design/bundle.md): prepared, unsigned, without a key; then signed
// from the prepared directory (src/image/prepared.ts). The single call (components root, core-set) is both.
import { createPrivateKey } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { artifactFile, COMPONENT_TOOLS, describeRoot, type ContentSigning } from './component-build.ts'
import { packCoreArchive } from './component-archive.ts'
import { canonicalJson, componentId, validateCoreComponent, validateVerityImage, type CoreComponent, type VerityImage } from './components.ts'
import { rootFacts, type Selected } from './core-components.ts'
import { buildCoreSet } from './core-set.ts'
import { finishPrepared, readPrepared, signingWork } from './prepared.ts'
import { Toolbox } from './toolbox.ts'
import { poolComponents } from '../pool/core-items.ts'
import { Signer } from '../shared/update-envelope.ts'
import { sign } from '../boot/verity-tool.ts'
import { ARCH_CHOICES, isArch, type Arch } from '../rootfs/runtime/arch.ts'

/** The root's build parameters (rootfs-verity.env), checked against its verity image. */
function rootParameters(input: string, image: string) {
  const pairs = readFileSync(join(input, 'rootfs-verity.env'), 'utf8').trim().split('\n').map((line) => {
    const pair = /^([A-Z_]+)=([a-z0-9]+)$/.exec(line)
    if (!pair) throw new Error('Invalid root build parameters')
    return [pair[1]!, pair[2]!]
  })
  const data = Object.fromEntries(pairs)
  const parameters = ['VERITY_ROOT_HASH', 'VERITY_SALT', 'VERITY_HASH_ALGO', 'VERITY_DATA_BLOCK_SIZE',
    'VERITY_HASH_BLOCK_SIZE', 'VERITY_DATA_BLOCKS', 'VERITY_HASH_START_BLOCK', 'VERITY_DATA_SECTORS', 'SQUASHFS_BYTES', 'IMAGE_BYTES']
  if (pairs.length !== parameters.length || parameters.some(name => !Object.hasOwn(data, name))) throw new Error('Duplicate or missing root build parameters')
  const integer = (name: string) => {
    const number = Number(data[name])
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Invalid ${name}`)
    return number
  }
  if (data.VERITY_HASH_ALGO !== 'sha256' || integer('VERITY_DATA_BLOCK_SIZE') !== 4096 || integer('VERITY_HASH_BLOCK_SIZE') !== 4096) throw new Error('Unsupported root geometry')
  const hash = data.VERITY_ROOT_HASH!
  if (!/^[0-9a-f]{64}$/.test(hash) || !/^[0-9a-f]{64}$/.test(data.VERITY_SALT!)) throw new Error('Invalid root hash or salt')
  if (artifactFile(image).bytes !== integer('IMAGE_BYTES') || integer('SQUASHFS_BYTES') !== integer('VERITY_DATA_BLOCKS') * 4096
    || integer('VERITY_HASH_START_BLOCK') !== integer('VERITY_DATA_BLOCKS')
    || integer('VERITY_DATA_SECTORS') * 512 !== integer('SQUASHFS_BYTES')) throw new Error('Root geometry mismatch')
  return { rootHash: hash, verity: { version: 1, algorithm: 'sha256', dataBlockSize: 4096, hashBlockSize: 4096, dataBlocks: integer('VERITY_DATA_BLOCKS'), hashOffset: integer('SQUASHFS_BYTES'), salt: data.VERITY_SALT! } } as const
}

interface PreparedRoot { arch: Arch, rootHash: string, verity: VerityImage['verity'], provides?: Record<string, string> }

function verifyVerity(image: string, rootHash: string, g: VerityImage['verity'], tb: Toolbox) {
  return tb.must(['veritysetup', 'verify', image, image, rootHash, '--no-superblock', '--format', String(g.version), '--hash', g.algorithm,
    '--data-block-size', String(g.dataBlockSize), '--hash-block-size', String(g.hashBlockSize), '--data-blocks', String(g.dataBlocks),
    '--hash-offset', String(g.hashOffset), '--salt', g.salt])
}

/**
 * The root, prepared: the composed root's verity image (`input`, a compose build directory) checked against its
 * build parameters and its empty kernel support mountpoints, with its root hash, and the packages its record
 * provides (build-inputs/manifest.tsv). Nothing is signed.
 */
export async function prepareRoot(input: string, arch: string, output: string) {
  if (existsSync(output)) throw new Error(`Component output exists: ${output}`)
  if (!isArch(arch)) throw new Error('Invalid rootfs architecture')
  const work = `${output}.building`
  mkdirSync(work)
  try {
    const image = join(work, 'rootfs.img')
    copyFileSync(join(input, 'rootfs-verity.img'), image)
    const { rootHash, verity } = rootParameters(input, image)
    const tb = await Toolbox.open(COMPONENT_TOOLS, { mounts: [work] })
    try {
      await verifyVerity(image, rootHash, verity, tb)
      const check = join(work, 'mountpoint-check')
      await tb.must(['unsquashfs', '-no-progress', '-d', check, image, 'usr/lib/modules', 'usr/lib/firmware'])
      for (const leaf of ['usr/lib/modules', 'usr/lib/firmware']) {
        const mountpoint = join(check, leaf)
        if (!existsSync(mountpoint) || !lstatSync(mountpoint).isDirectory() || readdirSync(mountpoint).length !== 0)
          throw new Error(`Rootfs must have an empty kernel support mountpoint: ${leaf}`)
      }
      rmSync(check, { recursive: true })
    }
    finally { await tb.close() }
    writeFileSync(join(work, 'rootfs.roothash'), rootHash)
    const parameters: PreparedRoot = { arch, rootHash, verity, provides: rootFacts(readFileSync(join(input, 'build-inputs/manifest.tsv'), 'utf8')).provides }
    finishPrepared(work, output, 'root', { ...parameters })
  }
  finally { rmSync(work, { recursive: true, force: true }) }
}

/** The root, signed: a prepared root (prepareRoot), its verity image verified again, its root hash signed with the
 * content key, and its record (rootfs.json). */
export async function signRoot(prepared: string, output: string, signing: ContentSigning) {
  if (existsSync(output)) throw new Error(`Component output exists: ${output}`)
  const p = readPrepared<PreparedRoot>(prepared, 'root')
  const work = signingWork(prepared, output)
  try {
    const image = join(work, 'rootfs.img')
    const tb = await Toolbox.open(COMPONENT_TOOLS, { mounts: [work] })
    try { await verifyVerity(image, p.rootHash, p.verity, tb) }
    finally { await tb.close() }
    if (readFileSync(join(work, 'rootfs.roothash'), 'utf8') !== p.rootHash) throw new Error(`${prepared}: rootfs.roothash is not the prepared root hash`)
    try { sign(join(work, 'rootfs.roothash'), signing.key, signing.certificate, join(work, 'rootfs.roothash.p7s')) }
    catch (e) { throw new Error(`Content signing failed: ${(e as Error).message}`) }
    const content: VerityImage = { image: artifactFile(image), rootHash: p.rootHash, signature: artifactFile(join(work, 'rootfs.roothash.p7s')), verity: p.verity }
    validateVerityImage(content)
    writeFileSync(join(work, 'rootfs.json'), canonicalJson(describeRoot(p.arch, content, p.provides)))
    renameSync(work, output)
  }
  finally { rmSync(work, { recursive: true, force: true }) }
}

interface PreparedCoreSet { arch: Arch, channel: string, version: string, packages: string[] }

/**
 * The core set, prepared: every core component of the pool for `arch`, its image verified against its record's
 * verity parameters, as cores/<package>/{core.img, core.roothash, record.json}. One mica-core release, so one
 * version across them. Nothing is signed.
 */
export async function prepareCoreSet(pool: string, arch: string, channel: string, output: string) {
  if (existsSync(output)) throw new Error(`Component output exists: ${output}`)
  if (!isArch(arch)) throw new Error(`--arch must be one of ${ARCH_CHOICES}`)
  const all: Selected[] = poolComponents(pool, arch).map(component => ({ component, record: JSON.parse(new TextDecoder().decode(component.record.bytes)) as Selected['record'] }))
  const work = `${output}.building`
  mkdirSync(work)
  try {
    const tb = await Toolbox.open(COMPONENT_TOOLS, { mounts: [work] })
    try {
      for (const { component, record } of all) {
        const directory = join(work, 'cores', record.package)
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'core.img'), component.image.bytes)
        await verifyVerity(join(directory, 'core.img'), record.content.rootHash, record.content.verity, tb)
        writeFileSync(join(directory, 'core.roothash'), record.content.rootHash)
        writeFileSync(join(directory, 'record.json'), JSON.stringify(record))
      }
    }
    finally { await tb.close() }
    // The set's version is its components' own: one mica-core release, so one version across them.
    const versions = [...new Set(all.map(s => s.record.version))]
    if (versions.length !== 1) throw new Error(`the pool's core components are at ${versions.join(', ') || 'no version'}; a core set is one mica-core release`)
    const parameters: PreparedCoreSet = { arch, channel, version: versions[0]!, packages: all.map(s => s.record.package) }
    finishPrepared(work, output, 'core-set', { ...parameters })
  }
  finally { rmSync(work, { recursive: true, force: true }) }
}

/**
 * The core set, signed: each core component of a prepared set (prepareCoreSet) verified again, its root hash signed
 * with the content key like the root's and its record completed with the signature and its identity (core.json);
 * then the set of generation `generation`, held to `product` on its root when given, signed with the metadata key
 * (core-set.json), and its archive (core.ARCH.micaupd). Returns the set's payload.
 */
export async function signCoreSet(prepared: string, output: string, o: { generation: number, signing: ContentSigning, metadataKey: string, served: (payload: string) => void }): Promise<string> {
  if (existsSync(output)) throw new Error(`Component output exists: ${output}`)
  const p = readPrepared<PreparedCoreSet>(prepared, 'core-set')
  const work = signingWork(prepared, output)
  try {
    const components: CoreComponent[] = []
    const tb = await Toolbox.open(COMPONENT_TOOLS, { mounts: [work] })
    try {
      for (const name of p.packages) {
        const directory = join(work, 'cores', name)
        const record = JSON.parse(readFileSync(join(directory, 'record.json'), 'utf8')) as Selected['record']
        if (record.package !== name || record.arch !== p.arch || record.version !== p.version) throw new Error(`${prepared}: cores/${name}/record.json is not a ${p.arch} ${p.version} record of ${name}`)
        const content = record.content
        await verifyVerity(join(directory, 'core.img'), content.rootHash, content.verity, tb)
        const hash = join(directory, 'core.roothash')
        if (readFileSync(hash, 'utf8') !== content.rootHash) throw new Error(`${prepared}: cores/${name}/core.roothash is not its record's root hash`)
        try { sign(hash, o.signing.key, o.signing.certificate, `${hash}.p7s`) }
        catch (e) { throw new Error(`Content signing failed: ${(e as Error).message}`) }
        const core = { ...record, id: '', content: { ...content, signature: artifactFile(`${hash}.p7s`) } } as CoreComponent
        core.id = componentId(core)
        validateCoreComponent(JSON.parse(canonicalJson(core)), record.arch)
        writeFileSync(join(directory, 'core.json'), canonicalJson(core))
        rmSync(join(directory, 'record.json'))
        components.push(core)
      }
    }
    finally { await tb.close() }
    if (readdirSync(join(work, 'cores')).sort().join() !== [...p.packages].sort().join()) throw new Error(`${prepared}: cores/ holds a package the prepared set does not name`)
    const payload = buildCoreSet({ channel: p.channel, arch: p.arch, generation: o.generation, version: p.version, components })
    o.served(payload)
    const signer = new Signer(createPrivateKey(readFileSync(o.metadataKey)), false)
    const envelope = JSON.stringify(signer.sign(JSON.parse(payload)))
    writeFileSync(join(work, 'core-set.json'), envelope, { flag: 'wx' })
    packCoreArchive(envelope, join(work, 'cores'), [signer.publicKey], join(work, `core.${p.arch}.micaupd`))
    renameSync(work, output)
    return payload
  }
  finally { rmSync(work, { recursive: true, force: true }) }
}
