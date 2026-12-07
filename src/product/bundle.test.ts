// src/product/bundle.ts on a fixture bundle: what assembly refuses before it opens a key.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson } from '../image/components.ts'
import { BUNDLE_RECORD, checkBundle, checkPackager, gradeOf, toBeSigned, trustOf, writeBundleRecord, type AssemblyExpectation, type BundleRecord } from './bundle.ts'

let work: string, dir: string, signing: string, expectation: AssemblyExpectation
const POLICY = { board: { watchdog: { confirmS: 600 } } }
const TRUSTED_KEYS = 'verity certificate\nmodule certificate\n'
const LOCKS = { 'locks/upstream.lock': 'b'.repeat(64) }

const prepared = (path: string, parameters: unknown) => writeFileSync(join(path, 'prepared.json'), canonicalJson({ schema: 'mica/prepared/v1', parameters }))

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'bundle-test-'))
  signing = join(work, 'meta')
  for (const d of ['verity', 'boot', 'updates']) mkdirSync(join(signing, d), { recursive: true })
  writeFileSync(join(signing, 'verity/signer.cert.pem'), 'verity certificate\n')
  writeFileSync(join(signing, 'boot/signer.cert.pem'), 'boot certificate\n')
  writeFileSync(join(signing, 'updates/public.key'), 'AAAA\n')
  writeFileSync(join(signing, 'GENERATED'), 'development keys\n')
  dir = join(work, 'bundle')
  for (const d of ['root', 'kernel/input', 'kernel/firmware', 'firmware', 'core-set/cores/micad', 'lifecycle']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(dir, 'root/rootfs.img'), 'root image')
  prepared(join(dir, 'root'), { rootHash: 'a'.repeat(64) })
  writeFileSync(join(dir, 'kernel/modules.tar'), 'modules')
  writeFileSync(join(dir, 'kernel/trusted-keys.pem'), TRUSTED_KEYS)
  writeFileSync(join(dir, 'kernel/config'), 'CONFIG_MODULE_SIG=y\n')
  writeFileSync(join(dir, 'kernel/input/kernel'), 'kernel image')
  writeFileSync(join(dir, 'kernel/firmware/regulatory.db'), 'regdb')
  prepared(join(dir, 'kernel'), { policy: POLICY, signsModules: true })
  writeFileSync(join(dir, 'firmware/u-boot.bin'), 'loader')
  prepared(join(dir, 'firmware'), { board: 'b' })
  writeFileSync(join(dir, 'core-set/cores/micad/core.img'), 'core image')
  writeFileSync(join(dir, 'lifecycle/mica-runkit'), 'runkit')
  writeBundleRecord(dir, { product: 'b.basic', board: 'b', arch: 'armhf', profile: 'prod', version: 'v1', release: '', sourceDateEpoch: 1577836800,
    grade: gradeOf(signing), secretMaterial: false, trust: trustOf(signing), locks: LOCKS, boardFiles: { 'boards/b/layout.tsv': 'c'.repeat(64) }, tools: { packager: 'd'.repeat(64) } })
  expectation = { product: 'b.basic', board: 'b', grade: gradeOf(signing), trust: trustOf(signing), boardFiles: { 'boards/b/layout.tsv': 'c'.repeat(64) }, packager: 'd'.repeat(64),
    locks: LOCKS, policy: POLICY, trustedKeys: TRUSTED_KEYS }
})

/** The bundle changed by `change`, with bundle.json written again so that it agrees with itself: files and
 *  toBeSigned re-derive, so only a check against the workspace's own values can refuse it. */
function selfConsistent(fields: Partial<BundleRecord>, change: () => void = () => {}) {
  const { schema: _s, files: _f, toBeSigned: _t, ...record } = JSON.parse(readFileSync(join(dir, BUNDLE_RECORD), 'utf8')) as BundleRecord
  rmSync(join(dir, BUNDLE_RECORD))
  change()
  writeBundleRecord(dir, { ...record, ...fields })
}

