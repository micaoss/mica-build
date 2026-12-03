// The mount-source lint: every bind source this tree hands docker is a host-visible path.
//
// The host daemon resolves a bind source; a path that exists only inside the container the caller runs in (an
// image-internal engine copy, the container's /tmp) reaches the sibling as an empty directory, not as an error.
// The engine is therefore released as a source tag and runs from a host-visible checkout
// (docs/plan/20261203-1500-board-repos-r3.md, step 1), and this lint keeps every mount honest about it:
//
//   TypeScript  the argument after '-v', '--volume' or '--mount' is a string or template literal whose bind source
//               is exactly `${hostPath(...)}` (src/shared/host-path.ts, which on bin/bun.sh's container route
//               refuses a path outside the roots it mounted, MICA_HOST_VISIBLE) or an allowed literal. A source that
//               is not a literal cannot be read and is a finding too.
//   shell       in a docker run/create command (backslash continuations joined) and in a bash array of mount
//               arguments, the source after -v/--volume, or source=/src= of --mount, is an expansion ($VAR,
//               "${VAR}", "$(host_path ...)", ${{ ... }}) of a path the script was handed or derived from its
//               checkout, or an allowed literal. A literal path such as /opt/mica-build/stages is a finding.
//
// Allowed literals: the docker socket. Test files are fixtures and are not read.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dir, '../..')
const ALLOWED = ['/var/run/docker.sock']

export type Finding = { file: string, line: number, text: string, why: string }

/** The bind source of a `-v` value: the text before the first ':' outside `${...}` / `$(...)`. */
function volumeSource(value: string): string {
  let depth = 0
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!
    if ((c === '$' && (value[i + 1] === '{' || value[i + 1] === '('))) { depth++; i++; continue }
    if (depth > 0 && (c === '}' || c === ')')) { depth--; continue }
    if (depth > 0 && (c === '{' || c === '(')) { depth++; continue }
    if (depth === 0 && c === ':') return value.slice(0, i)
  }
  return value
}

function mountSource(value: string): string {
  const m = /(?:^|,)(?:source|src)=([^,]*)/.exec(value)
  return m === null ? '' : m[1]!
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length
}

