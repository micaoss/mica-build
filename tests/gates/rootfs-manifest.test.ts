// src/rootfs/resolve.ts, driven over the boards, radios and features this repository actually supports
// (make os-rootfs-manifest-test; the boards' manifests come out of the fetched bundles, make board-fetch-all).
//
// Three things are asserted and the third is the one that is easy to skip:
//
//   1. THE RESOLVED SETS, for every board, and for a build that declines every feature. Written out literally: a
//      test that recomputed the answer from the manifests would agree with any manifest at all.
//   2. EVERY REFUSAL, each proven RED BY MUTATION. A copy of the manifest tree is made under tmp/, perturbed there,
//      and the refusal is required to fire on the copy and NOT on the pristine one -- a negative test whose removal
//      changes nothing is not a test. Each is matched on a FRAGMENT of its message and not on the refusal alone,
//      because a perturbed tree is usually true of more than one refusal at once; and every fragment is then
//      required to be absent from all the other refusals' messages, so a fragment that stopped discriminating fails
//      here rather than silently accepting whichever refusal happened to fire.
//   3. THE REVERSE DIRECTION: every package the lock and the producers declare has to be reachable by SOME legal
//      resolution. A package no manifest can ever name is a package the composer will never install, and nothing
//      else in this repository would notice -- every check downstream of composition runs over the set that WAS
//      installed.
//
// No docker, no build, no pool: this reads manifests and the pins. The resolver runs in-process.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { boards } from '../../src/boards/boards.ts'
import { rows } from '../../src/pool/pool.ts'
import { HARDWARE_FEATURES, plainValue, product } from '../../src/product/product.ts'
import { declaredPackages, main as resolveMain, PACKAGES_DIR, resolve, ResolveError } from '../../src/rootfs/resolve.ts'

const REPO_ROOT = resolvePath(import.meta.dir, '../..')
const BOARDS_OUT = join(REPO_ROOT, '_out/boards')
const bd = (board: string) => join(BOARDS_OUT, board, 'manifests')
// tmp/ and not /tmp: the repository-local scratch, per .gitignore.
mkdirSync(join(REPO_ROOT, 'tmp'), { recursive: true })
const SCRATCH = mkdtempSync(join(REPO_ROOT, 'tmp', 'rootfs-manifest.'))
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }))

let declared: Set<string>
// declaredPackages() reads the pool manifests from the registry: about 0.5 s warm, the whole file 1.6-2.6 s on
// CI, and once over bun's default 5 s on a slow registry answer. The hook gets its own bound.
beforeAll(async () => { declared = await declaredPackages() }, 60_000)

type Outcome = { ok: true, set: string[] } | { ok: false, message: string }
/** The resolver over a NAMED manifest directory, so the same call drives the tracked manifests and a perturbed copy
 * against the same producers. The directory is what differs between the trees, so it is normalised out of a refusal
 * before the messages are compared to each other. */
async function run(dir: string, board: string, boardDir: string, features: string, components?: string, init?: string, storageLayout?: string, storage?: string, engine?: string, ssh?: string): Promise<Outcome> {
  try { return { ok: true, set: await resolve({ board, boardDir, features, init, engine, ssh, storage, components, packagesDir: dir, declared, storageLayout }) } }
  catch (e) {
    if (!(e instanceof ResolveError)) throw e
    return { ok: false, message: e.message.replaceAll(dir, '<MANIFESTS>') }
  }
}
async function resolved(dir: string, board: string, boardDir: string, features: string): Promise<string> {
  const r = await run(dir, board, boardDir, features)
  if (!r.ok) throw new Error(`the resolver refused a legal resolution: ${r.message}`)
  return r.set.join(' ')
}

// The features a product selects, read through src/product/product.ts, the one reader of product.env.
const featuresOf = (name: string) => product(name).features

