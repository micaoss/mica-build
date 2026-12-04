import { afterAll, expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boardTree } from './board-tree.ts'

const dir = mkdtempSync(join(tmpdir(), 'board-tree.'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const env = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' }
function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-C', cwd, '-c', 'commit.gpgsign=false', ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } })
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  return r.stdout.toString().trim()
}
function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
  chmodSync(path, mode)
}

// The board's files, as boards/qa/ of the engine and as the root of a board repository hold them.
function board(at: string, flash = 'flash 1\n'): void {
  write(join(at, 'board.env'), 'LAYOUT_BOARD=qa\nMICA_ARCH=armhf\n')
  write(join(at, 'flash.tsv'), flash)
  write(join(at, 'tests/boot/run.sh'), '#!/bin/sh\n', 0o755)
  symlinkSync('../board.env', join(at, 'tests/env'))
}

const engine = join(dir, 'engine')
write(join(engine, 'boards/boards.tsv'), '# mica-boards boards v1\nqa\tarmhf\tuboot-fit\n')
write(join(engine, 'Makefile'), 'all:\n')
board(join(engine, 'boards/qa'))
git(dir, 'init', '-q', 'engine')
git(engine, 'add', '-A')
git(engine, 'commit', '-q', '-m', 'engine')
const head = git(engine, 'rev-parse', 'HEAD')

function boardRepo(name: string, flash?: string, sub = ''): string {
  const repo = join(dir, name)
  board(join(repo, sub), flash)
  write(join(repo, sub, 'build/out.bin'), 'ignored\n')
  git(dir, 'init', '-q', name)
  writeFileSync(join(repo, '.git/info/exclude'), 'build/\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'board')
  return join(repo, sub)
}

test('the same board from another directory gives the engine\'s HEAD: same paths, modes and links, nothing else', () => {
  const t = boardTree(boardRepo('same'), engine, join(engine, '_out/t1'))
  expect(t.board).toBe('qa')
  expect(t.changed).toBe(false)
  expect(t.commit).toBe(head)
  expect(git(t.tree, 'status', '--porcelain')).toBe('')
  expect(lstatSync(join(t.tree, 'boards/qa/tests/boot/run.sh')).mode & 0o777).toBe(0o755)
  expect(readlinkSync(join(t.tree, 'boards/qa/tests/env'))).toBe('../board.env')
  expect(existsSync(join(t.tree, 'boards/qa/build'))).toBe(false)
})

test('a changed board is committed over HEAD, the same commit every time; its directory may be inside a repository', () => {
  const src = boardRepo('changed', 'flash 2\n', 'board')
  const a = boardTree(src, engine, join(engine, '_out/t2'))
  const b = boardTree(src, engine, join(engine, '_out/t3'))
  expect(a.changed).toBe(true)
  expect(a.commit).not.toBe(head)
  expect(a.commit).toBe(b.commit)
  expect(git(a.tree, 'rev-parse', 'HEAD^')).toBe(head)
  expect(readFileSync(join(a.tree, 'boards/qa/flash.tsv'), 'utf8')).toBe('flash 2\n')
  expect(git(a.tree, 'diff', '--name-only', 'HEAD^', 'HEAD')).toBe('boards/qa/flash.tsv')
  // A second run replaces its own worktree.
  expect(boardTree(src, engine, join(engine, '_out/t2')).commit).toBe(a.commit)
})

test('refused: a dirty board, a board not in boards.tsv, a directory outside git, an --out that is no worktree', () => {
  const dirty = boardRepo('dirty')
  write(join(dirty, 'flash.tsv'), 'edited\n')
  expect(() => boardTree(dirty, engine, join(engine, '_out/t4'))).toThrow('has changes its checkout does not track or has not committed')
  const untracked = boardRepo('untracked')
  write(join(untracked, 'new.txt'), 'x\n')
  expect(() => boardTree(untracked, engine, join(engine, '_out/t4'))).toThrow('has changes')
  const other = boardRepo('other')
  write(join(other, 'board.env'), 'LAYOUT_BOARD=zz\n')
  expect(() => boardTree(other, engine)).toThrow('names zz, which boards/boards.tsv does not list')
  const plain = join(dir, 'plain')
  board(plain)
  expect(() => boardTree(plain, engine)).toThrow('is not in a git checkout')
  mkdirSync(join(engine, '_out/busy'), { recursive: true })
  expect(() => boardTree(boardRepo('busy'), engine, join(engine, '_out/busy'))).toThrow('is no worktree of')
})