describe('a tampered bundle that agrees with its own record is refused against the workspace (2e)', () => {
  test('rewritten unchanged, it passes', () => {
    selfConsistent({})
    expect(checkBundle(dir, expectation).product).toBe('b.basic')
  })
  test('E1: pins other than the workspace\'s', () => {
    selfConsistent({ locks: { 'locks/upstream.lock': 'e'.repeat(64) } })
    expect(() => checkBundle(dir, expectation)).toThrow(`lock file locks/upstream.lock: recorded ${'e'.repeat(64)}, the workspace has ${'b'.repeat(64)}`)
    selfConsistent({ locks: {} })
    expect(() => checkBundle(dir, expectation)).toThrow('lock file locks/upstream.lock: recorded none')
  })
  test('E2: a boot policy without its watchdog, or with data encryption dropped', () => {
    selfConsistent({}, () => prepared(join(dir, 'kernel'), { policy: { board: {} }, signsModules: true }))
    expect(() => checkBundle(dir, expectation)).toThrow('kernel policy: the bundle carries {"board":{}}')
    const encrypted = { ...POLICY, dataEncryption: { mode: 'tpm2' } }
    expect(() => checkBundle(dir, { ...expectation, policy: encrypted })).toThrow('the workspace derives')
  })
  test('E3: a module-signing kernel that embeds another certificate, or none', () => {
    selfConsistent({}, () => writeFileSync(join(dir, 'kernel/trusted-keys.pem'), TRUSTED_KEYS + 'an attacker certificate\n'))
    expect(() => checkBundle(dir, expectation)).toThrow('kernel trusted-keys.pem')
    selfConsistent({}, () => rmSync(join(dir, 'kernel/trusted-keys.pem')))
    expect(() => checkBundle(dir, expectation)).toThrow('kernel trusted-keys.pem: the bundle\'s none')
  })
  test('E3: a kernel that checks no module signature embeds nothing assembly compares', () => {
    selfConsistent({}, () => {
      rmSync(join(dir, 'kernel/trusted-keys.pem'))
      writeFileSync(join(dir, 'kernel/config'), '# CONFIG_MODULE_SIG is not set\n')
      prepared(join(dir, 'kernel'), { policy: POLICY, signsModules: false })
    })
    expect(checkBundle(dir, { ...expectation, trustedKeys: undefined }).product).toBe('b.basic')
  })
  test('E3: a record that claims no module signing for a kernel whose config checks them', () => {
    selfConsistent({}, () => { rmSync(join(dir, 'kernel/trusted-keys.pem')); prepared(join(dir, 'kernel'), { policy: POLICY, signsModules: false }) })
    expect(() => checkBundle(dir, expectation)).toThrow('kernel signsModules false, and its config says true')
  })
  test('E3: a workspace whose board kernel signs modules refuses a bundle without its certificates', () => {
    selfConsistent({}, () => {
      rmSync(join(dir, 'kernel/trusted-keys.pem'))
      writeFileSync(join(dir, 'kernel/config'), '# CONFIG_MODULE_SIG is not set\n')
      prepared(join(dir, 'kernel'), { policy: POLICY, signsModules: false })
    })
    expect(() => checkBundle(dir, expectation)).toThrow('kernel trusted-keys.pem: the bundle\'s none')
  })
  test('E4: a release stamped with another version, or another source date', () => {
    selfConsistent({ release: '20261206-0100', version: 'v1' })
    expect(() => checkBundle(dir, expectation)).toThrow('version v1 of release 20261206-0100')
    selfConsistent({ release: '', sourceDateEpoch: 1 })
    expect(() => checkBundle(dir, expectation)).toThrow('sourceDateEpoch 1, not 1577836800')
  })
  test('E5: a FIT board\'s fetched control FDT requires exactly the workspace\'s boot keys', () => {
    const fixture = (f: string) => join(import.meta.dir, '../../tests/fixtures/fit-trust', f)
    const a = readFileSync(fixture('a.crt'), 'utf8'), b = readFileSync(fixture('b.crt'), 'utf8')
    selfConsistent({})
    expect(checkBundle(dir, { ...expectation, fitTrust: { dtb: fixture('one.dtb'), certificates: a } }).product).toBe('b.basic')
    expect(checkBundle(dir, { ...expectation, fitTrust: { dtb: fixture('two.dtb'), certificates: a + b } }).product).toBe('b.basic')
    expect(() => checkBundle(dir, { ...expectation, fitTrust: { dtb: fixture('one.dtb'), certificates: b } })).toThrow('FIT trust: its control FDT embeds key-')
    expect(() => checkBundle(dir, { ...expectation, fitTrust: { dtb: fixture('two.dtb'), certificates: a } })).toThrow('FIT trust: its control FDT embeds key-')
    expect(() => checkBundle(dir, { ...expectation, fitTrust: { dtb: fixture('a.crt'), certificates: a } })).toThrow('Not a flattened device tree')
    expect(() => checkBundle(dir, { ...expectation, fitTrust: { dtb: join(work, 'u-boot.dtb'), certificates: a } })).toThrow('the fetched board carries no')
  })
})
afterEach(() => rmSync(work, { recursive: true, force: true }))

