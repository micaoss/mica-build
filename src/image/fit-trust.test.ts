import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fitTrustMismatch, keyNode, signatureNodes } from './fit-trust.ts'

// tests/fixtures/fit-trust: two throwaway certificates and the control FDTs U-Boot's fdt_add_pubkey wrote for them
// (one.dtb: a; two.dtb: a and b), so the derivation here is held to the tool's own bytes.
const fixture = (f: string) => readFileSync(join(import.meta.dir, '../../tests/fixtures/fit-trust', f))
const a = fixture('a.crt').toString(), b = fixture('b.crt').toString()

test('every property of the key node is the one fdt_add_pubkey wrote from the certificate', () => {
  const nodes = signatureNodes(fixture('one.dtb'))
  const want = keyNode(a)
  expect([...nodes.keys()]).toEqual([want.name])
  const have = nodes.get(want.name)!
  expect([...have.keys()].sort()).toEqual([...want.properties.keys()].sort())
  for (const [property, value] of want.properties) expect(have.get(property)!.toString('hex'), property).toBe(value.toString('hex'))
})

test('a control FDT is held to exactly the workspace\'s boot certificates', () => {
  expect(fitTrustMismatch(fixture('one.dtb'), a)).toBeUndefined()
  expect(fitTrustMismatch(fixture('two.dtb'), a + b)).toBeUndefined()
  // Another key, a missing one and an extra one are each refused by name.
  expect(fitTrustMismatch(fixture('one.dtb'), b)).toContain(`embeds ${keyNode(a).name}, and the workspace's boot certificates are ${keyNode(b).name}`)
  expect(fitTrustMismatch(fixture('one.dtb'), a + b)).toContain('and the workspace\'s boot certificates are')
  expect(fitTrustMismatch(fixture('two.dtb'), a)).toContain('and the workspace\'s boot certificates are')
  expect(fitTrustMismatch(fixture('one.dtb'), '')).toBe('the workspace names no boot certificate')
})

test('a key node with the right name and one changed property is refused', () => {
  const dtb = Buffer.from(fixture('one.dtb'))
  const modulus = keyNode(a).properties.get('rsa,modulus')!
  const at = dtb.indexOf(modulus)
  expect(at).toBeGreaterThan(0)
  dtb[at + 100]! ^= 1
  expect(fitTrustMismatch(dtb, a)).toBe(`its control FDT's /signature/${keyNode(a).name} rsa,modulus is not the one the certificate derives`)
})

test('a file that is not a device tree is refused', () => {
  expect(() => signatureNodes(Buffer.from('not a device tree, forty bytes long....'))).toThrow()
})
