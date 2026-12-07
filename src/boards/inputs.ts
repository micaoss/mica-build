// The inputs hash of a board component: sha256 over a sorted manifest of everything that determines its bytes.
// A release reuses a published component whose mica.inputs annotation equals it, instead of building it again.
//
//   bun src/cli.ts board-inputs <board> <component>            the hash
//   bun src/cli.ts board-inputs --manifest <board> <component> the manifest it is taken over
//   bun src/cli.ts board-inputs --record <board> <make target>  after `make <board>-kernel` (or -firmware, the uboot
//                                                               component): the hash into _out/<board>/<component>.inputs
//
// THE RECORD IS WHAT A LOCAL BUILD WAS BUILT FROM. board-pool stages a local build under _out/<board>/ only when
// its record equals the hash of the tree being assembled (src/boards/board-pool.ts), so a kernel built from an
// older row or certificate is refused instead of being packed under the new tree's version.
//
// Manifest lines are `<kind> <name> <value>`: `file <path> <sha256>` for a tracked file (paths under
// boards/<board>/ are recorded without the board's directory, and the board's Makefile without its BOARD
// line, so two boards with identical inputs hash alike), `pin` rows of locks/ without their board-named key,
// `cert` the sha256 of a trust certificate, `builder` the architecture that builds it. The set is
// deliberately wide: a file that might matter is in it, since a missed input would reuse a stale component
// and an extra one only rebuilds.
//
//   kernel    boards/<board>/kernel/, bsp.env, Makefile, board.env's BOARD_CMDLINE_ARGS and MICA_ARCH, the
//             board's interfaces.json (its verify hook checks it against the device tree source),
//             common/kernel/, common/scripts/, common/trust/, the kernel git row, the mica-build-env bsp image
//             row (the toolchain), the verity certificate, the driver certificate where KERNEL_FEATURES names
//             module-signing, the builder
//   uboot     boards/<board>/loader/, bsp.env, Makefile, common/uboot/, common/scripts/, common/trust/, the uboot
//             and rkbin git rows, the board's source rows, the bsp and debian image rows, the boot certificate,
//             board.env's BOOT_TRUST where it declares it (whether the control DTB requires that certificate's
//             key), its UBOOT_UBI_MTD, FIT_UBI_ADDRESS and FIT_UBI_LIMIT where it declares them (where a ubi
//             board's loader reads the FIT), the builder
//   firmware  boards/<board>/firmware/ and board.env's BOARD_FIRMWARE_FILES
//   board     board.env, evidence.json, flash.tsv, images.tsv, manifests/, outputs.tsv, packer/, the verity
//             certificate
//
// VERITY_TRUST_CERT, FIT_TRUST_CERT and MODULE_TRUST_CERT name the certificates (default meta/verity/,
// meta/boot/ and meta/modules/signer.cert.pem). The builder is the runner a release builds on: the board's architecture for
// its kernel (native), amd64 for U-Boot (whose FIT host tools the assembly runs on x86-64).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { resolve as resolveImage } from '../locks/inputs.ts'
import { inputs as lockInputs, type Records } from '../locks/inputs.ts'
import { REPO_ROOT } from '../pool/producers.ts'
import { board } from './boards.ts'
import { list as componentList } from './component.ts'