describe('a bundle as it was written', () => {
  test('passes, with every file listed and its toBeSigned entries in signing order', () => {
    const record = checkBundle(dir, expectation)
    expect(record.toBeSigned.map(e => e.entry)).toEqual(['root', 'modules', 'support', 'policy', 'boot', 'firmware', 'coreSet'])
    expect(record.files.map(f => f.path)).toContain('kernel/modules.tar')
    expect(record.files.map(f => f.path)).not.toContain(BUNDLE_RECORD)
    expect(record.grade).toBe('development')
    expect(record.secretMaterial).toBe(false)
  })
  test('a release workspace has no GENERATED marker', () => {
    rmSync(join(signing, 'GENERATED'))
    expect(gradeOf(signing)).toBe('release')
  })
})

describe('assembly refuses, before any key', () => {
  test('a changed file', () => {
    writeFileSync(join(dir, 'kernel/input/kernel'), 'another kernel')
    expect(() => checkBundle(dir, expectation)).toThrow('file kernel/input/kernel differs')
  })
  test('an extra file', () => {
    writeFileSync(join(dir, 'root/extra'), '')
    expect(() => checkBundle(dir, expectation)).toThrow('file root/extra is not in its record')
  })
  test('a missing file', () => {
    rmSync(join(dir, 'lifecycle/mica-runkit'))
    expect(() => checkBundle(dir, expectation)).toThrow('file lifecycle/mica-runkit is missing')
  })
  test('a toBeSigned entry that is not what the bytes derive', () => {
    const record = JSON.parse(readFileSync(join(dir, BUNDLE_RECORD), 'utf8')) as BundleRecord
    record.toBeSigned = record.toBeSigned.map(e => (e.entry === 'policy' ? { entry: 'policy', digests: { policy: 'e'.repeat(64) } } : e))
    writeFileSync(join(dir, BUNDLE_RECORD), canonicalJson(record))
    expect(() => checkBundle(dir, expectation)).toThrow('toBeSigned policy')
  })
  test('another trust digest', () => {
    writeFileSync(join(signing, 'boot/signer.cert.pem'), 'another boot certificate\n')
    expect(() => checkBundle(dir, { ...expectation, trust: trustOf(signing) })).toThrow('trust boot')
  })
  test('a trust domain the bundle was not built against', () => {
    writeFileSync(join(work, 'module.pem'), 'module certificate\n')
    expect(() => checkBundle(dir, { ...expectation, trust: trustOf(signing, join(work, 'module.pem')) })).toThrow('trust module: recorded none')
  })
  test('another grade', () => {
    expect(() => checkBundle(dir, { ...expectation, grade: 'release' })).toThrow('grade development, and the signing workspace is release')
  })
  test('another packager (platform)', () => {
    expect(() => checkBundle(dir, { ...expectation, packager: 'f'.repeat(64) })).toThrow('tools packager')
    const record = checkBundle(dir, { ...expectation, packager: undefined })
    expect(() => checkPackager(dir, record, 'f'.repeat(64))).toThrow('tools packager')
  })
  test('another board file', () => {
    expect(() => checkBundle(dir, { ...expectation, boardFiles: { 'boards/b/layout.tsv': '0'.repeat(64) } })).toThrow('board file boards/b/layout.tsv')
  })
  test('another product', () => {
    expect(() => checkBundle(dir, { ...expectation, product: 'b.full' })).toThrow('it is a bundle of b.basic')
  })
  test('a symlink in the bundle', () => {
    cpSync(join(dir, 'lifecycle/mica-runkit'), join(work, 'runkit'))
    rmSync(join(dir, 'lifecycle/mica-runkit'))
    Bun.spawnSync(['ln', '-s', join(work, 'runkit'), join(dir, 'lifecycle/mica-runkit')])
    expect(() => checkBundle(dir, expectation)).toThrow('directories and regular files only')
  })
})

test('toBeSigned of a seeded set names the published envelope, not a pool set', () => {
  rmSync(join(dir, 'core-set'), { recursive: true })
  mkdirSync(join(dir, 'seed/cores/micad'), { recursive: true })
  writeFileSync(join(dir, 'seed/core-set.json'), '{}')
  writeFileSync(join(dir, 'seed/cores/micad/core.img'), 'core image')
  expect(Object.keys(toBeSigned(dir).find(e => e.entry === 'coreSet')!.digests)).toEqual(['seed/core-set.json', 'seed/cores/micad/core.img'])
})
