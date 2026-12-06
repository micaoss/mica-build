// stageAndBatch (src/release/res.ts) against a fake res whose first batch consumes its uploads and then stalls, as
// res did on 2026-12-03 for the cx3576.full release: a replay of the consumed upload ids answers 404.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { call, stageAndBatch, stagePulled } from './res.ts'

type Mode = 'stall-first' | 'refuse'
let mode: Mode = 'stall-first'
let pulls = 0, batches: string[][] = []
const consumed = new Set<string>()
let server: ReturnType<typeof Bun.serve>
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (path === '/admin/api/res/namespaces/mica/uploads/pull') return answer(200, { success: true, data: { id: `upload-${++pulls}` } })
      if (path === '/admin/api/res/namespaces/mica/batch') {
        const ids = ((await request.json()) as { objects: { source: { uploadId: string } }[] }).objects.map(o => o.source.uploadId)
        batches.push(ids)
        if (mode === 'refuse') return answer(422, { success: false, error: { code: 'invalid_path', message: 'refused' } })
        if (ids.some(id => consumed.has(id))) return answer(404, { success: false, error: { code: 'upload_not_found', message: 'no such upload' } })
        for (const id of ids) consumed.add(id)
        if (batches.length === 1) await Bun.sleep(2000)
        return answer(200, { success: true, data: { objects: ids.map(() => ({ outcome: 'created' })) } })
      }
      return answer(404, { success: false, error: { code: 'not_found', message: path } })
    },
  })
  process.env['MICA_RES_BASE'] = `http://127.0.0.1:${server.port}`
  process.env['MICA_RES_TOKEN'] = 'test-only'
  process.env['MICA_RES_CALL_TIMEOUT_MS'] = '300'
  process.env['MICA_RES_RETRY_SLEEP_MS'] = '0'
})
afterAll(() => { server.stop(true) })
beforeEach(() => { mode = 'stall-first'; pulls = 0; batches = []; consumed.clear() })

const files = ['a.img.gz', 'a.micaupd'].map(name => ({ name, sha256: 'a'.repeat(64), path: `p/s/${name}`, contentType: 'application/octet-stream', origin: `https://example.invalid/${name}` }))

test('a stalled batch is staged again with new upload ids and published', async () => {
  const result = await stageAndBatch('mica', () => stagePulled(files))
  expect(result.objects.map(o => o.outcome)).toEqual(['created', 'created'])
  expect(pulls).toBe(4)
  expect(batches).toEqual([['upload-1', 'upload-2'], ['upload-3', 'upload-4']])
})

test('replaying the consumed upload ids, as the client did before, answers 404', async () => {
  const objects = await stagePulled(files)
  await expect(call('POST', '/res/namespaces/mica/batch', { objects }, 3)).rejects.toThrow('HTTP 404 upload_not_found')
  expect(new Set(batches.map(b => b.join(','))).size).toBe(1)
})

test('a refusal is final: nothing is staged again', async () => {
  mode = 'refuse'
  await expect(stageAndBatch('mica', () => stagePulled(files))).rejects.toThrow('HTTP 422 invalid_path')
  expect(pulls).toBe(2)
  expect(batches.length).toBe(1)
})