// mica-busybox is in EVERY set below, including CX_MINIMAL, and that is what rootfs/packages/common.pkgs holding it
// means: the emergency binary is not declinable, because the build that declined it is the image an operator is
// holding when they need it.
const CX_DEV = 'bash coreutils diffutils dmsetup findutils grep gzip kmod login mica-bluetooth mica-board-cx3576 mica-busybox mica-ca-trust mica-deploy mica-mqtt-broker mica-mqttd mica-podman mica-sftp-server mica-ssh mica-system mica-systemd mica-tzdata mica-wifi mica-wifi-ap nftables procps sed systemd systemd-repart systemd-resolved systemd-sysv systemd-timesyncd udev'
// Kernel and module payloads are independent of every user-space root.
const X64_DEV = 'bash coreutils diffutils dmsetup findutils grep gzip kmod login mica-board-uefi-x64 mica-busybox mica-ca-trust mica-deploy mica-mqtt-broker mica-mqttd mica-podman mica-sftp-server mica-ssh mica-system mica-systemd mica-tzdata nftables procps sed systemd systemd-repart systemd-resolved systemd-sysv systemd-timesyncd udev'
// uefi-arm64 is uefi-x64's set with its own board package: the two boards differ in architecture and firmware, not
// in what userland the image carries. Spelled out rather than derived from X64_DEV by substitution -- a set computed
// from another set agrees with it by construction and would not notice the day they stop agreeing.
const VA_DEV = 'bash coreutils diffutils dmsetup findutils grep gzip kmod login mica-board-uefi-arm64 mica-busybox mica-ca-trust mica-deploy mica-mqtt-broker mica-mqttd mica-podman mica-sftp-server mica-ssh mica-system mica-systemd mica-tzdata nftables procps sed systemd systemd-repart systemd-resolved systemd-sysv systemd-timesyncd udev'
const CX_MINIMAL = 'login mica-board-cx3576 mica-busybox mica-ca-trust mica-deploy mica-sftp-server mica-system mica-systemd mica-tzdata systemd systemd-repart systemd-resolved systemd-sysv systemd-timesyncd udev'

// ---------------------------------------------------------------------------------------------------------------
// 1. The resolved sets.
// ---------------------------------------------------------------------------------------------------------------

test.each([
  ['cx3576.dev', 'cx3576', CX_DEV],
  ['uefi-x64.dev', 'uefi-x64', X64_DEV],
  ['uefi-arm64.dev', 'uefi-arm64', VA_DEV],
])('%s resolves to its literal set', async (name, board, want) => {
  expect(await resolved(PACKAGES_DIR, board, bd(board), featuresOf(name))).toBe(want)
})

// A radio-less board carries no OTHER board's package and no radio package. Asserted on its own and not left to the
// literals above, because one board's packages leaking into another's image is a failure an updated expectation
// would absorb without anyone reading it. Over BOTH radio-less boards, so that it cannot pass on the one board the
// resolver was written around.
test.each(['uefi-x64', 'uefi-arm64'])('%s dev carries no other board package and no radio package', async (board) => {
  const set = (await resolved(PACKAGES_DIR, board, bd(board), featuresOf(`${board}.dev`))).split(' ')
  expect(set.filter(p => ['mica-wifi', 'mica-wifi-ap', 'mica-bluetooth'].includes(p) || (p.startsWith('mica-board-') && p !== `mica-board-${board}`))).toEqual([])
})

// Selecting ONE radio leaves the other out: wifi and bluetooth are independent features, which is the whole point
// of the split -- an umbrella token would carry both together.
test('cx3576 dev, features without bluetooth keep Wi-Fi, and without wifi keep Bluetooth', async () => {
  expect(await resolved(PACKAGES_DIR, 'cx3576', bd('cx3576'), 'micad ui ssh tools mqtt containers wifi'))
    .toBe('bash coreutils diffutils dmsetup findutils grep gzip kmod login mica-board-cx3576 mica-busybox mica-ca-trust mica-deploy mica-mqtt-broker mica-mqttd mica-podman mica-sftp-server mica-ssh mica-system mica-systemd mica-tzdata mica-wifi mica-wifi-ap nftables procps sed systemd systemd-repart systemd-resolved systemd-sysv systemd-timesyncd udev')
  expect(await resolved(PACKAGES_DIR, 'cx3576', bd('cx3576'), 'micad ui ssh tools mqtt containers bluetooth'))
    .toBe('bash coreutils diffutils dmsetup findutils grep gzip kmod login mica-bluetooth mica-board-cx3576 mica-busybox mica-ca-trust mica-deploy mica-mqtt-broker mica-mqttd mica-podman mica-sftp-server mica-ssh mica-system mica-systemd mica-tzdata nftables procps sed systemd systemd-repart systemd-resolved systemd-sysv systemd-timesyncd udev')
})

