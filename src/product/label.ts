// The label of a device: its code and the SSID of its factory access point, derived offline from the printed code
// (src/product/device-code.ts). The label carries no key: micad draws the access point's key at first boot and shows it
// on the console's login prompt and over BLE provisioning until the claim (mica-core:docs/factory-ap-key.md).
//
//   bun src/cli.ts label <code>
//
//   prints   code <XXXX-XXXX-XXX>, ssid <mica-XXXX>, one per line
import { DeviceCodeError, parseCode, printed, ssid } from './device-code.ts'

const USAGE = 'usage: bun src/cli.ts label <code>'

/** The label lines of a code. */
export function label(input: string): string {
  const code = parseCode(input)
  return `code\t${printed(code)}\nssid\t${ssid(code)}\n`
}

export async function main(argv: string[]): Promise<number> {
  if (argv.length !== 1) { console.error(USAGE); return 1 }
  try {
    await Bun.write(Bun.stdout, label(argv[0]!))
    return 0
  }
  catch (e) {
    if (e instanceof DeviceCodeError) { console.error(e.message); return 1 }
    throw e
  }
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)))
