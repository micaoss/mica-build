// A board read from any directory: the tree this engine builds it in.
//
//   bun src/cli.ts board-tree --board-dir <dir> [--out <tree>]      make board-tree BOARD_DIR=<dir>
//
//   reads   <dir>/board.env (LAYOUT_BOARD names the board, which boards/boards.tsv must list) and the files <dir>'s
//           git checkout tracks under <dir>, clean; this checkout's HEAD
//   writes  <tree> (default _out/board-tree/<board>): a git worktree of this checkout's HEAD whose boards/<board>/
//           is exactly those files, committed when they differ from HEAD's; node_modules and meta link to this
//           checkout's. Prints <tree>; every build of that board then runs there (make -C <tree> ...).
//
// WHY A TREE AND NOT A PATH. Everything that identifies a board's bytes names its files by their path in the tree:
// a package's mica.inputs (mica-build-tools hashes `boards/<board>/...` paths of tracked files, src/pool/producers.ts),
// the board components' inputs hash (src/boards/inputs.ts), receipt.txt, the build contexts. A board elsewhere is
// therefore built where those paths hold: in a tree whose boards/<board>/ is that board. Nothing reads the board's
// own location, so the same board gives the same bytes from boards/ and from any directory.
//
// Only tracked files: what the board's repository commits is the board, not what lies beside it. A dirty board
// checkout is refused, as a dirty tree is never a release candidate (src/product/build.ts). The board commit is
// made with a fixed identity and the board's own commit time, so the same board gives the same tree commit.
// Uncommitted changes of this checkout are not in the tree: it is HEAD's.
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { REPO_ROOT } from '../pool/producers.ts'
import { boards } from './boards.ts'

export class BoardTreeError extends Error {}

function die(message: string): never {
  throw new BoardTreeError(`board-tree: error: ${message}`)
}

function git(args: string[], env: Record<string, string> = {}): { ok: boolean, out: string, err: string } {
  const r = Bun.spawnSync(['git', ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } })
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString().trim() }
}

function must(args: string[], env: Record<string, string> = {}): string {
  const r = git(args, env)
  if (!r.ok) die(`git ${args.join(' ')} failed: ${r.err}`)
  return r.out
}

export type BoardTree = { tree: string, board: string, source: string, sourceCommit: string, commit: string, changed: boolean }

/** The board of <dir>: its board.env's LAYOUT_BOARD, which boards/boards.tsv of <root> lists. */
export function boardOf(dir: string, root = REPO_ROOT): string {
  const env = join(dir, 'board.env')
  if (!existsSync(env)) die(`${dir} holds no board.env; a board directory is what boards/<board>/ holds`)
  const name = /^LAYOUT_BOARD=(.*)$/m.exec(readFileSync(env, 'utf8'))?.[1]?.replace(/^"(.*)"$/, '$1') ?? ''
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) die(`${env} names no board (LAYOUT_BOARD=${name})`)
  const listed = boards(join(root, 'boards/boards.tsv')).map(b => b.name)
  if (!listed.includes(name)) die(`${env} names ${name}, which boards/boards.tsv does not list (${listed.join(' ')})`)
  return name
}

export function boardTree(dir: string, root = REPO_ROOT, out?: string): BoardTree {
  const source = resolve(dir)
  const board = boardOf(source, root)
  if (!git(['-C', source, 'rev-parse', '--show-toplevel']).ok) die(`${source} is not in a git checkout; a board is the files its repository tracks`)
  const files = must(['-C', source, 'ls-files', '-z', '--', '.']).split('\0').filter(f => f !== '')
  if (files.length === 0) die(`${source} tracks no file`)
  const dirty = must(['-C', source, 'status', '--porcelain', '--', '.'])
  if (dirty !== '') die(`${source} has changes its checkout does not track or has not committed:\n${dirty.trimEnd()}`)
  const sourceCommit = must(['-C', source, 'rev-parse', 'HEAD']).trim()
  const when = must(['-C', source, 'log', '-1', '--format=%cI', 'HEAD']).trim()

  const tree = resolve(out ?? join(root, '_out', 'board-tree', board))
  if (existsSync(tree)) {
    const worktrees = must(['-C', root, 'worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9))
    if (!worktrees.includes(tree)) die(`${tree} exists and is no worktree of ${root}; remove it or name another --out`)
    must(['-C', root, 'worktree', 'remove', '--force', tree])
  }
  mkdirSync(dirname(tree), { recursive: true })
  must(['-C', root, 'worktree', 'add', '--detach', '--force', tree, 'HEAD'])

  // The board, exactly its tracked files with their modes and links.
  const target = join(tree, 'boards', board)
  rmSync(target, { recursive: true, force: true })
  for (const f of files) {
    const from = join(source, f), to = join(target, f)
    mkdirSync(dirname(to), { recursive: true })
    const st = lstatSync(from)
    if (st.isSymbolicLink()) { symlinkSync(readlinkSync(from), to) }
    else { copyFileSync(from, to); chmodSync(to, st.mode & 0o777) }
  }
  must(['-C', tree, 'add', '-A', '--', `boards/${board}`])
  const changed = !git(['-C', tree, 'diff', '--cached', '--quiet']).ok
  if (changed) {
    const id = { GIT_AUTHOR_NAME: 'mica-build board-tree', GIT_AUTHOR_EMAIL: 'board-tree@mica-build.invalid', GIT_AUTHOR_DATE: when,
      GIT_COMMITTER_NAME: 'mica-build board-tree', GIT_COMMITTER_EMAIL: 'board-tree@mica-build.invalid', GIT_COMMITTER_DATE: when }
    must(['-C', tree, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '-m', `boards/${board} at ${sourceCommit}`], id)
  }
  // What a checkout has beside its tracked files and a build reads: the dependencies and the signing inputs.
  for (const link of ['node_modules', 'meta']) if (existsSync(join(root, link)) && !existsSync(join(tree, link))) symlinkSync(join(root, link), join(tree, link))
  return { tree, board, source, sourceCommit, commit: must(['-C', tree, 'rev-parse', 'HEAD']).trim(), changed }
}

export function main(argv: string[]): number {
  const usage = 'usage: bun src/cli.ts board-tree --board-dir <dir> [--out <tree>]'
  let dir = '', out: string | undefined
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--board-dir' && argv[i + 1]) { dir = argv[i + 1]! }
    else if (argv[i] === '--out' && argv[i + 1]) { out = argv[i + 1]! }
    else { console.error(usage); return 1 }
  }
  if (dir === '') { console.error(usage); return 1 }
  try {
    const t = boardTree(dir, REPO_ROOT, out)
    console.error(`board-tree: boards/${t.board} is ${t.source} at ${t.sourceCommit}; the tree is ${t.changed ? `this checkout's HEAD and that board, ${t.commit}` : `this checkout's HEAD ${t.commit}, whose boards/${t.board} is the same`}`)
    console.log(t.tree)
    return 0
  }
  catch (e) {
    if (e instanceof BoardTreeError) { console.error(e.message); return 1 }
    throw e
  }
}

if (import.meta.main) process.exit(main(Bun.argv.slice(2)))