// The container engine is the product's: docker takes mica-docker in place of mica-podman and nothing else, and
// uefi-x64.docker is uefi-x64.dev's set so (its profile and its iproute2 aside, which select no other engine).
test('CONTAINER_ENGINE=docker selects mica-docker in place of mica-podman', async () => {
  const podman = await resolve({ board: 'uefi-x64', boardDir: bd('uefi-x64'), features: featuresOf('uefi-x64.docker'), packagesDir: PACKAGES_DIR, declared })
  const docker = await resolve({ board: 'uefi-x64', boardDir: bd('uefi-x64'), features: featuresOf('uefi-x64.docker'), engine: product('uefi-x64.docker').engine, packagesDir: PACKAGES_DIR, declared })
  expect(product('uefi-x64.docker').engine).toBe('docker')
  expect([podman.filter(p => !docker.includes(p)), docker.filter(p => !podman.includes(p))]).toEqual([['mica-podman'], ['mica-docker']])
})

// An umbrella token is refused, not quietly tolerated.
test('--features radios is refused: there is no umbrella token', async () => {
  expect((await run(PACKAGES_DIR, 'cx3576', bd('cx3576'), 'radios')).ok).toBe(false)
})

// Declining every feature drops exactly the feature packages and leaves a legal image set: common and one board.
// No product declares it, so this is where the floor is proved.
test('the floor on cx3576 is common and the board, and leaves out exactly the feature packages', async () => {
  expect(await resolved(PACKAGES_DIR, 'cx3576', bd('cx3576'), '')).toBe(CX_MINIMAL)
  expect(CX_DEV.split(' ').filter(p => !CX_MINIMAL.split(' ').includes(p)).join(' '))
    .toBe('bash coreutils diffutils dmsetup findutils grep gzip kmod mica-bluetooth mica-mqtt-broker mica-mqttd mica-podman mica-ssh mica-wifi mica-wifi-ap nftables procps sed')
})

// A board whose DATA is UBIFS selects mica-storage-ubi, which stands in for e2fsprogs and fdisk: the OpenRC init
// takes openrc alone. A disk board's OpenRC root keeps fdisk.
test('the storage model selects its packages, and mica-storage-ubi replaces fdisk', async () => {
  const of = async (storage: string) => resolve({ board: 'qemu-armhf', boardDir: bd('qemu-armhf'), features: '', init: 'openrc', storage, packagesDir: PACKAGES_DIR, declared })
  const ubi = await of('ubi'), gpt = await of('gpt')
  expect(ubi.filter(p => !gpt.includes(p))).toEqual(['mica-storage-ubi'])
  expect(gpt.filter(p => !ubi.includes(p))).toEqual(['fdisk'])
  await expect(of('nand')).rejects.toThrow('neither gpt nor ubi')
})

