// The FIT trust a board's U-Boot embeds (2e, E5): the control FDT's /signature/key-* nodes, which
// common/uboot/embed-fit-trust.sh writes with fdt_add_pubkey, one per public boot key, named key-<the sha256 of the
// key's DER SubjectPublicKeyInfo> and required for configurations. Assembly holds a bundle's fetched u-boot.dtb to
// the signing workspace's boot certificates before any key is opened: exactly their nodes, and each node's every
// property the one fdt_add_pubkey derives from the certificate alone (mkimage -K writes the same node, byte for byte;
// both are deterministic).
import { createHash, X509Certificate } from 'node:crypto'

/** The properties of every node under /signature of a flattened device tree, by node name. */
export function signatureNodes(dtb: Buffer): Map<string, Map<string, Buffer>> {
  const slice = (start: number, bytes: number) => {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(bytes) || start < 0 || bytes < 0 || start + bytes > dtb.length) throw new Error('Truncated device tree')
    return dtb.subarray(start, start + bytes)
  }
  const h = slice(0, 40)
  if (h.readUInt32BE(0) !== 0xd00dfeed || h.readUInt32BE(4) > dtb.length) throw new Error('Not a flattened device tree')
  const structure = slice(h.readUInt32BE(8), h.readUInt32BE(36)), strings = slice(h.readUInt32BE(12), h.readUInt32BE(32))
  const nodes: string[] = [], out = new Map<string, Map<string, Buffer>>()
  let offset = 0
  while (offset < structure.length) {
    const token = structure.readUInt32BE(offset); offset += 4
    if (token === 1) {
      const end = structure.indexOf(0, offset)
      if (end < offset) throw new Error('Invalid device tree node')
      nodes.push(structure.subarray(offset, end).toString()); offset = (end + 4) & ~3
      if (nodes.length === 3 && nodes[1] === 'signature') out.set(nodes[2]!, new Map())
    }
    else if (token === 2) { if (!nodes.length) throw new Error('Invalid device tree nesting'); nodes.pop() }
    else if (token === 3) {
      const size = structure.readUInt32BE(offset), name = structure.readUInt32BE(offset + 4); offset += 8
      const end = strings.indexOf(0, name)
      if (end < name || offset + size > structure.length) throw new Error('Invalid device tree property')
      if (nodes.length === 3 && nodes[1] === 'signature') out.get(nodes[2]!)!.set(strings.subarray(name, end).toString(), Buffer.from(structure.subarray(offset, offset + size)))
      offset = (offset + size + 3) & ~3
    }
    else if (token === 9) { break }
    else if (token !== 4) { throw new Error('Invalid device tree token') }
  }
  return out
}

/** The PEM certificates of a bundle, in order. */
export function certificates(pem: string): string[] {
  return pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []
}

const big = (n: bigint, bytes: number) => Buffer.from(n.toString(16).padStart(bytes * 2, '0'), 'hex')
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
const cstring = (s: string) => Buffer.from(`${s}\0`)

/** The key node fdt_add_pubkey -a sha256,rsa2048 -r conf writes for a certificate: its name and its properties. */
export function keyNode(certificate: string): { name: string, properties: Map<string, Buffer> } {
  const key = new X509Certificate(certificate).publicKey
  if (key.asymmetricKeyType !== 'rsa') throw new Error('A boot key is RSA')
  const id = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex')
  const jwk = key.export({ format: 'jwk' })
  const n = BigInt(`0x${Buffer.from(jwk.n!, 'base64url').toString('hex')}`), e = BigInt(`0x${Buffer.from(jwk.e!, 'base64url').toString('hex')}`)
  const bits = n.toString(2).length
  if (bits !== 2048) throw new Error(`A boot key is RSA-2048, not ${bits} bits`)
  // -1 / n mod 2^32, and 2^(2 * bits) mod n: the Montgomery constants U-Boot's verifier reads.
  let inverse = 1n
  for (let i = 0; i < 5; i++) inverse = (inverse * (2n - n * inverse)) & 0xffffffffn
  const n0inverse = Number((0x100000000n - inverse) & 0xffffffffn)
  return {
    name: `key-${id}`,
    properties: new Map([
      ['algo', cstring('sha256,rsa2048')],
      ['key-name-hint', cstring(id)],
      ['required', cstring('conf')],
      ['rsa,exponent', big(e, 8)],
      ['rsa,modulus', big(n, bits / 8)],
      ['rsa,n0-inverse', u32(n0inverse)],
      ['rsa,num-bits', u32(bits)],
      ['rsa,r-squared', big((1n << BigInt(2 * bits)) % n, bits / 8)],
    ]),
  }
}

/** Why a control FDT does not embed exactly the boot keys of a certificate bundle; undefined when it does. */
export function fitTrustMismatch(dtb: Buffer, certificateBundle: string): string | undefined {
  const certs = certificates(certificateBundle)
  if (certs.length < 1) return 'the workspace names no boot certificate'
  const have = signatureNodes(dtb)
  const want = new Map(certs.map(c => keyNode(c)).map(k => [k.name, k.properties]))
  const names = (m: Map<string, unknown>) => [...m.keys()].sort().join(' ') || 'none'
  if (names(have) !== names(want)) return `its control FDT embeds ${names(have)}, and the workspace's boot certificates are ${names(want)}`
  for (const [name, properties] of want) {
    const node = have.get(name)!
    for (const [property, value] of properties)
      if (!node.get(property)?.equals(value)) return `its control FDT's /signature/${name} ${property} is not the one the certificate derives`
  }
  return undefined
}