export class InputsError extends Error {}

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** `file <path> <sha256>` for the tracked files under the paths, board paths without boards/<board>/. */
function files(boardDir: string, paths: string[]): string[] {
  const r = Bun.spawnSync(['git', '-C', REPO_ROOT, 'ls-files', '-z', '--', ...paths], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new InputsError(`inputs: error: git ls-files failed: ${r.stderr.toString().trim()}`)
  return r.stdout.toString().split('\0').filter(f => f !== '').map((f) => {
    if (f === `${boardDir}/Makefile`) {
      // Without its BOARD line, as grep -v left it: every kept line with its newline.
      const text = readFileSync(join(REPO_ROOT, f), 'utf8')
      return `file Makefile ${sha256(text.split('\n').filter(l => !l.startsWith('BOARD := ')).join('\n') + (text.endsWith('\n') ? '' : '\n'))}`
    }
    if (f.startsWith(`${boardDir}/`)) return `file ${f.slice(boardDir.length + 1)} ${sha256(readFileSync(join(REPO_ROOT, f)))}`
    return `file ${f} ${sha256(readFileSync(join(REPO_ROOT, f)))}`
  })
}

export type Certs = { verity?: string, fit?: string, module?: string }

/** The manifest lines, sorted; <certs> the certificates (VERITY_TRUST_CERT and FIT_TRUST_CERT, else meta/). */
export function manifest(name: string, component: string, records: Records = lockInputs(), certs: Certs = {}): string[] {
  const arch = board(name).arch
  if (!componentList(name).includes(component)) throw new InputsError(`inputs: error: ${name} has no ${component} component`)
  const b = `boards/${name}`
  const boardEnv = readFileSync(join(REPO_ROOT, b, 'board.env'), 'utf8')
  const envValue = (key: string) => `env ${key} ${boardEnv.split('\n').filter(l => l.startsWith(`${key}=`)).map(l => l.slice(key.length + 1)).join('\n')}`
  // The board's rows from its nearest upstream lock (mica-build-tools:docs/spec/release-lock.md 4.1.2): its own
  // locks/upstream.lock when it has one, with no fallback to the root's.
  const own = join(REPO_ROOT, b, 'locks/upstream.lock')
  const upstream = readFileSync(existsSync(own) ? own : join(REPO_ROOT, 'locks/upstream.lock'), 'utf8').split('\n').map(l => l.split('\t'))
  const gitRow = (what: string) => upstream.filter(r => r[0] === 'git' && r[1] === `${name}-${what}`).map(r => `pin git-${what} ${r[2]} ${r[3]} ${r[4]}`)
  const sourceRows = () => upstream.filter(r => r[0] === 'source' && r[1]!.startsWith(`${name}-`)).map(r => `pin source-${r[1]!.slice(name.length + 1)} ${r[2]} ${r[3]} ${r[4]} ${r[5]}`)
  const imageRow = (image: string) => `pin image-${image} ${resolveImage(`upstream:${image}`, records)}`
  // The toolchain is an image: its digest is the pin (mica-build-env bsp).
  const bspRow = () => `pin image-bsp ${resolveImage('mica-build-env:bsp', records)}`
  const cert = (kind: string, file: string) => {
    if (!existsSync(file)) throw new InputsError(`inputs: error: ${file} does not exist; the ${kind} certificate is an input of the ${component} component`)
    return `cert ${kind} ${sha256(readFileSync(file))}`
  }
  const at = (p: string) => (isAbsolute(p) ? p : join(REPO_ROOT, p))
  const verity = at(certs.verity || process.env.VERITY_TRUST_CERT || 'meta/verity/signer.cert.pem'), fit = at(certs.fit || process.env.FIT_TRUST_CERT || 'meta/boot/signer.cert.pem')
  const module = at(certs.module || process.env.MODULE_TRUST_CERT || 'meta/modules/signer.cert.pem')
  const signsModules = envValue('KERNEL_FEATURES').split(/[\s"]+/).includes('module-signing')
  const lines = [`component ${component}`]
  if (component === 'kernel') {
    lines.push(...files(b, [`${b}/kernel`, `${b}/bsp.env`, `${b}/Makefile`, `${b}/package/overlay/usr/share/mica/board/interfaces.json`, 'common/kernel', 'common/scripts', 'common/trust']))
    lines.push(envValue('BOARD_CMDLINE_ARGS'), envValue('KERNEL_FEATURES'), envValue('MICA_ARCH'), ...gitRow('kernel'), bspRow(), cert('verity', verity), ...(signsModules ? [cert('module', module)] : []), `builder ${arch}`)
  }
  else if (component === 'uboot') {
    lines.push(...files(b, [`${b}/loader`, `${b}/bsp.env`, `${b}/Makefile`, 'common/uboot', 'common/scripts', 'common/trust']))
    // U-Boot is cross-compiled on x86-64 for every board: it ships FIT host tools the assembly runs on x86-64.
    lines.push(...gitRow('uboot'), ...gitRow('rkbin'), ...sourceRows(), bspRow(), imageRow('debian:trixie-slim'), cert('boot', fit), 'builder amd64')
    for (const key of ['BOOT_TRUST', 'UBOOT_UBI_MTD', 'FIT_UBI_ADDRESS', 'FIT_UBI_LIMIT']) if (new RegExp(`^${key}=`, 'm').test(boardEnv)) lines.push(envValue(key))
  }
  else if (component === 'firmware') {
    lines.push(...files(b, [`${b}/firmware`]), envValue('BOARD_FIRMWARE_FILES'))
  }
  else if (component === 'board') {
    lines.push(...files(b, [`${b}/board.env`, `${b}/evidence.json`, `${b}/flash.tsv`, `${b}/images.tsv`, `${b}/manifests`, `${b}/outputs.tsv`, `${b}/packer`]), cert('verity', verity))
  }
  return lines.sort()
}

export function hash(name: string, component: string, records: Records = lockInputs(), certs: Certs = {}): string {
  return sha256(manifest(name, component, records, certs).map(l => l + '\n').join(''))
}

/** The component a board's make target builds into _out/<board>/, if it builds one: kernel, or uboot for firmware. */
export function builtComponent(name: string, target: string): string | undefined {
  const component = target === 'kernel' ? 'kernel' : target === 'firmware' ? 'uboot' : undefined
  return component !== undefined && componentList(name).includes(component) ? component : undefined
}

/** The record of the local build of a component: _out/<board>/<component>.inputs. */
export function recordPath(name: string, component: string, out = join(REPO_ROOT, '_out')): string {
  return join(out, name, `${component}.inputs`)
}

/** Write the record of what `make <board>-<target>` just built; nothing for a target that builds no component. */
export function record(name: string, target: string, out = join(REPO_ROOT, '_out'), certs: Certs = {}): string | undefined {
  const component = builtComponent(name, target)
  if (component === undefined) return undefined
  const path = recordPath(name, component, out)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${hash(name, component, undefined, certs)}\n`)
  return path
}

export async function main(argv: string[]): Promise<number> {
  try {
    let mode = 'hash'
    if (argv[0] === '--manifest' || argv[0] === '--record') { mode = argv[0].slice(2); argv = argv.slice(1) }
    if (argv.length !== 2) throw new InputsError('inputs: error: usage: board-inputs [--manifest | --record] <board> <component | make target>')
    if (mode === 'record') { const path = record(argv[0]!, argv[1]!); if (path !== undefined) console.log(`board-inputs: ${path}`) }
    else if (mode === 'manifest') { await Bun.write(Bun.stdout, manifest(argv[0]!, argv[1]!).map(l => l + '\n').join('')) }
    else { console.log(hash(argv[0]!, argv[1]!)) }
    return 0
  }
  catch (e) {
    if (e instanceof InputsError) { console.error(e.message); return 1 }
    if (e instanceof Error && ['BoardsError', 'ComponentError', 'ProducersError', 'ToolError', 'Refused'].includes(e.constructor.name)) { console.error(e.message); return 1 }
    throw e
  }
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)))