// The bluetooth radio is mica-bluetooth on systemd and mica-bluetooth-mini on OpenRC (INIT_TAKES): an OpenRC root
// cannot carry the udev Debian's bluez depends on. The product names the radio only.
test('the bluetooth radio takes mica-bluetooth-mini on OpenRC and mica-bluetooth on systemd', async () => {
  const of = async (init: string) => resolve({ board: 'cx3576', boardDir: bd('cx3576'), features: 'bluetooth', init, packagesDir: PACKAGES_DIR, declared })
  const openrc = await of('openrc'), systemd = await of('systemd')
  expect(openrc).toContain('mica-bluetooth-mini')
  expect(openrc).not.toContain('mica-bluetooth')
  expect(systemd).toContain('mica-bluetooth')
  expect(systemd).not.toContain('mica-bluetooth-mini')
  // A manifest that names the OpenRC package by hand is refused on systemd, and not on OpenRC.
  const dir = mutate('bluetooth-mini-by-hand')
  writeFileSync(join(dir, 'radio-bluetooth.pkgs'), 'mica-bluetooth-mini\n')
  const bySystemd = await run(dir, 'cx3576', bd('cx3576'), 'bluetooth', undefined, 'systemd')
  expect(bySystemd.ok ? '' : bySystemd.message).toContain('which only the openrc init takes')
  expect((await run(dir, 'cx3576', bd('cx3576'), 'bluetooth', undefined, 'openrc')).ok).toBe(true)
})

test.each(boards().map(b => b.name).filter(b => b !== 'cx3576'))('the floor composes on %s with no feature', async (board) => {
  const r = await run(PACKAGES_DIR, board, bd(board), '')
  expect(r.ok ? '' : r.message).toBe('')
})

// ---------------------------------------------------------------------------------------------------------------
// 2. The refusals, each proven red by mutation.
// ---------------------------------------------------------------------------------------------------------------

const copy = (from: string, name: string) => { const dir = join(SCRATCH, name); cpSync(from, dir, { recursive: true }); return dir }
const mutate = (name: string) => copy(PACKAGES_DIR, name)
const mutateBoard = (name: string, board: string) => copy(bd(board), `${name}-${board}`)

// A copy of the manifest tree that nothing perturbs; every mutation below is measured against it.
test('the pristine copy under tmp/ resolves identically to the tracked tree', async () => {
  expect(await resolved(mutate('pristine'), 'cx3576', bd('cx3576'), featuresOf('cx3576.dev'))).toBe(CX_DEV)
})

const refusals: { label: string, token: string, message: string }[] = []
/** The refusal has to fire, and with a message carrying its fragment, or it is some OTHER refusal firing. */
async function expectRefusal(label: string, token: string, outcome: Promise<Outcome>) {
  const r = await outcome
  expect(r.ok, `${label}: the resolver SUCCEEDED where it had to refuse. It printed: ${r.ok ? r.set.join(' ') : ''}`).toBe(false)
  if (r.ok) return
  expect(r.message, `${label}: refused, but with a message that does not carry '${token}', so this is some OTHER refusal firing`).toContain(token)
  refusals.push({ label, token, message: r.message })
}

test('(a) an unknown feature is refused, a legal list is not, and a new feature manifest makes a name legal', async () => {
  const cx = featuresOf('cx3576.dev')
  await expectRefusal('unknown feature in --features', 'zigbee', run(PACKAGES_DIR, 'cx3576', bd('cx3576'), `${cx} zigbee`))
  expect((await run(PACKAGES_DIR, 'cx3576', bd('cx3576'), 'micad containers wifi bluetooth')).ok, 'a feature list without mqtt was refused on the tracked tree').toBe(true)
  // The stronger direction: a NEW feature manifest makes a previously illegal name legal, which a hardcoded list
  // of features could not do.
  const dir = mutate('feature-added')
  writeFileSync(join(dir, 'feature-zigbee.pkgs'), '# scratch mutation\nmica-mqttd\n')
  expect((await run(dir, 'cx3576', bd('cx3576'), `${cx} zigbee`)).ok, 'feature-zigbee.pkgs was added to a copy and zigbee was still refused, so the feature list does not come from the manifests').toBe(true)
})

test('(b) a manifest line naming a package nothing declares is refused', async () => {
  const dir = mutate('undeclared-package')
  writeFileSync(join(dir, 'common.pkgs'), 'mica-not-a-real-package\n', { flag: 'a' })
  await expectRefusal('manifest names a package no producer declares', 'mica-not-a-real-package', run(dir, 'cx3576', bd('cx3576'), featuresOf('cx3576.dev')))
})

