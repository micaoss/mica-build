// The product bundle (docs/design/bundle.md): what `product-build --bundle` leaves, everything up to the first
// signature, and bundle.json, its record. `--assemble` checks a bundle against its record and against the signing
// workspace and the packager it is about to use, and refuses before it opens a key.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { canonicalJson } from '../image/components.ts'
import { fitTrustMismatch } from '../image/fit-trust.ts'
import { signsModules } from '../image/module-signing.ts'

export const BUNDLE_SCHEMA = 'mica/bundle/v1'
export const BUNDLE_RECORD = 'bundle.json'
/** The SOURCE_DATE_EPOCH every reproducible step of a product build runs at (mksquashfs, stages/boot). */
export const SOURCE_DATE_EPOCH = 1577836800

export type Grade = 'development' | 'release'
export interface BundleFile { path: string, sha256: string, bytes: number }
export interface BundleRecord {
  schema: typeof BUNDLE_SCHEMA
  product: string, board: string, arch: string, profile: string
  version: string
  /** The release name of a --release build; '' otherwise. */
  release: string
  sourceDateEpoch: number
  grade: Grade
  /** The bundle holds secret material. Always false: no root carries a secret (micad generates the access-point key
   * per device), and the bundle job is given none. */
  secretMaterial: boolean
  /** sha256 of each public certificate and key the bundle was built against. */
  trust: Record<string, string>
  /** sha256 of each file under locks/. */
  locks: Record<string, string>
  /** sha256 of each file of the fetched board that assembly reads besides the bundle (layout, images, flash). */
  boardFiles: Record<string, string>
  /** The inputs digest (mica.boot.inputs) of the packager image assembly runs. */
  tools: { packager: string }
  /** Every digest a signature covers or a signed record embeds, in signing order (re-derived by assembly). */
  toBeSigned: { entry: string, digests: Record<string, string> }[]
  files: BundleFile[]
}

const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

/** Every regular file under `directory` but bundle.json, by path, with its digest and size. */
export function bundleFiles(directory: string): BundleFile[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory() && !entry.isFile()) throw new Error(`${directory}: a bundle holds directories and regular files only: ${relative(directory, join(entry.parentPath, entry.name))}`)
      return entry.isFile()
    })
    .map(entry => relative(directory, join(entry.parentPath, entry.name)))
    .filter(path => path !== BUNDLE_RECORD)
    .sort()
    .map(path => ({ path, sha256: sha256(join(directory, path)), bytes: statSync(join(directory, path)).size }))
}

/** The grade of a signing workspace: a GENERATED marker makes it development. */
export function gradeOf(signing: string): Grade {
  const marker = join(signing, 'GENERATED')
  return existsSync(marker) && statSync(marker).size > 0 ? 'development' : 'release'
}

/** The public half of a signing workspace, by domain: the module certificate only for a kernel that signs modules. */
export function trustOf(signing: string, moduleCertificate?: string): Record<string, string> {
  return {
    verity: sha256(join(signing, 'verity/signer.cert.pem')),
    boot: sha256(join(signing, 'boot/signer.cert.pem')),
    updates: sha256(join(signing, 'updates/public.key')),
    ...(moduleCertificate === undefined ? {} : { module: sha256(moduleCertificate) }),
  }
}

