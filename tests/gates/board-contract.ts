// The board bundle contract (mica:docs/boards/contract.md): every board directory
// declares what the assembly reads out of its bundle, and nothing the bundle no longer carries (make
// board-contract-test).
//
//   - board.env declares BOARD_FEATURES (a subset of the vocabulary below) as a plain KEY=value line, and no
//     IMAGE_KINDS, BOARD_RADIOS, BOARD_HAS_STATUS_LED or BOARD_HAS_DISPLAY;
//   - board.env declares KERNEL_FEATURES, held to common/kernel/features.tsv: known features beside core, each once,
//     every required feature named too, and exactly the storage feature of its model (BOARD_STORAGE, gpt unless ubi);
//   - layout.tsv declares the board's disk and holds to the layout rules, its loader region to its firmware facts;
//     a ubi board declares flash.tsv instead, held to the flash layout rules, and its facts are read with it;
//   - images.tsv (`# mica-boards images v1`, rows image|update <kind> <packer> <runtime image> <suffix>) has one
//     builtin row of its canonical image (`image disk builtin`, `image flash builtin` on a ubi board) and one
//     `update full` row; only the canonical image kind is builtin; update kinds are
//     full, root and kernel, all builtin; a builtin row names `-` as its runtime image, any other a
//     mica-build-env:<name> image row of locks/mica-build-env.lock; kinds and suffixes unique within each type;
//   - the board carries its whole build (boards/README.md): Makefile, kernel/Dockerfile and a git row
//     <board>-kernel in locks/upstream.lock; a FIT board also bsp.env, a git row <board>-uboot,
//     kernel/configure.sh, kernel/build.sh and loader/Dockerfile; its Makefile includes nothing outside the board;
//   - manifests/board.pkgs exists and names at least one package; every manifest is one package per line and names
//     only packages a producer of this repository emits; manifests/radio-<r>.pkgs names a radio in BOARD_FEATURES,
//     manifests/component-<c>.pkgs a word; any other manifest name is refused;
//   - the authenticated boot facts agree: the firmware format is one the backend boots, a FIT board names its
//     device tree, watchdog, three load addresses and loader (and its size, but on raw flash, where the loader
//     region's is), and the command line carries the signed-boot floor
//     and no cgroup v1 hierarchy;
//   - a board carries no producer (common/board runs over every board) but its extras', the board package's
//     control template and BOARD_PACKAGE_ENABLEMENT; containers.env is gone;
//   - outputs.tsv's board rows are exactly the files the board component carries (flash.tsv on a ubi board);
//   - the three boot-logo artefacts move with BOARD_BOOT_LOGO, all or none (logoArtefacts, which
//     tests/gates/logo-equivalence.test.ts drives over synthetic boards: one definition, not two);
//   - a release target carries an evidence.json the release manifest can read;
//   - boards/boards.tsv lists every board directory, and its outputs.tsv are the tree's.
//
// Discovered, not listed: a board is a directory with a board.env.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { check as evidenceCheck } from '../../src/boards/evidence-schema.ts'
import { boardKernelFeatures, KernelFeatureError, kernelFeatures } from '../../src/boards/kernel-features.ts'
import { boardFactsFrom } from '../../src/image/board-facts.ts'
import { layoutNames, loadLayout } from '../../src/image/file-layout.ts'
import { storageOf } from '../../src/image/flash-layout.ts'
import { checkLoaderPlacement } from '../../src/image/regions.ts'
import { gitField } from '@mica/build-tools'
import { discover } from '../../src/pool/producers.ts'
import { rows as lockRows } from '../../src/locks/inputs.ts'

const REPO_ROOT = resolve(import.meta.dir, '../..')
const FEATURE_VOCABULARY = ['wifi', 'bluetooth', 'display', 'status-led', 'can', 'usb-gadget', 'audio', 'containers']