// The image profile is not a resolver input: it selects no package. The only case that goes through the CLI, since
// the refusal is of the argument.
test('(c) --profile is refused', async () => {
  const error = console.error
  console.error = () => {}
  try { expect(await resolveMain(['--board', 'cx3576', '--board-dir', bd('cx3576'), '--profile', 'dev', '--features', featuresOf('cx3576.dev')])).not.toBe(0) }
  finally { console.error = error }
})

// (d) The fragment matters more here than anywhere else: an empty resolution also carries no board package, so both
// refusals are true of this tree and only the first to run says the useful thing.
test('(d) an empty resolution, and one with no board package, are refused by name', async () => {
  const cx = featuresOf('cx3576.dev')
  const dir = mutate('empty-resolution'), bdir = mutateBoard('empty-resolution', 'cx3576')
  for (const d of [dir, bdir]) for (const f of readdirSync(d).filter(f => f.endsWith('.pkgs'))) writeFileSync(join(d, f), '')
  await expectRefusal('empty resolution', 'is EMPTY', run(dir, 'cx3576', bdir, cx))
  const nobp = mutateBoard('no-board-package', 'cx3576')
  writeFileSync(join(nobp, 'board.pkgs'), '')
  await expectRefusal('resolution carries no board package', 'NO board package', run(PACKAGES_DIR, 'cx3576', nobp, cx))
})

// (e) The two halves of the split, each refused by name.
test('(e) a board manifest in the engine directory, and a bundle with no board.pkgs, are refused', async () => {
  const cx = featuresOf('cx3576.dev')
  const dir = mutate('board-manifest-in-engine')
  writeFileSync(join(dir, 'board-cx3576.pkgs'), 'mica-board-cx3576\n')
  await expectRefusal('a board manifest in the engine directory', 'board manifest in the engine', run(dir, 'cx3576', bd('cx3576'), cx))
  const bdir = mutateBoard('no-board-manifest', 'cx3576')
  rmSync(join(bdir, 'board.pkgs'))
  await expectRefusal('a board bundle with no board.pkgs', 'no board.pkgs', run(PACKAGES_DIR, 'cx3576', bdir, cx))
})

// (f) The engine is one the manifests install, and only a product with containers names one.
test('(f) an unknown container engine, an engine without containers, and both engines, are refused', async () => {
  await expectRefusal('an engine no engine-<engine>.pkgs installs', 'none this repository installs; the engines are', run(PACKAGES_DIR, 'uefi-x64', bd('uefi-x64'), 'micad containers', undefined, undefined, undefined, undefined, 'lxc'))
  await expectRefusal('an engine without the containers feature', 'does not name containers', run(PACKAGES_DIR, 'uefi-x64', bd('uefi-x64'), 'micad ssh', undefined, undefined, undefined, undefined, 'docker'))
  const dir = mutate('both-engines')
  writeFileSync(join(dir, 'engine-docker.pkgs'), 'mica-podman\n', { flag: 'a' })
  await expectRefusal('both engines in one resolution', 'carries both mica-podman and mica-docker', run(dir, 'uefi-x64', bd('uefi-x64'), 'micad containers', undefined, undefined, undefined, undefined, 'docker'))
  expect((await run(dir, 'uefi-x64', bd('uefi-x64'), 'micad containers')).ok, 'the podman resolution of the same copy reads no engine-docker.pkgs').toBe(true)
})

