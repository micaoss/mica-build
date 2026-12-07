import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { generateKeyPairSync } from 'node:crypto'
import { Signer } from '../shared/update-envelope.ts'
import { loadLayout } from '../image/file-layout.ts'
import { componentId } from '../image/components.ts'
import { authenticateFactoryRecords, checkComposition, checkFactoryGpt } from './file-image.ts'
import type { GptTable } from './image.ts'

const layout = loadLayout(`${import.meta.dir}/../../boards/uefi-x64`)
const partitions = layout.partitions.map(p => ({ number: p.number, firstSector: p.startSector,
  lastSector: p.startSector + p.sizeSectors - 1, sizeSectors: p.sizeSectors,
  typeGuid: p.type, uniqueGuid: p.guid, name: p.name, attributeFlags: '0000000000000000' }))
const table: GptTable = { image: 'fixture', sectorSize: 512, diskGuid: layout.diskGuid,
  totalSectors: layout.sizeSectors, partitions, partition: n => partitions[n - 1] }

test('factory GPT requires exactly the current geometry and identities', () => {
  expect(() => checkFactoryGpt(layout, table, layout.sizeSectors * 512)).not.toThrow()
  for (const mutation of [
    { diskGuid: 'wrong' }, { sectorSize: 4096 }, { totalSectors: table.totalSectors + 1 },
    { partitions: [...partitions, partitions[0]!] },
    ...['firstSector', 'lastSector', 'sizeSectors', 'typeGuid', 'uniqueGuid', 'name', 'attributeFlags'].map(key => ({
      partitions: partitions.map((p, i) => i ? p : { ...p, [key]: key.endsWith('Sector') || key === 'sizeSectors' ? 123 : 'wrong' }),
    })),
  ]) expect(() => checkFactoryGpt(layout, { ...table, ...mutation } as GptTable, layout.sizeSectors * 512)).toThrow()
  expect(() => checkFactoryGpt(layout, table, 4096)).toThrow()
})

test('factory deployments reject empty, duplicate, unsigned and wrong-board records', () => {
  const fixture = JSON.parse(readFileSync(`${import.meta.dir}/../../tests/fixtures/component-contracts/envelope.json`, 'utf8'))
  const envelope = JSON.stringify({ schema: fixture.envelope.schema, keyId: fixture.envelope.keyId, payload: fixture.envelope.payload, signature: fixture.envelope.signature })
  expect(() => authenticateFactoryRecords([], [], 'uefi-x64')).toThrow()
  expect(() => authenticateFactoryRecords([envelope, envelope], [fixture.publicKey], 'uefi-x64')).toThrow()
  expect(() => authenticateFactoryRecords(['{}', '{}'], [], 'uefi-x64')).toThrow()
  const signer = new Signer(generateKeyPairSync('ed25519').privateKey, true)
  // The contract fixture is mica-core's copy and names its own board; this tree's board is the renamed one.
  const deployment = JSON.parse(Buffer.from(fixture.envelope.payload, 'base64').toString())
  deployment.board = deployment.kernel.board = 'uefi-x64'
  deployment.kernel.id = componentId(deployment.kernel)
  const pair = [1, 2].map(generation => JSON.stringify(signer.sign({ ...deployment, generation })))
  expect(authenticateFactoryRecords(pair, [signer.publicKey], 'uefi-x64').map(r => r.deployment.generation)).toEqual([2, 1])
  expect(() => authenticateFactoryRecords(pair, [fixture.publicKey], 'uefi-x64')).toThrow()
  expect(() => authenticateFactoryRecords(pair, [signer.publicKey], 'fit-rockchip')).toThrow()
})

test('a core component composes under /usr and /etc, into directories only, and shadows nothing', () => {
  const work = mkdtempSync(`${tmpdir()}/mica-compose-`)
  try {
    const root = `${work}/root`, tree = `${work}/core`
    for (const d of [`${root}/usr/bin`, `${root}/etc/init.d`, `${tree}/usr/bin`, `${tree}/etc/init.d`]) mkdirSync(d, { recursive: true })
    writeFileSync(`${tree}/usr/bin/micad`, '')
    symlinkSync('micad', `${tree}/usr/bin/mica-apid`)
    expect(() => checkComposition(root, tree, 'c')).not.toThrow()
    writeFileSync(`${root}/usr/bin/micad`, '')
    expect(() => checkComposition(root, tree, 'c')).toThrow('shadows /usr/bin/micad')
    rmSync(`${root}/usr/bin/micad`)
    rmSync(`${root}/etc/init.d`, { recursive: true })
    symlinkSync('/usr/lib/init.d', `${root}/etc/init.d`)
    expect(() => checkComposition(root, tree, 'c')).toThrow('shadows /etc/init.d')
    rmSync(`${root}/etc/init.d`)
    mkdirSync(`${tree}/var/lib`, { recursive: true })
    expect(() => checkComposition(root, tree, 'c')).toThrow('outside /usr and /etc')
  }
  finally { rmSync(work, { recursive: true, force: true }) }
})
