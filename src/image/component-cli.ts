import { loadBoardFacts } from './board-facts.ts'
import { parseArgs } from 'node:util'
import { createPrivateKey } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { Signer } from '../shared/update-envelope.ts'
import { packArchive, unpackArchive } from './component-archive.ts'
import { COMPONENT_TOOLS } from './component-build.ts'
import { prepareCoreSet, prepareRoot, signCoreSet, signRoot } from './component-steps.ts'
import { authenticateCoreSet, checkCoreSetForProduct, coreSetId, coreSetRef, parseCoreSet } from './core-set.ts'
import { board } from '../boards/boards.ts'
import { plainValue, productBoard, productDir } from '../product/product.ts'
import { canonicalJson, componentId, deploymentIdentity, parseDeployment } from './components.ts'
import { assembleFileImage, FILE_IMAGE_TOOLS } from './file-image.ts'
import { assembleFlashImage } from './flash-image.ts'
import { loadFlashLayout } from './flash-layout.ts'
import { MTD_UTILS } from './toolsets.ts'
import { loadLayout, partitionOf } from './file-layout.ts'
import { prepareBootFirmware, prepareKernel, signBootFirmware, signKernel } from './kernel-package.ts'
import { maintainFirmware } from './firmware-maintenance.ts'
import { factoryImageFilename } from './image-name.ts'
import { fileSha256 } from './release-manifest.ts'
import { REPO_ROOT } from './paths.ts'
import { prepareThenSign } from './prepared.ts'
import { Toolbox } from './toolbox.ts'
import type { DataEncryption } from '../product/data-encryption.ts'
import type { Watchdog } from '../product/watchdog.ts'

const USAGE = `Usage: bash bin/bun.sh src/cli.ts components COMMAND [OPTIONS]
  root        --input COMPOSED_ROOT --arch ARCH --out DIR
              --content-key FILE --content-cert FILE
              the root's record provides the mica-* packages of its package database (build-inputs/manifest.tsv)
  kernel      --input BSP_KERNEL --runkit MICA_RUNKIT --profile dev|prod --public-key BASE64 (repeatable)
              --board BOARD --out DIR --content-key FILE --content-cert FILE
              --boot-key FILE --boot-cert FILE [--owner-confirmation]
              [--module-key FILE --module-cert FILE]  required when the kernel enforces module signatures
  firmware    --board BOARD --out DIR --metadata-key FILE --generation N --version VERSION
              UEFI: --boot-key FILE --boot-cert FILE; FIT boards: --input BOARD_LOADER
  firmware-maintain --board BOARD --input FIRMWARE_PACKAGE --installed SIGNED_RECEIPT
              --public-key BASE64 (repeatable) --out RECOVERY_DIR
              UEFI: --esp OFFLINE_MOUNT; a rockchip-loader board: --rkdeveloptool EXECUTABLE
  core-set    --pool POOL_DIR --arch ARCH --channel CHANNEL --generation N --out DIR
              --content-key FILE --content-cert FILE --metadata-key FILE [--product PRODUCT --root DIR]
              every core component of the pool, signed into DIR/cores/<package>/, as one signed core set
              (DIR/core-set.json) and its archive (DIR/core.ARCH.micaupd); with PRODUCT, held to that product
              on its root component (the seed set of its image). A core release names no product: a set is a
              component release
  deployment  --kernel DIR --root DIR --product PRODUCT --generation N --version VERSION
              --metadata-key FILE --out FILE [--core-set DIR]
              with a core-set directory, the deployment names that set as its image's (coreSet)
  image       --records FILE --core-set DIR --public-key BASE64 (repeatable) --firmware DIR
              --board BOARD --out DIR
              [--provisioning FILE]  a factory seed (mica-provisioning.toml on the ESP; UEFI boards only)
  archive     --input DEPLOYMENT --kernel DIR --root DIR --kind full|root|kernel
              --public-key BASE64 (repeatable) --out FILE.micaupd [--core-set DIR]
              a deployment naming a coreSet carries that set (DIR, a core-set directory) in every kind
  unpack      --input FILE.micaupd --public-key BASE64 (repeatable) --kernel DIR --root DIR --out FILE
              the kernel and root components of a full update archive, and its descriptor into FILE
  identity    --input DEPLOYMENT --public-key BASE64 (repeatable) --out FILE
              one line: product, board, generation, deployment id, kernel id, rootfs id, kernel buildId (tab-separated)

Paths are relative to the repository root. Signing inputs are explicit.
root, core-set, kernel and firmware take --prepare or --sign (neither: both, the same bytes; docs/design/bundle.md).
  --prepare   the unsigned component into --out, with prepared.json; no key and no --generation
  --sign      --input PREPARED: re-hashes every prepared file, then signs into --out with the keys (and --generation)
The image records file is an array of {envelope, kernelDirectory, rootDirectory}; the core set directory is a
core-set output, the seed set of the image. A cores directory holds one signed core component per package
(core.json, core.img, core.roothash{,.p7s}).
Image output: mica-BOARD-YYYYMMDD-HHmmss.img (UTC) and SHA256SUMS; prints the image path.
`