// (g) The SSH server is one the manifests install, and only a product with ssh names one; each takes its own package.
test('(g) the SSH server: dropbear by default, openssh in its place, an unknown one, one without ssh, and both, refused', async () => {
  const dropbear = await run(PACKAGES_DIR, 'uefi-x64', bd('uefi-x64'), 'micad ssh')
  const openssh = await run(PACKAGES_DIR, 'uefi-x64', bd('uefi-x64'), 'micad ssh', undefined, undefined, undefined, undefined, undefined, 'openssh')
  const none = await run(PACKAGES_DIR, 'uefi-x64', bd('uefi-x64'), 'micad')
  if (!dropbear.ok || !openssh.ok || !none.ok) throw new Error('a legal SSH resolution was refused')
  expect([dropbear.set.includes('mica-ssh'), dropbear.set.includes('mica-openssh')]).toEqual([true, false])
  expect([openssh.set.includes('mica-ssh'), openssh.set.includes('mica-openssh')]).toEqual([false, true])
  expect([none.set.includes('mica-ssh'), none.set.includes('mica-openssh')]).toEqual([false, false])
  await expectRefusal('an SSH server no ssh-<server>.pkgs installs', 'none this repository installs; the SSH servers are', run(PACKAGES_DIR, 'uefi-x64', bd('uefi-x64'), 'micad ssh', undefined, undefined, undefined, undefined, undefined, 'telnetd'))
  await expectRefusal('an SSH server without the ssh feature', 'does not name ssh', run(PACKAGES_DIR, 'uefi-x64', bd('uefi-x64'), 'micad', undefined, undefined, undefined, undefined, undefined, 'openssh'))
  const dir = mutate('both-ssh-servers')
  writeFileSync(join(dir, 'ssh-openssh.pkgs'), 'mica-ssh\n', { flag: 'a' })
  await expectRefusal('both SSH servers in one resolution', 'carries both mica-ssh and mica-openssh', run(dir, 'uefi-x64', bd('uefi-x64'), 'micad ssh', undefined, undefined, undefined, undefined, undefined, 'openssh'))
  expect((await run(dir, 'uefi-x64', bd('uefi-x64'), 'micad ssh')).ok, 'the dropbear resolution of the same copy reads no ssh-openssh.pkgs').toBe(true)
})

// Every refusal must have its OWN message, and every fragment matched above must be absent from every OTHER
// refusal's message: otherwise a fragment could match all six and each expectRefusal would assert nothing beyond a
// refusal.
test('each refusal has its own message, and each fragment appears in its own and in none of the others', () => {
  expect(refusals.length, 'not one refusal was recorded, so this compares nothing against nothing').toBe(12)
  expect(new Set(refusals.map(r => r.message)).size).toBe(refusals.length)
  const shared = refusals.flatMap(a => refusals.filter(b => b !== a && b.message.includes(a.token)).map(b => `'${a.token}' (${a.label}) also appears in the message for ${b.label}`))
  expect(shared).toEqual([])
})

// ---------------------------------------------------------------------------------------------------------------
// 3. The reverse direction: every declared package reachable.
// ---------------------------------------------------------------------------------------------------------------

// Packages that NO legal resolution can name, with the reason each is exempt. A written list rather than a
// tolerance: a package that quietly stops being reachable is a package the composer stops installing.
const UNREACHABLE_OK: Record<string, string> = {
  'mica-lifecycle': 'mica-runkit is taken out of the archive by src/pool/deploy-pool.ts --lifecycle into the image\'s own root, never installed by APT',
  'mica-systemd-boot': 'the unsigned systemd-boot loader src/boot/build-tools.ts signs into the firmware component, never installed into a root',
}

