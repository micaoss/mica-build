import { expect, test } from 'bun:test'
import { ALPHABET, deviceCode, DeviceCodeError, parseCode, printed, ssid } from './device-code.ts'
import { label, main } from './label.ts'

// mica-core:docs/factory-ap-key.md, "Test vectors".
const VECTORS = [
  { source: 'emmc-cid', raw: '150100444a54443452a1b2c3d4e5f600', code: 'DFN4L34CT8N', ssid: 'mica-789Z' },
  { source: 'dt-serial', raw: 'a5f2c3d4e5f60718', code: 'LSZJ2L3TWFG', ssid: 'mica-95SV' },
  { source: 'dmi-serial', raw: 'MXQ1234567', code: 'Y9E349ETBKD', ssid: 'mica-XE9C' },
  { source: 'dmi-uuid', raw: '4c4c4544-0042-3510-8051-b4c04f4e3332', code: 'LVVABBQD8Y4', ssid: 'mica-2Y83' },
  { source: 'mac', raw: '00:1a:2b:3c:4d:5e', code: 'RYP73EEMS8X', ssid: 'mica-VST3' },
]

test('the code and SSID of each vector', () => {
  for (const v of VECTORS) {
    expect(deviceCode(v.source, v.raw)).toBe(v.code)
    expect(ssid(v.code)).toBe(v.ssid)
  }
})

test('the raw value is read with the whitespace around it removed, and the source is part of the code', () => {
  expect(deviceCode('dmi-serial', ' MXQ1234567\n')).toBe('Y9E349ETBKD')
  expect(deviceCode('dt-serial', 'a5f2c3d4e5f60718\0')).toBe('LSZJ2L3TWFG')
  expect(deviceCode('dmi-uuid', 'MXQ1234567')).not.toBe('Y9E349ETBKD')
  expect(() => deviceCode('serial', 'x')).toThrow(DeviceCodeError)
})

test('a printed code reads back; the check refuses every single wrong character and every adjacent swap', () => {
  const code = VECTORS[0]!.code
  expect(printed(code)).toBe('DFN4-L34C-T8N')
  expect(parseCode('dfn4-l34c-t8n')).toBe(code)
  expect(parseCode('DFN4 L34C T8N')).toBe(code)
  expect(parseCode(code)).toBe(code)
  for (let i = 0; i < 11; i++) {
    for (const c of ALPHABET) {
      if (c === code[i]) continue
      expect(() => parseCode(code.slice(0, i) + c + code.slice(i + 1))).toThrow(DeviceCodeError)
    }
    if (i < 10 && code[i] !== code[i + 1]) expect(() => parseCode(code.slice(0, i) + code[i + 1] + code[i] + code.slice(i + 2))).toThrow(DeviceCodeError)
  }
  expect(() => parseCode('DFN4-L34C-T8')).toThrow(DeviceCodeError)
  expect(() => parseCode('DFN4-L34C-T80')).toThrow(DeviceCodeError)
})

test('label prints the code and SSID of a printed code, and refuses anything else', async () => {
  const v = VECTORS[1]!
  expect(label(printed(v.code))).toBe(`code\t${printed(v.code)}\nssid\t${v.ssid}\n`)
  expect(label(v.code.toLowerCase())).toBe(`code\t${printed(v.code)}\nssid\t${v.ssid}\n`)
  expect(await main(['nonsense'])).toBe(1)
  expect(await main([])).toBe(1)
  expect(await main(['--secret', 'f', v.code])).toBe(1)
})
