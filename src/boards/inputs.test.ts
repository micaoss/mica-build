import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { builtComponent, hash, manifest, record } from './inputs.ts'

// The manifest records a certificate's hash only; any file stands in for one.
const dir = mkdtempSync(join(tmpdir(), 'board-inputs.'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const cert = join(dir, 'signer.cert.pem')
writeFileSync(cert, 'certificate\n')
const certs = { verity: cert, fit: cert }

test('a ubi board\'s flash.tsv is an input of its board component', () => {
  expect(manifest('qemu-armhf', 'board', undefined, certs).some(l => l.startsWith('file flash.tsv '))).toBe(true)
})

test('where a ubi board\'s loader reads the FIT is an input of its uboot component, and no other board\'s', () => {
  const lines = manifest('qemu-armhf', 'uboot', undefined, certs)
  for (const line of ['env BOOT_TRUST none', 'env UBOOT_UBI_MTD nor1', 'env FIT_UBI_ADDRESS 0x44000000', 'env FIT_UBI_LIMIT 33554432']) expect(lines).toContain(line)
  expect(manifest('cx3576', 'uboot', undefined, certs).filter(l => l.startsWith('env '))).toEqual([])
})

test('a board\'s interfaces.json is an input of its kernel component (its verify hook checks it against the DTS)', () => {
  expect(manifest('cx3576', 'kernel', undefined, certs).some(l => l.startsWith('file package/overlay/usr/share/mica/board/interfaces.json '))).toBe(true)
})

test('a kernel or firmware build records the hash of the component it built, and another target nothing', () => {
  const out = join(dir, 'out')
  expect(builtComponent('cx3576', 'kernel')).toBe('kernel')
  expect(builtComponent('cx3576', 'firmware')).toBe('uboot')
  expect(builtComponent('uefi-x64', 'firmware')).toBeUndefined()
  expect(builtComponent('cx3576', 'kernel-config')).toBeUndefined()
  expect(record('cx3576', 'kernel', out, certs)).toBe(join(out, 'cx3576/kernel.inputs'))
  expect(readFileSync(join(out, 'cx3576/kernel.inputs'), 'utf8')).toBe(`${hash('cx3576', 'kernel', undefined, certs)}\n`)
  expect(record('cx3576', 'firmware', out, certs)).toBe(join(out, 'cx3576/uboot.inputs'))
  expect(record('uefi-x64', 'firmware', out, certs)).toBeUndefined()
  expect(existsSync(join(out, 'uefi-x64'))).toBe(false)
})

test('the driver certificate is an input of a module-signing kernel, and of no other', () => {
  const module = join(dir, 'module.cert.pem')
  writeFileSync(module, 'driver certificate\n')
  const lines = manifest('uefi-x64', 'kernel', undefined, { ...certs, module })
  expect(lines.filter(l => l.startsWith('cert '))).toEqual([`cert module ${new Bun.CryptoHasher('sha256').update('driver certificate\n').digest('hex')}`, `cert verity ${new Bun.CryptoHasher('sha256').update('certificate\n').digest('hex')}`])
  expect(hash('uefi-x64', 'kernel', undefined, { ...certs, module })).not.toBe(hash('uefi-x64', 'kernel', undefined, { ...certs, module: cert }))
  expect(manifest('cx3576', 'kernel', undefined, { ...certs, module }).some(l => l.startsWith('cert module '))).toBe(false)
})

test('a board with its own upstream lock takes its trees from it, and the root\'s lock pins none of them', () => {
  const own = (b: string) => readFileSync(join(import.meta.dir, '../../boards', b, 'locks/upstream.lock'), 'utf8').split('\n').filter(l => l.startsWith('git\t'))
  const root = readFileSync(join(import.meta.dir, '../../locks/upstream.lock'), 'utf8')
  for (const [b, component, trees] of [['mini-x64', 'kernel', ['kernel']], ['cx3576', 'uboot', ['uboot', 'rkbin']]] as const) {
    const lines = manifest(b, component, undefined, { ...certs, module: certs.verity }).filter(l => l.startsWith('pin git-'))
    expect(lines).toEqual(trees.map(t => own(b).find(r => r.split('\t')[1] === `${b}-${t}`)!.split('\t')).map(r => `pin git-${r[1]!.slice(b.length + 1)} ${r[2]} ${r[3]} ${r[4]}`).sort())
    for (const t of trees) expect(root).not.toContain(`\t${b}-${t}\t`)
  }
})