test('every package the lock declares is reachable by some legal resolution, or exempt by name', async () => {
  // The lock's rows are the declared packages: what locks/ imports is what the composer installs.
  const lockDeclared = [...new Set((await rows()).map(r => r[0]))]
  // The legal space, from the manifest tree and the board files rather than a list written here: a board, radio or
  // feature added to the repository is enumerated the day it lands.
  const all = [...new Set(readdirSync(PACKAGES_DIR).map(f => /^(?:feature|radio)-(.+)\.pkgs$/.exec(f)?.[1]).filter(f => f !== undefined))].sort()
  const reached = new Set<string>(), refused: string[] = []
  let resolutions = 0
  for (const { name: board } of boards()) {
    const has = plainValue(join(BOARDS_OUT, board, 'board.env'), 'BOARD_FEATURES').split(/\s+/)
    const storage = plainValue(join(BOARDS_OUT, board, 'board.env'), 'BOARD_STORAGE') || 'gpt'
    const takes = all.filter(f => !HARDWARE_FEATURES.includes(f) || has.includes(f))
    // The full power set, not just "select all": that alone would pass over a resolver that ignored --features.
    // Under every init the manifests offer.
    // Under every init the manifests offer, with containers under every engine and with ssh under every SSH server.
    const inits = readdirSync(PACKAGES_DIR).map(f => /^init-(.+)\.pkgs$/.exec(f)?.[1]).filter(i => i !== undefined)
    const engines = readdirSync(PACKAGES_DIR).map(f => /^engine-(.+)\.pkgs$/.exec(f)?.[1]).filter(e => e !== undefined)
    const servers = readdirSync(PACKAGES_DIR).map(f => /^ssh-(.+)\.pkgs$/.exec(f)?.[1]).filter(s => s !== undefined)
    for (const init of inits) {
      for (let mask = 0; mask < 1 << takes.length; mask++) {
        const features = takes.filter((_f, i) => (mask >> i) & 1).join(' ')
        for (const engine of features.split(' ').includes('containers') ? engines : ['']) {
          for (const ssh of features.split(' ').includes('ssh') ? servers : ['']) {
            const r = await run(PACKAGES_DIR, board, bd(board), features, undefined, init, undefined, storage, engine, ssh)
            if (!r.ok) { refused.push(`--board ${board} --init ${init} --engine '${engine}' --ssh '${ssh}' --features '${features}': ${r.message}`); continue }
            resolutions++
            for (const p of r.set) reached.add(p)
          }
        }
      }
    }
    // Optional board components must also be reachable through their explicit selection.
    for (const f of readdirSync(bd(board)).filter(f => /^component-.+\.pkgs$/.test(f))) {
      const component = f.slice('component-'.length, -'.pkgs'.length)
      const r = await run(PACKAGES_DIR, board, bd(board), featuresOf(`${board}.dev`), component)
      if (!r.ok) { refused.push(`component ${board}/${component}: ${r.message}`); continue }
      resolutions++
      for (const p of r.set) reached.add(p)
    }
    // A named storage layout installs its own board package in place of the default one.
    for (const f of readdirSync(join(BOARDS_OUT, board)).filter(f => /^layout-.+\.tsv$/.test(f))) {
      const layout = f.slice('layout-'.length, -'.tsv'.length)
      const r = await run(PACKAGES_DIR, board, bd(board), featuresOf(`${board}.dev`), undefined, undefined, layout)
      if (!r.ok) { refused.push(`storage layout ${board}/${layout}: ${r.message}`); continue }
      resolutions++
      for (const p of r.set) reached.add(p)
    }
  }
  console.log(`COUNTS: ${lockDeclared.length} packages declared by the lock, ${reached.size} proven reachable, over ${resolutions} legal resolutions`)
  expect(refused, 'every one of these is a legal build').toEqual([])
  expect(lockDeclared.length).toBeGreaterThan(0)
  expect(resolutions).toBeGreaterThan(0)
  expect(lockDeclared.filter(p => !reached.has(p) && UNREACHABLE_OK[p] === undefined).map(p => `${p} is declared and NO legal resolution names it. The composer will never install it; name it in a manifest, or list it in UNREACHABLE_OK with the reason`)).toEqual([])
  // A stale exemption is an exemption that hides the next regression.
  expect(Object.keys(UNREACHABLE_OK).filter(p => reached.has(p)).map(p => `${p} is exempt but a legal resolution names it; remove the exemption`)).toEqual([])
})

test('the fetched bundles this test reads exist', () => {
  for (const { name } of boards()) expect(existsSync(bd(name)), `${bd(name)} is missing; make board-fetch-all`).toBe(true)
})
