import { afterAll, beforeAll, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { packComponent, packSupport, describeRoot, COMPONENT_TOOLS } from './component-build.ts'
import { prepareRoot, signRoot } from './component-steps.ts'
import { PREPARED, prepareThenSign } from './prepared.ts'
import { componentId } from './components.ts'
import { REPO_ROOT } from './paths.ts'
import { Toolbox } from './toolbox.ts'
import { OPEN_TIMEOUT_MS, TOOL_TIMEOUT_MS } from './testing.ts'

let scratch: string
let tb: Toolbox
let signing: { key: string, certificate: string }

beforeAll(async () => {
  scratch = mkdtempSync(join(REPO_ROOT, '.tmp/components-'))
  tb = await Toolbox.open(COMPONENT_TOOLS, { mounts: [scratch] })
  signing = { key: join(scratch, 'key.pem'), certificate: join(scratch, 'cert.pem') }
  await tb.must(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=component-test', '-keyout', signing.key, '-out', signing.certificate])
  for (const path of ['root/usr/lib/modules', 'root/usr/lib/firmware', 'root/etc', 'support/lib/modules/6.12.1'])
    mkdirSync(join(scratch, path), { recursive: true })

  writeFileSync(join(scratch, 'root/etc/os-release'), 'ID=mica\nVERSION_ID=one\n')
  for (const index of ['modules.dep', 'modules.builtin', 'modules.order'])
    writeFileSync(join(scratch, 'support/lib/modules/6.12.1', index), '')

  await tb.must(['tar', '-C', join(scratch, 'support'), '-cf', join(scratch, 'modules.tar'), 'lib'])
}, OPEN_TIMEOUT_MS)

afterAll(async () => {
  if (tb) await tb.close()
  if (scratch) rmSync(scratch, { recursive: true, force: true })
}, TOOL_TIMEOUT_MS)

test('independent root and support producers retain identical unchanged component bytes', async () => {
  const support = await packSupport(join(scratch, 'modules.tar'), '6.12.1', undefined, join(scratch, 'kernel-one'), signing, tb)
  const root = await packComponent(join(scratch, 'root'), join(scratch, 'root-one'), 'rootfs', signing, tb)
  const first = describeRoot('amd64', root)
  expect(first.id).toBe(componentId(first))
  expect(root.image.bytes % 4096).toBe(0)
  expect(root.image.bytes).toBeLessThan(1048576)
  writeFileSync(join(scratch, 'root/etc/os-release'), 'ID=mica\nVERSION_ID=two\n')
  const changed = await packComponent(join(scratch, 'root'), join(scratch, 'root-two'), 'rootfs', signing, tb)
  expect(changed.image.sha256).not.toBe(root.image.sha256)
  const unchanged = await packSupport(join(scratch, 'modules.tar'), '6.12.1', undefined, join(scratch, 'kernel-two'), signing, tb)
  expect(unchanged).toEqual(support)
  expect(readFileSync(join(scratch, 'kernel-one/support.img'))).toEqual(readFileSync(join(scratch, 'kernel-two/support.img')))
  await tb.must(['veritysetup', 'verify', join(scratch, 'root-one/rootfs.img'), join(scratch, 'root-one/rootfs.img'), root.rootHash,
    '--no-superblock', '--data-blocks', String(root.verity.dataBlocks), '--hash-offset', String(root.verity.hashOffset), '--salt', root.verity.salt])
}, 60000)

/** Every file under `directory`, by path, with its bytes. */
function tree(directory: string): Record<string, Buffer> {
  return Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name)).sort().map(path => [path.slice(directory.length + 1), readFileSync(path)]))
}