/** sha256 of every file under `root`/`directory`, by its path relative to `root`. */
export function treeDigests(root: string, directory: string): Record<string, string> {
  return Object.fromEntries(readdirSync(join(root, directory), { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => relative(root, join(e.parentPath, e.name))).sort().map(path => [path, sha256(join(root, path))]))
}

function preparedParameters<T>(directory: string): T {
  return (JSON.parse(readFileSync(join(directory, 'prepared.json'), 'utf8')) as { parameters: T }).parameters
}

/**
 * The toBeSigned entries of a bundle, derived from its bytes: what the root, the modules, the support image, the
 * policy, the boot object, the firmware and the core set are signed over. Assembly derives them again and refuses a
 * difference. The deployment has no entry: it is made of the signed components and the generation.
 */
export function toBeSigned(dir: string): BundleRecord['toBeSigned'] {
  const files = (sub: string) => existsSync(join(dir, sub)) ? treeDigests(dir, sub) : {}
  const root = preparedParameters<{ rootHash: string }>(join(dir, 'root'))
  const kernel = preparedParameters<{ policy: unknown, signsModules: boolean }>(join(dir, 'kernel'))
  // A seeded set is already signed: its envelope and images; the pool's set: each core image to be signed.
  const coreSet = existsSync(join(dir, 'seed'))
    ? Object.fromEntries(Object.entries(files('seed')).filter(([path]) => path === 'seed/core-set.json' || path.endsWith('/core.img')))
    : Object.fromEntries(Object.entries(files('core-set/cores')).filter(([path]) => path.endsWith('/core.img')))
  return [
    { entry: 'root', digests: { 'rootHash': root.rootHash, 'root/rootfs.img': sha256(join(dir, 'root/rootfs.img')) } },
    ...(kernel.signsModules ? [{ entry: 'modules', digests: { 'kernel/modules.tar': sha256(join(dir, 'kernel/modules.tar')) } }] : []),
    { entry: 'support', digests: { 'kernel/modules.tar': sha256(join(dir, 'kernel/modules.tar')), ...files('kernel/firmware') } },
    { entry: 'policy', digests: { policy: createHash('sha256').update(canonicalJson(kernel.policy)).digest('hex') } },
    { entry: 'boot', digests: files('kernel/input') },
    { entry: 'firmware', digests: Object.fromEntries(Object.entries(files('firmware')).filter(([path]) => path !== 'firmware/prepared.json')) },
    { entry: 'coreSet', digests: coreSet },
  ]
}

/** Writes bundle.json for the bundle in `dir`: `record`, and every file of the bundle. */
export function writeBundleRecord(dir: string, record: Omit<BundleRecord, 'schema' | 'files' | 'toBeSigned'>) {
  const full: BundleRecord = { schema: BUNDLE_SCHEMA, ...record, toBeSigned: toBeSigned(dir), files: bundleFiles(dir) }
  writeFileSync(join(dir, BUNDLE_RECORD), canonicalJson(full), { flag: 'wx' })
  return full
}

export interface AssemblyExpectation {
  product: string, board: string
  grade: Grade
  trust: Record<string, string>
  boardFiles: Record<string, string>
  /** sha256 of each file under the workspace's locks/: the pins assembly signs under. */
  locks: Record<string, string>
  /** The boot policy the workspace derives for this product (kernelPolicy): what the signed UKI/FIT may carry. */
  policy: unknown
  /** The certificates a module-signing kernel must embed, in the kernel build's order (the verity certificate,
   *  then the module certificate); undefined when the workspace has no module certificate. */
  trustedKeys?: string
  /** A FIT board that verifies its boot object: the fetched U-Boot's control FDT and the workspace's boot
   *  certificates, which it must require exactly; undefined on a board without FIT trust. */
  fitTrust?: { dtb: string, certificates: string }
  /** The packager image's inputs digest; undefined to check it later, once the image is built. */
  packager?: string
}

/**
 * The bundle in `dir`, checked before any key is opened: its record for `expect`'s product and board; every file
 * hashed and compared with `files` (none missing, none extra, none changed); every toBeSigned entry derived again
 * from the bytes; its grade, its trust digests and the fetched board's files against the workspace's; its locks, its
 * boot policy, a module-signing kernel's embedded certificates and a FIT board's required boot keys against what
 * the workspace derives; its stamp's
 * coherence; and the packager. The record is only a claim: a bundle rewritten to agree with itself still meets the
 * workspace's own values here. Every refusal names the bundle, the entry and both values.
 */
export function checkBundle(dir: string, expect: AssemblyExpectation): BundleRecord {
  function refuse(what: string): never { throw new Error(`bundle ${dir}: ${what}; assembly refuses it before any key is opened`) }
  if (!existsSync(join(dir, BUNDLE_RECORD))) refuse(`no ${BUNDLE_RECORD}`)
  const record = JSON.parse(readFileSync(join(dir, BUNDLE_RECORD), 'utf8')) as BundleRecord
  if (record.schema !== BUNDLE_SCHEMA) refuse(`schema ${String(record.schema)}, not ${BUNDLE_SCHEMA}`)
  if (record.product !== expect.product || record.board !== expect.board) refuse(`it is a bundle of ${record.product} (board ${record.board}), not of ${expect.product} (board ${expect.board})`)
  const listed = new Map(record.files.map(f => [f.path, f]))
  const present = new Map(bundleFiles(dir).map(f => [f.path, f]))
  for (const [path, f] of listed) {
    const have = present.get(path)
    if (have === undefined) refuse(`file ${path} is missing (recorded sha256 ${f.sha256})`)
    if (have.sha256 !== f.sha256 || have.bytes !== f.bytes) refuse(`file ${path} differs: recorded sha256 ${f.sha256} (${f.bytes} bytes), found ${have.sha256} (${have.bytes} bytes)`)
  }
  for (const [path, f] of present) if (!listed.has(path)) refuse(`file ${path} is not in its record (found sha256 ${f.sha256})`)
  const derived = new Map(toBeSigned(dir).map(e => [e.entry, canonicalJson(e.digests)]))
  for (const e of record.toBeSigned) {
    const have = derived.get(e.entry)
    if (have !== canonicalJson(e.digests)) refuse(`toBeSigned ${e.entry}: recorded ${canonicalJson(e.digests)}, derived ${have ?? 'nothing'}`)
    derived.delete(e.entry)
  }
  for (const entry of derived.keys()) refuse(`toBeSigned ${entry} is derived from the bundle and not recorded`)
  if (record.grade !== expect.grade) refuse(`grade ${record.grade}, and the signing workspace is ${expect.grade}`)
  const domains = new Set([...Object.keys(record.trust), ...Object.keys(expect.trust)])
  for (const domain of domains)
    if (record.trust[domain] !== expect.trust[domain]) refuse(`trust ${domain}: recorded ${record.trust[domain] ?? 'none'}, the signing workspace has ${expect.trust[domain] ?? 'none'}`)
  for (const path of new Set([...Object.keys(record.boardFiles), ...Object.keys(expect.boardFiles)]))
    if (record.boardFiles[path] !== expect.boardFiles[path]) refuse(`board file ${path}: recorded ${record.boardFiles[path] ?? 'none'}, fetched ${expect.boardFiles[path] ?? 'none'}`)
  // The pins it was built under are the ones assembly signs under (E1).
  for (const path of new Set([...Object.keys(record.locks), ...Object.keys(expect.locks)]))
    if (record.locks[path] !== expect.locks[path]) refuse(`lock file ${path}: recorded ${record.locks[path] ?? 'none'}, the workspace has ${expect.locks[path] ?? 'none'}`)
  // The boot policy goes into the signed boot object: derived again from the board and the product (E2).
  const kernel = (JSON.parse(readFileSync(join(dir, 'kernel/prepared.json'), 'utf8')) as { parameters: { policy: unknown, signsModules: boolean } }).parameters
  if (canonicalJson(kernel.policy) !== canonicalJson(expect.policy)) refuse(`kernel policy: the bundle carries ${canonicalJson(kernel.policy)}, the workspace derives ${canonicalJson(expect.policy)}`)
  // A kernel that checks module signatures embeds the certificates it trusts: exactly the workspace's (E3). Whether
  // it checks them is read from the kernel's own config, not from the record's claim, and a workspace whose board
  // kernel signs modules holds every bundle to its certificates.
  const config = join(dir, 'kernel/config')
  const checksModules = existsSync(config) && signsModules(readFileSync(config, 'utf8'))
  if (checksModules !== kernel.signsModules) refuse(`kernel signsModules ${String(kernel.signsModules)}, and its config says ${String(checksModules)}`)
  if (checksModules || expect.trustedKeys !== undefined) {
    const embedded = existsSync(join(dir, 'kernel/trusted-keys.pem')) ? readFileSync(join(dir, 'kernel/trusted-keys.pem'), 'utf8') : undefined
    const digest = (text: string | undefined) => text === undefined ? 'none' : createHash('sha256').update(text).digest('hex')
    if (embedded === undefined || embedded !== expect.trustedKeys) refuse(`kernel trusted-keys.pem: the bundle's ${digest(embedded)}, the workspace's certificates ${digest(expect.trustedKeys)}`)
  }
  // The U-Boot a FIT board boots through requires exactly the workspace's boot keys, the ones assembly signs the FIT
  // with (E5): read from the fetched control FDT itself, which its loader embeds.
  if (expect.fitTrust !== undefined) {
    const { dtb, certificates } = expect.fitTrust
    if (!existsSync(dtb)) refuse(`the fetched board carries no ${dtb}, the control FDT its FIT trust is read from`)
    let why: string | undefined
    try { why = fitTrustMismatch(readFileSync(dtb), certificates) }
    catch (e) { why = `${dtb}: ${e instanceof Error ? e.message : String(e)}` }
    if (why !== undefined) refuse(`FIT trust: ${why}`)
  }
  // The stamp is assembly's to reproduce (E4).
  if (record.sourceDateEpoch !== SOURCE_DATE_EPOCH) refuse(`sourceDateEpoch ${record.sourceDateEpoch}, not ${SOURCE_DATE_EPOCH}`)
  if (record.release !== '' && record.version !== record.release) refuse(`version ${record.version} of release ${record.release}: a release is stamped with its name`)
  if (expect.packager !== undefined) checkPackager(dir, record, expect.packager)
  return record
}

/** The packager image assembly is about to run, against the bundle's record. */
export function checkPackager(dir: string, record: BundleRecord, packager: string) {
  if (record.tools.packager !== packager) throw new Error(`bundle ${dir}: tools packager: recorded ${record.tools.packager}, the packager image here is ${packager}; assembly refuses it before any key is opened`)
}
