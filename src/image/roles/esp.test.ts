// The esp's tree goes into FAT in name order, whatever order the host's readdir gives.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Toolbox } from '../toolbox.ts'
import { copySorted } from './esp.ts'

let tree: string
beforeEach(() => {
  tree = mkdtempSync(join(tmpdir(), 'esp-tree-'))
  for (const d of ['mica/kernels', 'BOOT']) mkdirSync(join(tree, d), { recursive: true })
  writeFileSync(join(tree, 'BOOT/BOOTX64.EFI'), '')
  for (const k of ['b.efi', 'a.efi']) writeFileSync(join(tree, 'mica/kernels', k), '')
})
afterEach(() => rmSync(tree, { recursive: true, force: true }))

test('directories are made before their entries, and every directory is copied in name order', async () => {
  const calls: string[] = []
  const tb = { must: async (argv: readonly string[], options?: { env?: Record<string, string> }) => {
    calls.push(`${argv.join(' ')}${options?.env?.['SOURCE_DATE_EPOCH'] ? ' @epoch' : ''}`)
    return {}
  } } as unknown as Toolbox
  await copySorted(tb, 'esp.img', tree, '/EFI')
  expect(calls).toEqual([
    'mmd -i esp.img ::/EFI/BOOT @epoch',
    `mcopy -m -i esp.img ${join(tree, 'BOOT/BOOTX64.EFI')} ::/EFI/BOOT/`,
    'mmd -i esp.img ::/EFI/mica @epoch',
    'mmd -i esp.img ::/EFI/mica/kernels @epoch',
    `mcopy -m -i esp.img ${join(tree, 'mica/kernels/a.efi')} ::/EFI/mica/kernels/`,
    `mcopy -m -i esp.img ${join(tree, 'mica/kernels/b.efi')} ::/EFI/mica/kernels/`,
  ])
})