test('a root prepared then signed is byte for byte the root of the single call', async () => {
  // A composed root as the compose stage leaves it: its verity image and build parameters, and its package database.
  const packed = await packComponent(join(scratch, 'root'), join(scratch, 'compose-source'), 'rootfs', signing, tb)
  const build = join(scratch, 'build')
  mkdirSync(join(build, 'build-inputs'), { recursive: true })
  copyFileSync(join(scratch, 'compose-source/rootfs.img'), join(build, 'rootfs-verity.img'))
  const v = packed.verity
  writeFileSync(join(build, 'rootfs-verity.env'), [`VERITY_ROOT_HASH=${packed.rootHash}`, `VERITY_SALT=${v.salt}`, 'VERITY_HASH_ALGO=sha256',
    'VERITY_DATA_BLOCK_SIZE=4096', 'VERITY_HASH_BLOCK_SIZE=4096', `VERITY_DATA_BLOCKS=${v.dataBlocks}`, `VERITY_HASH_START_BLOCK=${v.dataBlocks}`,
    `VERITY_DATA_SECTORS=${v.hashOffset / 512}`, `SQUASHFS_BYTES=${v.hashOffset}`, `IMAGE_BYTES=${packed.image.bytes}`].join('\n') + '\n')
  writeFileSync(join(build, 'build-inputs/manifest.tsv'), 'mica-system\t1.0\nbusybox\t1.38\n')

  await prepareThenSign(join(scratch, 'root-single'), prepared => prepareRoot(build, 'armhf', prepared), prepared => signRoot(prepared, join(scratch, 'root-single'), signing))
  await prepareRoot(build, 'armhf', join(scratch, 'root-prepared'))
  expect(readdirSync(join(scratch, 'root-prepared')).sort()).toEqual([PREPARED, 'rootfs.img', 'rootfs.roothash'])
  await signRoot(join(scratch, 'root-prepared'), join(scratch, 'root-signed'), signing)

  const single = tree(join(scratch, 'root-single'))
  expect(Object.keys(single)).toEqual(['rootfs.img', 'rootfs.json', 'rootfs.roothash', 'rootfs.roothash.p7s'])
  expect(tree(join(scratch, 'root-signed'))).toEqual(single)
  expect(existsSync(join(scratch, 'root-single.prepared'))).toBe(false)
  const record = JSON.parse(single['rootfs.json']!.toString())
  expect(record.content.rootHash).toBe(packed.rootHash)
  expect(record.provides).toEqual({ 'mica-system': '1.0' })
}, 60000)

test('signing refuses a prepared root that is not as it was prepared', async () => {
  const prepared = join(scratch, 'root-prepared')
  writeFileSync(join(prepared, 'extra'), '')
  await expect(signRoot(prepared, join(scratch, 'root-extra'), signing)).rejects.toThrow('its files differ')
  rmSync(join(prepared, 'extra'))
  const hash = readFileSync(join(prepared, 'rootfs.roothash'), 'utf8')
  writeFileSync(join(prepared, 'rootfs.roothash'), hash.replace(/^./, c => (c === '0' ? '1' : '0')))
  await expect(signRoot(prepared, join(scratch, 'root-edited'), signing)).rejects.toThrow('its files differ')
  writeFileSync(join(prepared, 'rootfs.roothash'), hash)
  await expect(signRoot(join(scratch, 'root-signed'), join(scratch, 'root-twice'), signing)).rejects.toThrow()
  expect(existsSync(join(scratch, 'root-extra')) || existsSync(join(scratch, 'root-edited')) || existsSync(join(scratch, 'root-twice'))).toBe(false)
}, 30000)

test('refuse mismatched module release, stale output, and kernel data inside a userspace root', async () => {
  await expect(packSupport(join(scratch, 'modules.tar'), '6.12.2', undefined, join(scratch, 'wrong'), signing, tb)).rejects.toThrow('module release')
  await expect(packComponent(join(scratch, 'root'), join(scratch, 'root-one'), 'rootfs', signing, tb)).rejects.toThrow('exists')
  mkdirSync(join(scratch, 'root/usr/lib/modules/6.12.1'))
  await expect(packComponent(join(scratch, 'root'), join(scratch, 'invalid-root'), 'rootfs', signing, tb)).rejects.toThrow('kernel support')
}, 30000)