/** KEY=value or KEY="value" and nothing else: the value without its quotes; undefined when absent or not plain. */
export function plainValue(file: string, key: string): string | undefined {
  const line = readFileSync(file, 'utf8').split('\n').find(l => l.startsWith(`${key}=`))
  if (line === undefined || /\$\(|`|\$\{/.test(line)) return undefined
  return line.slice(key.length + 1).replace(/^"/, '').replace(/"$/, '')
}

const grepTree = (dir: string, re: RegExp): boolean => {
  if (!existsSync(dir)) return false
  for (const name of readdirSync(dir)) {
    const p = join(dir, name), s = lstatSync(p)
    if (s.isDirectory()) { if (grepTree(p, re)) return true }
    else if (s.isFile() && readFileSync(p, 'utf8').split('\n').some(l => re.test(l))) { return true }
  }
  return false
}

/**
 * THE BOOT LOGO'S THREE ARTEFACTS MOVE TOGETHER. BOARD_BOOT_LOGO is the one switch, and a board either has all three
 * or none: the kernel symbol (a fragment line, or `scripts/config --enable LOGO` over a vendor config that says it is
 * not set), the command line's two words (the position AND the cursor), and the mklogo render (the board's kernel
 * prepare hook or its kernel Dockerfile). The VT the logo lands on is kept idle by mica-systemd's console policy
 * (the getty@tty1 mask and the logind drop-in), which every systemd root carries, logo or none.
 */
export function logoArtefacts(dir: string): { flag: boolean, have: number } {
  const env = readFileSync(join(dir, 'board.env'), 'utf8')
  const cmdline = /^BOARD_CMDLINE_ARGS=(.*)$/m.exec(env)?.[1] ?? ''
  let have = 0
  if (grepTree(join(dir, 'kernel'), /^CONFIG_LOGO=y$|--enable LOGO( |$)/)) have++
  if (/fbcon=logo-pos:.*vt\.global_cursor_default=0|vt\.global_cursor_default=0.*fbcon=logo-pos:/.test(cmdline)) have++
  const read = (p: string) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), 'utf8') : '')
  if (read('kernel/hooks/prepare.sh').includes('mklogo') || read('kernel/Dockerfile').includes('mklogo')) have++
  return { flag: /^BOARD_BOOT_LOGO=1$/m.test(env), have }
}

export const logoAgrees = ({ flag, have }: { flag: boolean, have: number }) => (flag && have === 3) || (!flag && have === 0)

/** mica-systemd's console policy, which a board package must not ship too: dpkg refuses one path in two packages. */
export const CONSOLE_POLICY = ['etc/systemd/system/getty@tty1.service', 'etc/systemd/logind.conf.d/50-mica-console.conf']

/** The files of mica-systemd's console policy a board's package overlay carries. */
export function consolePolicyShipped(dir: string): string[] {
  return CONSOLE_POLICY.filter((p) => {
    try { lstatSync(join(dir, 'package/overlay', p)); return true }
    catch { return false }
  })
}

/** Every refusal of the contract for one board directory, in the order the shell reported them. */
export function contract(board: string, root = REPO_ROOT): string[] {
  const fails: string[] = []
  const fail = (m: string) => fails.push(m)
  const dir = join(root, 'boards', board), env = join(dir, 'board.env'), rel = `boards/${board}`
  const pv = (k: string) => plainValue(env, k)
  const envText = readFileSync(env, 'utf8')

  const features = pv('BOARD_FEATURES')
  if (features === undefined) fail(`${rel}/board.env declares no BOARD_FEATURES (or not as a plain KEY=value line)`)
  else for (const f of features.split(/\s+/).filter(Boolean)) if (!FEATURE_VOCABULARY.includes(f)) fail(`${board}: BOARD_FEATURES names '${f}', not in: ${FEATURE_VOCABULARY.join(' ')}`)
  let storage: 'gpt' | 'ubi' = 'gpt'
  try { storage = storageOf(new Map([['BOARD_STORAGE', pv('BOARD_STORAGE') ?? 'gpt']]), `${rel}/board.env`) }
  catch (e) { fail(String(e)) }
  try { boardKernelFeatures(kernelFeatures(), pv('KERNEL_FEATURES'), storage, `${rel}/board.env`) }
  catch (e) {
    if (!(e instanceof KernelFeatureError)) throw e
    fail(e.message)
  }
  if (/^IMAGE_KINDS=/m.test(envText)) fail(`${board}: board.env declares IMAGE_KINDS; the image kinds are ${rel}/images.tsv`)

  // layout.tsv: the board's disk, held to the layout rules and its loader region to its firmware facts.
  if (storage === 'ubi') {
    if (existsSync(join(dir, 'layout.tsv'))) fail(`${rel}/layout.tsv on a ubi board; its flash is flash.tsv (src/image/flash-layout.ts)`)
    try { boardFactsFrom(env) }
    catch (e) { fail(`FAIL: ${rel}/board.env: ${String(e)}`) }
  }
  else if (!existsSync(join(dir, 'layout.tsv'))) { fail(`${rel}/layout.tsv is missing; every board declares its disk there (src/image/file-layout.ts)`) }
  else {
    try { for (const name of layoutNames(dir)) checkLoaderPlacement(loadLayout(dir, name), boardFactsFrom(env, name)) }
    catch (e) { fail(`FAIL: ${rel}/board.env: ${String(e)}`) }
  }

  // images.tsv: what the board is flashed and updated with.
  const images = `${rel}/images.tsv`
  if (!existsSync(join(root, images))) { fail(`${images} is missing; every board declares at least its disk image and its full update`) }
  else if (readFileSync(join(root, images), 'utf8').split('\n')[0] !== '# mica-boards images v1') { fail(`${images}: line 1 is not '# mica-boards images v1'`) }
  else {
    const rows = readFileSync(join(root, images), 'utf8').split('\n').filter(l => l !== '' && !l.startsWith('#')).map(l => l.split('\t'))
    const bad = rows.filter(r => (r[0] !== 'image' && r[0] !== 'update') || r.length !== 5 || !/^[a-z0-9][a-z0-9-]*$/.test(r[1]!) || r[2] === '' || r[3] === '' || !/^[a-z0-9][a-z0-9.-]*$/.test(r[4]!))
    if (bad.length > 0) fail(`${images}: rows that are not image|update TAB <kind> TAB <packer> TAB <runtime image> TAB <suffix>: ${bad.map(r => r.join('\t')).join('\n')}`)
    const canonical = storage === 'ubi' ? 'flash' : 'disk'
    if (rows.filter(r => r[0] === 'image' && r[1] === canonical && r[2] === 'builtin').length !== 1) fail(`${images}: no single image ${canonical} row with the packer builtin; ${canonical} is the canonical image every other kind derives from`)
    if (rows.some(r => r[0] === 'image' && r[1] !== canonical && r[2] === 'builtin')) fail(`${images}: an image kind other than ${canonical} names the packer builtin; only the ${canonical} image is the assembly's own`)
    if (rows.filter(r => r[0] === 'update' && r[1] === 'full').length !== 1) fail(`${images}: no single update full row; every board can be updated whole`)
    if (rows.some(r => r[0] === 'update' && !/^(full|root|kernel)$/.test(r[1]!))) fail(`${images}: an update kind other than full, root or kernel (firmware waits until a device can install it)`)
    if (rows.some(r => r[0] === 'update' && r[2] !== 'builtin')) fail(`${images}: an update row whose packer is not builtin; the assembly signs and packs update packages itself`)
    for (const type of ['image', 'update']) {
      const of = rows.filter(r => r[0] === type)
      if (new Set(of.map(r => r[1])).size !== of.length) fail(`${images}: an ${type} kind is declared twice`)
      if (new Set(of.map(r => r[4])).size !== of.length) fail(`${images}: an ${type} suffix is declared twice`)
    }
    const lock = readFileSync(join(root, 'locks/mica-build-env.lock'), 'utf8').split('\n').map(l => l.split('\t'))
    for (const [type, kind, packer, runtime] of rows) {
      if (packer === 'builtin') {
        if (runtime !== '-') fail(`${images}: the builtin ${type} ${kind} names the runtime image '${runtime}'; a builtin row runs in the assembly and names -`)
        continue
      }
      if (runtime?.startsWith('mica-build-env:')) {
        if (!lock.some(r => r[0] === 'image' && r[1] === 'mica-build-env' && r[2] === runtime.slice('mica-build-env:'.length))) fail(`${images}: ${type} ${kind} runs in ${runtime}, which locks/mica-build-env.lock names no image row for`)
      }
      else { fail(`${images}: ${type} ${kind} runs in '${runtime}', not a mica-build-env:<name> image of locks/mica-build-env.lock`) }
    }
  }

  // The board's own build: nothing of it lives outside the board but common/.
  for (const f of ['Makefile', 'kernel/Dockerfile']) if (!existsSync(join(dir, f))) fail(`${rel}/${f} is missing; a board carries its own kernel build`)
  const trees = [`${board}-kernel`]
  if (pv('BOOT_BACKEND') === 'uboot-fit') {
    for (const f of ['bsp.env', 'kernel/configure.sh', 'kernel/build.sh', 'loader/Dockerfile']) if (!existsSync(join(dir, f))) fail(`${rel}/${f} is missing; a FIT board carries its own kernel and U-Boot build`)
    trees.push(`${board}-uboot`)
  }
  // The nearest upstream lock pins them (mica-build-tools:docs/spec/release-lock.md 4.1.2): the board's own
  // locks/upstream.lock when it has one, and then nothing of the root's; its rows carry the board's name, a shared row
  // copied under it, so the board leaves with everything it reads.
  const own = join(dir, 'locks', 'upstream.lock')
  const lock = existsSync(own) ? own : join(root, 'locks', 'upstream.lock')
  const lockRel = existsSync(own) ? `${rel}/locks/upstream.lock` : 'locks/upstream.lock'
  for (const tree of trees) {
    try { gitField(lock, tree, 'commit') }
    catch { fail(`${lockRel} pins no git tree ${tree}; a board's kernel and U-Boot sources are pinned in its nearest upstream lock`) }
  }
  if (existsSync(own)) {
    for (const line of readFileSync(own, 'utf8').split('\n')) {
      const name = line.startsWith('#') ? '' : (line.split('\t')[1] ?? '')
      if (name !== '' && !name.startsWith(`${board}-`)) fail(`${lockRel} pins ${name}; a board's own lock names its rows after the board (a shared row is copied as ${board}-<name>)`)
    }
  }
  if (existsSync(join(dir, 'Makefile')) && /^[ \t]*-?include[ \t]+\.\.\//m.test(readFileSync(join(dir, 'Makefile'), 'utf8'))) fail(`${rel}/Makefile includes a file outside the board`)

  // The manifests: one package per line, each one a producer of this repository emits.
  if (!existsSync(join(dir, 'manifests/board.pkgs'))) fail(`${rel}/manifests/board.pkgs is missing; the bundle would carry no board package manifest`)
  const declared = new Set(discover(root).flatMap(p => p.packages))
  // A component manifest may also name a package the locks import (uefi-x64's gce: mica-gce-agent of mica-pkgs and
  // mica-sudo of the Base), as the rootfs resolver accepts it; the board and radio manifests stay this repository's own.
  const imported = new Set(lockRows('package', undefined, existsSync(join(root, 'locks')) ? join(root, 'locks') : undefined).map(r => r[1]!))
  const radios = (features ?? '').split(/\s+/).filter(Boolean)
  for (const f of existsSync(join(dir, 'manifests')) ? readdirSync(join(dir, 'manifests')).filter(n => n.endsWith('.pkgs')).sort() : []) {
    const m = `${rel}/manifests/${f}`, base = f.slice(0, -'.pkgs'.length)
    if (base.startsWith('radio-')) { if (!radios.includes(base.slice('radio-'.length))) fail(`${m} names a radio the board's BOARD_FEATURES does not (${features || 'none'})`) }
    else if (base !== 'board' && !/^component-.+/.test(base)) { fail(`${m} belongs to no manifest family (board, radio-<r>, component-<c>)`) }
    let n = 0
    for (const [i, raw] of readFileSync(join(root, m), 'utf8').split('\n').entries()) {
      const words = raw.replace(/#.*$/, '').split(/\s+/).filter(Boolean)
      if (words.length === 0) continue
      if (words.length !== 1) { fail(`${m}:${i + 1} names ${words.length} packages on one line`); continue }
      if (!declared.has(words[0]!) && !(base.startsWith('component-') && imported.has(words[0]!))) fail(`${m}:${i + 1} names '${words[0]}', which no producer of this repository emits${base.startsWith('component-') ? ' and no lock imports' : ''}`)
      n++
    }
    if (n === 0) fail(`${m} names no package`)
  }

  // The authenticated boot facts the kernel component and firmware package read.
  const backend = pv('BOOT_BACKEND') ?? '', format = pv('FIRMWARE_FORMAT') ?? ''
  if (!['systemd-boot:efi', 'uboot-fit:rockchip-loader', 'uboot-fit:amlogic-boot0', 'uboot-fit:mtd-loader'].includes(`${backend}:${format}`))
    fail(`${board}: BOOT_BACKEND=${backend || 'unset'} with FIRMWARE_FORMAT=${format || 'unset'}; systemd-boot boots efi, uboot-fit a rockchip-loader, an amlogic-boot0 or an mtd-loader`)
  if (backend === 'uboot-fit') {
    // An mtd-loader's size is its flash.tsv loader region's.
    for (const key of ['FIT_DTB', 'FIT_WATCHDOG', 'FIT_LOAD_ADDRESSES', 'UBOOT_BIN_NAME', ...(format === 'mtd-loader' ? [] : ['UBOOT_MAX_BYTES'])]) if (!pv(key)) fail(`${board}: a FIT board declares ${key}`)
    const addrs = pv('FIT_LOAD_ADDRESSES') ?? ''
    if (addrs.split(/\s+/).filter(a => /^0x[0-9a-fA-F]+$/.test(a)).length !== 3) fail(`${board}: FIT_LOAD_ADDRESSES is three hexadecimal addresses (kernel, initramfs, device tree), not '${addrs}'`)
    const perFormat: Record<string, string[]> = { 'amlogic-boot0': ['UBOOT_MIN_BYTES', 'UBOOT_PAYLOAD_OFFSET_BYTES'], 'rockchip-loader': ['LOADER_MAGIC_HEX'] }
    for (const key of perFormat[format] ?? []) if (!pv(key)) fail(`${board}: a${format.startsWith('a') ? 'n' : ''} ${format} board declares ${key}`)
  }
  const cmdline = pv('BOARD_CMDLINE_ARGS') ?? ''
  for (const arg of ['dm_verity.require_signatures=1', 'rdinit=/init']) if (!` ${cmdline} `.includes(` ${arg} `)) fail(`${board}: BOARD_CMDLINE_ARGS is the authenticated command line and lacks ${arg}`)
  for (const key of ['BOARD_RADIOS', 'BOARD_HAS_STATUS_LED', 'BOARD_HAS_DISPLAY'])
    if (new RegExp(`^${key}=`, 'm').test(envText)) fail(`${board}: board.env still declares ${key}; BOARD_FEATURES is the capability set and its readers read it`)

  // The board is data: no producer of its own, and the one control template it carries is the board package's.
  const stray: string[] = []
  const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (p === join(dir, 'extras')) continue; if (lstatSync(p).isDirectory()) walk(p); else if (f === 'producer.env') stray.push(relative(root, p)) } }
  walk(dir)
  if (stray.length > 0) fail(`${rel} carries a producer.env outside extras/ (${stray.join(' ')}); a board is data, the producers are under producers/`)
  if (!existsSync(join(dir, `package/control/mica-board-${board}.control`))) fail(`${rel}/package/control/mica-board-${board}.control is missing; the board package's control template`)
  if (!/^BOARD_PACKAGE_ENABLEMENT=[0-9]+$/m.test(envText)) fail(`${board}: board.env declares no BOARD_PACKAGE_ENABLEMENT (how many units the board package enables; the gate holds it)`)
  if (existsSync(join(dir, 'containers.env'))) fail(`${rel}/containers.env exists; the features are the product's (product.env FEATURES)`)

  // The board component is data this directory carries, and outputs.tsv is the list the assembly holds it to;
  // layout.tsv's region files and partition seeds travel in it.
  const listed = readFileSync(join(dir, 'outputs.tsv'), 'utf8').split('\n').map(l => l.split('\t'))
    .filter(r => r[0] === 'file' && r[1] === 'board' && !r[2]!.startsWith('trust/')).map(r => r[2]!).sort()
  const layouts = readdirSync(dir).filter(f => /^layout(?:-.+)?\.tsv$/.test(f))
  const regions = layouts.map(f => readFileSync(join(dir, f), 'utf8')).join('\n').split('\n').map(l => l.split('\t')).filter(r => r[0] === 'region' && r[5]?.startsWith('file:')).map(r => r[5]!.slice('file:'.length))
  const present = new Set<string>()
  const collect = (p: string) => {
    if (!existsSync(join(dir, p))) return
    if (statSync(join(dir, p)).isDirectory()) for (const f of readdirSync(join(dir, p))) collect(join(p, f))
    else present.add(p)
  }
  for (const p of ['board.env', 'evidence.json', 'flash.tsv', 'images.tsv', ...layouts, 'outputs.tsv', 'manifests', 'packer', 'partitions', ...regions]) collect(p)
  const have = [...present].sort()
  if (listed.join('\n') !== have.join('\n')) {
    const only = [...listed.filter(f => !present.has(f)).map(f => `only in outputs.tsv: ${f}`), ...have.filter(f => !listed.includes(f)).map(f => `not listed by outputs.tsv: ${f}`)]
    fail(`${board}: outputs.tsv's board rows and the files ${rel} carries differ: ${only.join(' ')}`)
  }

  const logo = logoArtefacts(dir)
  if (!logoAgrees(logo)) fail(`${board}: BOARD_BOOT_LOGO=${logo.flag ? 1 : 0} with ${logo.have} of the three logo artefacts present (CONFIG_LOGO, fbcon=logo-pos: with vt.global_cursor_default=0, the mklogo render). They move together or not at all`)
  for (const p of consolePolicyShipped(dir)) fail(`${board}: package/overlay/${p} is mica-systemd's console policy, which every systemd root carries; dpkg refuses one path in two packages`)

  // THE UNIFIED CGROUP HIERARCHY, which no kernel symbol can express: under v1 podman validates on its v1 branch,
  // where a memory limit is discarded with a warning and the container runs unbounded.
  const line = ` ${(/^BOARD_CMDLINE_ARGS=(.*)$/m.exec(envText)?.[1] ?? '').replace(/"/g, '')} `
  if (line.includes(' systemd.unified_cgroup_hierarchy=0 ') || line.includes(' cgroup_no_v1'))
    fail(`${board}: BOARD_CMDLINE_ARGS selects a cgroup v1 hierarchy; podman would validate on its v1 branch, where a memory limit is discarded with a warning and the container runs unbounded`)

  // A release target owes an evidence document the release manifest reads.
  if (/^BOARD_RELEASE_TARGET=1$/m.test(envText)) {
    if (!existsSync(join(dir, 'evidence.json'))) { fail(`${rel}/evidence.json is missing and BOARD_RELEASE_TARGET=1; the assembly's release manifest requires it and takes the product's bootAssurance from it`) }
    else {
      try { evidenceCheck(join(dir, 'evidence.json'), board) }
      catch (e) { fail(e instanceof Error ? e.message : String(e)) }
    }
  }
  return fails
}