const TS_ARG = /['"](-v|--volume|--mount)['"]\s*,\s*(`(?:\\.|[^`\\])*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[^\s,\])]+)/g

/** The TypeScript findings in one file's text; `file` is repository-relative. */
export function tsFindings(file: string, text: string): Finding[] {
  const out: Finding[] = []
  const code = text.replace(/^\s*\/\/.*$/gm, m => ' '.repeat(m.length))
  for (const m of code.matchAll(TS_ARG)) {
    const flag = m[1]!, arg = m[2]!
    const at = { file, line: lineOf(code, m.index), text: m[0].slice(0, 160) }
    if (!/^[`'"]/.test(arg)) { out.push({ ...at, why: `the ${flag} argument is not a literal, so its source cannot be read` }); continue }
    const body = arg.slice(1, -1)
    const source = flag === '--mount' ? mountSource(body) : volumeSource(body)
    if (ALLOWED.includes(source)) continue
    if (/^\$\{hostPath\(.*\)\}$/.test(source) && arg.startsWith('`')) continue
    out.push({ ...at, why: `bind source ${JSON.stringify(source)} is neither \${hostPath(...)} nor an allowed literal` })
  }
  return out
}

const SH_DOCKER = /(^|[\s;&|(`])("?\$\{?DOCKER\}?"?|"?\$\{?MICA_BUILD_DOCKER\}?"?|docker)\s+(container\s+)?(run|create)\b/
const SH_ARRAY = /\b[A-Za-z_][A-Za-z0-9_]*\+?=\(/
const SH_FLAG = /(?:^|[\s(])(-v|--volume|--mount)(?:\s+|=)("(?:\\.|[^"\\])*"|'[^']*'|[^\s)]+)/g

/** The shell findings in one file's text (a script, a Makefile or a workflow). */
export function shellFindings(file: string, text: string): Finding[] {
  const out: Finding[] = []
  const physical = text.split('\n')
  for (let i = 0; i < physical.length; i++) {
    const start = i
    let logical = physical[i]!
    while (logical.endsWith('\\') && i + 1 < physical.length) logical = `${logical.slice(0, -1)} ${physical[++i]!}`
    const code = logical.replace(/(^|\s)#.*$/, '')
    if (!SH_DOCKER.test(code) && !SH_ARRAY.test(code)) continue
    for (const m of code.matchAll(SH_FLAG)) {
      const flag = m[1]!
      const value = m[2]!.replace(/^(["'])(.*)\1$/, '$2')
      const source = flag === '--mount' ? mountSource(value) : volumeSource(value)
      if (source === '' && flag === '--mount') continue
      if (ALLOWED.includes(source) || source.startsWith('$')) continue
      // An array of words that are not docker arguments (a getopt table, a list of tools) has no ':' target.
      if (!SH_DOCKER.test(code) && flag !== '--mount' && !value.includes(':')) continue
      out.push({ file, line: start + 1, text: code.trim().slice(0, 160), why: `bind source ${JSON.stringify(source)} is a literal path, not a host-visible path the script was handed` })
    }
  }
  return out
}

/** The files the lint reads: tracked, not tests. */
export function lintedFiles(root = REPO_ROOT): string[] {
  const r = Bun.spawnSync(['git', '-C', root, 'ls-files'], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`git ls-files failed in ${root}`)
  return r.stdout.toString().split('\n').filter(f => f !== '' && !f.endsWith('.test.ts')
    && (/\.(ts|sh|bash)$/.test(f) || /(^|\/)Makefile$/.test(f) || /^\.github\/workflows\/.*\.ya?ml$/.test(f) || /^bin\/[^./]+$/.test(f)))
}

export function findings(file: string, text: string): Finding[] {
  return file.endsWith('.ts') ? tsFindings(file, text) : shellFindings(file, text)
}

test('every bind source in the tree is a host-visible path', () => {
  const files = lintedFiles()
  expect(files.length).toBeGreaterThan(200)
  const found = files.flatMap(f => findings(f, readFileSync(join(REPO_ROOT, f), 'utf8')))
  expect(found.map(f => `${f.file}:${f.line}: ${f.why}: ${f.text}`)).toEqual([])
})

test('the lint reads the mounts it is meant to (a scan that sees none proves nothing)', () => {
  const files = lintedFiles()
  let ts = 0, sh = 0
  for (const f of files) {
    const text = readFileSync(join(REPO_ROOT, f), 'utf8')
    if (f.endsWith('.ts')) ts += [...text.matchAll(TS_ARG)].length
    else sh += text.split('\n').filter(l => SH_DOCKER.test(l) && /\s(-v|--volume|--mount)\s/.test(l)).length
  }
  expect(ts).toBeGreaterThan(30)
  expect(sh).toBeGreaterThan(30)
})

test('the lint goes red on each shape it refuses, and passes what is host-visible', () => {
  // TypeScript: an image-internal engine path, a raw variable, a resolve() without hostPath, a non-literal argument.
  expect(tsFindings('src/p.ts', 'spawn([\'docker\', \'run\', \'-v\', \'/opt/mica-build/stages/x.sh:/x.sh:ro\', img])')).toHaveLength(1)
  expect(tsFindings('src/p.ts', 'spawn([\'docker\', \'run\', \'-v\', `${dir}:${dir}:ro`, img])')).toHaveLength(1)
  expect(tsFindings('src/p.ts', 'spawn([\'docker\', \'run\', \'-v\', `${resolve(input)}:/input:ro`, img])')).toHaveLength(1)
  expect(tsFindings('src/p.ts', 'mounts.push(\'-v\', spec)')).toHaveLength(1)
  expect(tsFindings('src/p.ts', '[\'--mount\', `type=bind,source=/opt/x,target=/y`]')).toHaveLength(1)
  // ...and green on the shapes the tree uses.
  expect(tsFindings('src/p.ts', '[\'-v\', `${hostPath(join(REPO_ROOT, \'stages/pool/index.sh\'))}:/index.sh:ro`]')).toHaveLength(0)
  expect(tsFindings('src/p.ts', 'mountArgs.push(\'-v\', `${hostPath(path)}:${path}${readOnly ? \':ro\' : \'\'}`)')).toHaveLength(0)
  expect(tsFindings('src/p.ts', '[\'--mount\', `type=bind,source=${hostPath(output)},target=/keys,readonly`]')).toHaveLength(0)
  expect(tsFindings('src/p.ts', '[\'-v\', \'/var/run/docker.sock:/var/run/docker.sock\']')).toHaveLength(0)
  expect(tsFindings('src/p.ts', '// \'-v\', \'/opt/x:/y\' in a comment')).toHaveLength(0)
  // Shell: a literal engine path in a docker run, continued over lines, and in a mount array.
  expect(shellFindings('s.sh', 'docker run --rm \\\n  -v /opt/mica-build/stages:/s:ro img')).toHaveLength(1)
  expect(shellFindings('s.sh', '"$DOCKER" run --rm -v "/opt/engine/common:/c" img')).toHaveLength(1)
  expect(shellFindings('s.sh', 'MOUNTS+=(-v "/opt/engine/stages:/s:ro")')).toHaveLength(1)
  expect(shellFindings('s.sh', 'docker run --mount type=bind,source=/opt/x,target=/y img')).toHaveLength(1)
  expect(shellFindings('s.sh', 'docker run --rm -v "$PWD/tests/suites/lifecycle-uefi:/harness:ro" -v "$evidence:/w" img')).toHaveLength(0)
  expect(shellFindings('s.sh', 'MOUNTS=(-v "$(host_path "${REPO_ROOT}"):${REPO_ROOT}" -v "${DOCKER_SOCK}:/var/run/docker.sock")')).toHaveLength(0)
  expect(shellFindings('s.sh', 'docker run -v /var/run/docker.sock:/var/run/docker.sock img')).toHaveLength(0)
  expect(shellFindings('s.sh', 'grep -v "^#" list | awk -v x=1 "{print}"')).toHaveLength(0)
  expect(shellFindings('s.sh', '# docker run -v /opt/x:/y img (a comment)')).toHaveLength(0)
})

test('hostPath refuses, on the container route, a bind source outside the roots bin/bun.sh mounted', async () => {
  const { hostPath, HostPathError } = await import('../../src/shared/host-path.ts')
  const env = { MICA_BUN_ROUTE: 'container', MICA_HOST_VISIBLE: '/srv/tree:/srv/other-checkout' }
  expect(hostPath('/srv/tree/_out/x', env)).toBe('/srv/tree/_out/x')
  expect(hostPath('/srv/other-checkout', env)).toBe('/srv/other-checkout')
  expect(hostPath('/var/run/docker.sock', env)).toBe('/var/run/docker.sock')
  expect(() => hostPath('/opt/mica-build/stages/pool/index.sh', env)).toThrow(HostPathError)
  expect(() => hostPath('/tmp/scratch', env)).toThrow(HostPathError)
  expect(() => hostPath('/srv/tree-sibling/x', env)).toThrow(HostPathError)
  expect(() => hostPath('/srv/tree/x', { MICA_BUN_ROUTE: 'container' })).toThrow(HostPathError)
  // The host route sees what the daemon sees: no refusal, only station's /work and /root translation.
  expect(hostPath('/tmp/scratch', {})).toBe('/tmp/scratch')
  expect(hostPath('/work/ai/x', {})).toBe('/srv/station/work/ai/x')
})

/** The toolchain Dockerfile's findings: it may copy only the docker client and buildx from the cli stage and the two
 * dependency manifests from the deps context (bin/toolchain-image.sh), never engine source. */
export function toolchainFindings(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (/^ADD\b/i.test(line)) out.push(`ADD is not allowed: ${line}`)
    if (!/^COPY\b/i.test(line)) continue
    const from = /--from=(\S+)/.exec(line)?.[1]
    const args = line.replace(/^COPY\s+/i, '').split(/\s+/).filter(a => !a.startsWith('--'))
    const sources = args.slice(0, -1)
    if (from === 'cli' && sources.every(s => s.startsWith('/usr/local/'))) continue
    if (from === 'deps' && sources.length > 0 && sources.every(s => s === 'package.json' || s === 'bun.lock')) continue
    out.push(`COPY of something other than the docker client or the dependency manifests: ${line}`)
  }
  return out
}

test('the toolchain image carries no engine source (the engine runs from a host-visible checkout)', () => {
  expect(toolchainFindings(readFileSync(join(REPO_ROOT, 'bin/Dockerfile'), 'utf8'))).toEqual([])
  expect(readFileSync(join(REPO_ROOT, 'bin/Dockerfile'), 'utf8')).toContain('COPY --from=deps package.json bun.lock')
  expect(toolchainFindings('COPY --from=deps package.json bun.lock /opt/mica-toolchain/')).toHaveLength(0)
  expect(toolchainFindings('COPY src /opt/mica-build/src')).toHaveLength(1)
  expect(toolchainFindings('COPY --from=deps stages /opt/mica-build/stages')).toHaveLength(1)
  expect(toolchainFindings('ADD https://example.org/engine.tar.gz /opt/')).toHaveLength(1)
})
