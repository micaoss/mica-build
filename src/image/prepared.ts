// A prepared component: the unsigned bytes of one component, as `components <kind> --prepare` leaves them for
// `--sign` (docs/design/bundle.md). prepared.json names its kind, its parameters and every file with its digest;
// signing re-derives each digest from the bytes and refuses any difference before it opens a key.
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { canonicalJson } from './components.ts'

export const PREPARED = 'prepared.json'
const SCHEMA = 'mica/prepared/v1'

export type PreparedKind = 'root' | 'core-set' | 'firmware' | 'kernel'
interface PreparedFile { path: string, sha256: string, bytes: number }

function files(directory: string): PreparedFile[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory() && !entry.isFile()) throw new Error(`${directory}: a prepared component holds directories and regular files only: ${entry.name}`)
      return entry.isFile()
    })
    .map(entry => relative(directory, join(entry.parentPath, entry.name)))
    .filter(path => path !== PREPARED)
    .sort()
    .map(path => ({ path, sha256: createHash('sha256').update(readFileSync(join(directory, path))).digest('hex'), bytes: statSync(join(directory, path)).size }))
}

/** Writes `work` as a prepared component of `kind` into `output`: its files and prepared.json naming them. */
export function finishPrepared(work: string, output: string, kind: PreparedKind, parameters: Record<string, unknown>) {
  writeFileSync(join(work, PREPARED), canonicalJson({ schema: SCHEMA, kind, parameters, files: files(work) }))
  renameSync(work, output)
}

/** The parameters of a prepared component of `kind`, after every file is checked against prepared.json. */
export function readPrepared<T>(directory: string, kind: PreparedKind): T {
  const record = JSON.parse(readFileSync(join(directory, PREPARED), 'utf8')) as { schema?: unknown, kind?: unknown, parameters?: T, files?: PreparedFile[] }
  if (record.schema !== SCHEMA) throw new Error(`${directory}: not a prepared component (${PREPARED} schema ${String(record.schema)})`)
  if (record.kind !== kind) throw new Error(`${directory}: a prepared ${String(record.kind)}, not a prepared ${kind}`)
  const want = canonicalJson(record.files ?? []), have = canonicalJson(files(directory))
  if (want !== have) throw new Error(`${directory}: its files differ from ${PREPARED}; a prepared component is signed as it was prepared`)
  return record.parameters as T
}

/** A fresh `${output}.building` with the prepared files of `directory` (not prepared.json). */
export function signingWork(directory: string, output: string): string {
  const work = `${output}.building`
  mkdirSync(work)
  cpSync(directory, work, { recursive: true, filter: source => source !== join(directory, PREPARED) })
  return work
}

/** Prepares into `${output}.prepared`, signs from it into `output`, and removes it: the single call. */
export async function prepareThenSign(output: string, prepare: (prepared: string) => unknown, sign: (prepared: string) => unknown) {
  const prepared = `${output}.prepared`
  try {
    await prepare(prepared)
    await sign(prepared)
  }
  finally { rmSync(prepared, { recursive: true, force: true }) }
}