async function main() {
  const options: Record<string, { type: 'string' | 'boolean', multiple?: boolean }> = Object.fromEntries([
    'input', 'arch', 'version', 'out', 'content-key', 'content-cert', 'runkit', 'board', 'boot-key', 'boot-cert',
    'kernel', 'root', 'generation', 'metadata-key', 'records', 'firmware', 'installed', 'esp', 'rkdeveloptool', 'provisioning', 'profile', 'product', 'kind',
    'core-set', 'pool', 'storage-layout', 'channel', 'module-key', 'module-cert',
  ].map(name => [name, { type: 'string' }]))
  options['public-key'] = { type: 'string', multiple: true }
  options.help = { type: 'boolean' }
  options['owner-confirmation'] = { type: 'boolean' }
  options.prepare = { type: 'boolean' }
  options.sign = { type: 'boolean' }
  options['watchdog'] = { type: 'string' }
  options['data-encryption'] = { type: 'string' }
  const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true, strict: true, options })
  if (values.help) { console.log(USAGE); return }
  if (positionals.length !== 1) throw new Error(USAGE)
  const value = (name: string): string => {
    const item = values[name]
    if (typeof item !== 'string' || !item) throw new Error(`Missing --${name}\n${USAGE}`)
    return item
  }
  const path = (name: string) => resolve(REPO_ROOT, value(name))
  const output = path('out')
  if (existsSync(output)) throw new Error(`Output exists: ${output}`)
  const signing = () => ({ key: path('content-key'), certificate: path('content-cert') })
  const bootSigning = () => ({ key: path('boot-key'), certificate: path('boot-cert') })
  const keys = (): string[] => {
    const list = values['public-key']
    if (!Array.isArray(list) || !list.length) throw new Error('At least one --public-key is required')
    return list.map((item) => { if (typeof item !== 'string') throw new Error('Invalid public key'); return item })
  }
  // root, core-set, kernel and firmware: --prepare leaves the unsigned component (src/image/prepared.ts), --sign signs a
  // prepared one (--input); neither does both, byte for byte the same.
  if (values.prepare && values.sign) throw new Error('--prepare and --sign are two steps; give one, or neither for both')
  const step = async (prepare: (prepared: string) => unknown, signed: (prepared: string) => unknown) => {
    if (values.prepare) await prepare(output)
    else if (values.sign) await signed(path('input'))
    else await prepareThenSign(output, prepare, signed)
  }
  const storageLayout = values['storage-layout'] as string | undefined ?? ''
  const layout = () => loadLayout(join(REPO_ROOT, '_out', 'boards', value('board')), storageLayout)
  // A pinned, fetched board: loadBoardFacts refuses anything else by name.
  const kernelBoard = () => loadBoardFacts(value('board'), storageLayout).board
  mkdirSync(dirname(output), { recursive: true })
  switch (positionals[0]) {
    case 'firmware-maintain': {
      const firmware = maintainFirmware({ board: kernelBoard(), input: path('input'), installed: path('installed'),
        keys: keys(), recovery: output, ...(values.esp ? { esp: path('esp') } : {}),
        ...(values.rkdeveloptool ? { rkdeveloptool: path('rkdeveloptool') } : {}) })
      console.log(`Firmware readback verified: ${firmware.id}`)
      break
    }
    case 'archive': {
      const kind = value('kind')
      if (kind !== 'full' && kind !== 'root' && kind !== 'kernel') throw new Error('--kind must be full, root or kernel')
      packArchive(readFileSync(path('input'), 'utf8'), path('kernel'), path('root'), keys(), output, kind, values['core-set'] ? path('core-set') : undefined)
      break
    }
    case 'unpack': {
      const archive = readFileSync(path('input'))
      unpackArchive(path('input'), keys(), path('kernel'), path('root'))
      writeFileSync(output, archive.subarray(12, 12 + archive.readUInt32BE(8)), { flag: 'wx' })
      break
    }
    case 'identity': {
      const i = deploymentIdentity(readFileSync(path('input'), 'utf8'), keys())
      writeFileSync(output, [i.product, i.board, i.generation, i.deployment, i.kernel, i.rootfs, i.kernelBuildId].join('\t') + '\n', { flag: 'wx' })
      break
    }
    case 'root': {
      const prepare = (prepared: string) => prepareRoot(path('input'), value('arch'), prepared)
      const signed = (prepared: string) => signRoot(prepared, output, signing())
      await step(prepare, signed)
      break
    }
    case 'core-set': {
      // Every core component of the pool, signed, as one core set (mica/set/v1); with --product, held to that
      // product before the release key signs it; then its archive.
      const prepare = (prepared: string) => prepareCoreSet(path('pool'), value('arch'), value('channel'), prepared)
      const signed = async (prepared: string) => {
        const name = values.product as string | undefined
        // Out of the tree's own definitions, not a fetched bundle.
        const served = (payload: string) => {
          if (name === undefined) return
          const env = join(productDir(name), 'product.env')
          const product = { name, arch: board(productBoard(name)).arch, features: plainValue(env, 'FEATURES', true).split(/\s+/).filter(f => f !== '') }
          const rootfs = JSON.parse(readFileSync(join(path('root'), 'rootfs.json'), 'utf8'))
          console.log(`Core set serves ${checkCoreSetForProduct(parseCoreSet(payload), product, { level: rootfs.interfaceLevel, provides: rootfs.provides })}`)
        }
        const payload = await signCoreSet(prepared, output, { generation: Number(value('generation')), signing: signing(), metadataKey: path('metadata-key'), served })
        console.log(`Core set ${coreSetId(payload)}`)
      }
      await step(prepare, signed)
      break
    }
    case 'kernel': {
      const input = path('input')
      const prepare = (prepared: string) => {
        // A gpt board's policy names SYSTEM and DATA by partition UUID; a ubi board's names its UBI volumes.
        const partitions = loadBoardFacts(value('board'), storageLayout).storage === 'ubi' ? {} : { systemPartUuid: partitionOf(layout(), 'system').guid, dataPartUuid: partitionOf(layout(), 'data').guid }
        const profile = value('profile')
        if (profile !== 'dev' && profile !== 'prod') throw new Error('--profile must be dev or prod')
        prepareKernel({ board: kernelBoard(), profile, storageLayout, kernelDirectory: input, runkit: path('runkit'), publicKeys: keys(), ...partitions,
          output: prepared, ...(values['owner-confirmation'] ? { ownerConfirmation: true } : {}),
          ...(values['watchdog'] === undefined ? {} : { watchdog: JSON.parse(String(values['watchdog'])) as Watchdog }),
          ...(values['data-encryption'] === undefined ? {} : { dataEncryption: JSON.parse(String(values['data-encryption'])) as DataEncryption }) })
      }
      const signed = async (prepared: string) => {
        const tb = await Toolbox.open(COMPONENT_TOOLS, { mounts: [prepared, dirname(output)] })
        try {
          await signKernel(prepared, { output, contentSigning: signing(), bootSigning: bootSigning(),
            ...(values['module-key'] === undefined ? {} : { moduleSigning: { key: path('module-key'), certificate: path('module-cert') } }) }, tb)
        }
        finally { await tb.close() }
      }
      await step(prepare, signed)
      break
    }
    case 'firmware': {
      const prepare = (prepared: string) => prepareBootFirmware({ output: prepared, board: kernelBoard(), storageLayout, version: value('version'), ...(values.input === undefined ? {} : { input: path('input') }) })
      const signed = (prepared: string) => signBootFirmware(prepared, { output, metadataKey: path('metadata-key'), generation: Number(value('generation')),
        ...(values['boot-key'] === undefined ? {} : { bootSigning: bootSigning() }) })
      await step(prepare, signed)
      break
    }
    case 'deployment': {
      const kernel = JSON.parse(readFileSync(join(path('kernel'), 'kernel.json'), 'utf8'))
      const rootfs = JSON.parse(readFileSync(join(path('root'), 'rootfs.json'), 'utf8'))
      const signer = new Signer(createPrivateKey(readFileSync(path('metadata-key'))), false)
      // The set the image carries, signed by the same updates key, named by its envelope.
      const setEnvelope = values['core-set'] ? readFileSync(join(path('core-set'), 'core-set.json')) : undefined
      const coreSet = setEnvelope === undefined ? {} : { coreSet: coreSetRef(authenticateCoreSet(setEnvelope.toString('utf8'), [signer.publicKey]), setEnvelope) }
      const deployment = parseDeployment(canonicalJson({ schema: 'mica/deployment/v1', board: kernel.board, arch: kernel.arch, product: value('product'),
        generation: Number(value('generation')), version: value('version'), dataPolicy: 'unchanged', kernel, rootfs, ...coreSet }))
      writeFileSync(output, JSON.stringify(signer.sign(JSON.parse(canonicalJson(deployment)))), { flag: 'wx' })
      console.log(`Deployment ${componentId(deployment)}`)
      break
    }
    case 'image': {
      const input = JSON.parse(readFileSync(path('records'), 'utf8'))
      if (!Array.isArray(input)) throw new Error('Expected factory deployment records')
      const records = input.map((record) => {
        if (!record || Object.keys(record).sort().join() !== 'envelope,kernelDirectory,rootDirectory'
          || [record.envelope, record.kernelDirectory, record.rootDirectory].some(value => typeof value !== 'string')) throw new Error('Invalid factory deployment record')
        return { envelope: record.envelope, kernelDirectory: resolve(REPO_ROOT, record.kernelDirectory), rootDirectory: resolve(REPO_ROOT, record.rootDirectory) }
      })
      const seed = { envelope: readFileSync(join(path('core-set'), 'core-set.json'), 'utf8'), coreDirectory: join(path('core-set'), 'cores') }
      const provisioning = typeof values.provisioning === 'string' && values.provisioning ? resolve(REPO_ROOT, values.provisioning) : undefined
      const mounts = [dirname(output), ...records.flatMap(record => [record.kernelDirectory, record.rootDirectory]), seed.coreDirectory, ...(provisioning ? [dirname(provisioning)] : [])]
      let disk: string
      if (loadBoardFacts(value('board'), storageLayout).storage === 'ubi') {
        // A ubi board's image is its raw flash; a factory seed travels on removable media, as on any FIT board.
        if (provisioning) throw new Error(`Board ${value('board')} keeps its deployments on UBI and has no ESP to carry a factory seed; it travels on removable media`)
        const bundle = join(REPO_ROOT, '_out', 'boards', value('board'))
        const tb = await Toolbox.open(MTD_UTILS, { mounts: [...mounts, bundle, path('firmware')] })
        try { disk = await assembleFlashImage(loadFlashLayout(bundle, value('board')), bundle, records, seed, keys(), path('firmware'), output, tb) }
        finally { await tb.close() }
      }
      else {
        const tb = await Toolbox.open(FILE_IMAGE_TOOLS, { mounts })
        try { disk = await assembleFileImage(layout(), records, seed, keys(), path('firmware'), output, tb, { provisioning }) }
        finally { await tb.close() }
      }
      const filename = factoryImageFilename(value('board'), new Date())
      const image = join(output, filename)
      renameSync(disk, image)
      writeFileSync(join(output, 'SHA256SUMS'), `${fileSha256(image)}  ${filename}\n`, { flag: 'wx' })
      console.log(image)
      return
    }
    default: throw new Error(USAGE)
  }
  console.log(output)
}
if (import.meta.main) main().catch((error) => { console.error(error.message); process.exitCode = 1 })
