// The device code and the default SSID (mica-core:docs/factory-ap-key.md): what micad derives on the device, derived
// here offline for the label. The factory access-point key is not derived: micad generates it per device. A board's
// code source is one fixed name, which product.env declares (DEVICE_CODE_SOURCE) and the composer writes into
// /usr/share/mica/device-code.conf.
//
//   code  d = SHA-256("mica-device-code-v1" 0x00 source 0x00 raw); the first 50 bits of d as 10 characters of
//         ALPHABET, then one Luhn mod-32 check character. Printed XXXX-XXXX-XXX; canonical without the dashes.
//   SSID  s = SHA-256("mica-ssid-v1" 0x00 canonical code); mica- and the first 20 bits of s as 4 characters of
//         ALPHABET, so the SSID repeats none of the code
import { createHash } from 'node:crypto'

export class DeviceCodeError extends Error {}

/** The readable 32-character alphabet: no 0 O 1 I, no lowercase. */
export const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'

/** The sources micad reads a code from. `random`: micad draws the code once and keeps it on DATA (meta/), for a
 * device with no stable serial a label could carry (a cloud instance); nothing derives it offline. */
export const SOURCES = ['emmc-cid', 'dt-serial', 'dmi-serial', 'dmi-uuid', 'mac', 'random'] as const

const N = ALPHABET.length

/** The Luhn mod-32 check character over data characters. */
function check(data: string): string {
  let factor = 2, sum = 0
  for (let i = data.length - 1; i >= 0; i--) {
    let addend = factor * ALPHABET.indexOf(data[i]!)
    factor = factor === 2 ? 1 : 2
    addend = Math.floor(addend / N) + (addend % N)
    sum += addend
  }
  return ALPHABET[(N - (sum % N)) % N]!
}

/** The first n characters of ALPHABET a digest's bits make, most significant bit first, 5 bits each. */
function characters(digest: Buffer, n: number): string {
  let bits = 0n
  for (const byte of digest) bits = (bits << 8n) | BigInt(byte)
  let out = ''
  for (let i = 0; i < n; i++) out += ALPHABET[Number((bits >> BigInt(digest.length * 8 - 5 * (i + 1))) & 31n)]
  return out
}

/** The canonical code of a raw value read from a source: 10 data characters and the check character. */
export function deviceCode(source: string, raw: Uint8Array | string): string {
  if (!(SOURCES as readonly string[]).includes(source)) throw new DeviceCodeError(`error: '${source}' is no device code source; the sources are: ${SOURCES.join(' ')}`)
  // The bytes read, the whitespace and NULs around them removed.
  const value = Buffer.from(Buffer.from(raw).toString('latin1').replace(/^[\t\n\v\f\r \0]+|[\t\n\v\f\r \0]+$/g, ''), 'latin1')
  const data = characters(createHash('sha256').update('mica-device-code-v1\0').update(source).update('\0').update(value).digest(), 10)
  return data + check(data)
}

/** The canonical code of a printed or canonical input, dashes and spaces dropped; refused unless it is 11 characters of
 * ALPHABET whose check holds. */
export function parseCode(input: string): string {
  const code = input.toUpperCase().replace(/[- ]/g, '')
  if (!/^[23456789A-HJ-NP-Z]{11}$/.test(code)) throw new DeviceCodeError(`error: '${input}' is no device code: 11 characters of ${ALPHABET}, printed XXXX-XXXX-XXX`)
  if (check(code.slice(0, 10)) !== code[10]) throw new DeviceCodeError(`error: '${input}' fails its check character; a character is wrong or two are swapped`)
  return code
}

/** The printed form XXXX-XXXX-XXX. */
export function printed(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`
}

/** The default SSID of a code: mica- and 4 characters of its own hash. */
export function ssid(code: string): string {
  return `mica-${characters(createHash('sha256').update('mica-ssid-v1\0').update(code).digest(), 4)}`
}
