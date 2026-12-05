// esp: the EFI System Partition a systemd-boot board boots from -- FAT32 (FAT16 below 64 MiB, fatBits) with the loader tree, the boot entries
// and the factory seed the assembly staged, labelled MICAESP, with the board's volume id.
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Toolbox } from '../toolbox.ts'
import { fatBits } from '../tools/mtools.ts'
import { PROVISIONING_DOCUMENT, type RoleBuilder } from './context.ts'

/** The time every directory the esp makes carries, the one the staged trees are touched to (src/image/file-image.ts). */
const SOURCE_DATE_EPOCH = '1577836800'

/**
 * `host`'s entries into the FAT directory `fat` of `image`, in name order, a directory made (mmd) before its
 * entries. `mcopy -s` would copy a directory in the order readdir gives, and on ext4 that follows a hash seeded per
 * filesystem: two runners wrote the same files in two FAT orders, two esp.img. Files keep their staged times
 * (`-m`); a directory takes SOURCE_DATE_EPOCH, which mmd honours.
 */
export async function copySorted(tb: Toolbox, image: string, host: string, fat: string): Promise<void> {
  for (const name of readdirSync(host).sort()) {
    const source = join(host, name), target = `${fat}/${name}`
    if (statSync(source).isDirectory()) {
      await tb.must(['mmd', '-i', image, `::${target}`], { env: { SOURCE_DATE_EPOCH } })
      await copySorted(tb, image, source, target)
    }
    else { await tb.must(['mcopy', '-m', '-i', image, source, `::${fat}/`]) }
  }
}

export const esp: RoleBuilder = {
  async build(ctx, partition, output) {
    await ctx.tb.must(['truncate', '-s', String(partition.sizeSectors * 512), output])
    await ctx.tb.must(['mkfs.vfat', '--invariant', '-F', String(fatBits(partition.sizeSectors * 512)), '-i', partition.volumeId!, '-n', 'MICAESP', output])
    await ctx.tb.must(['mmd', '-i', output, '::/EFI', '::/loader'], { env: { SOURCE_DATE_EPOCH } })
    await copySorted(ctx.tb, output, join(ctx.trees.esp, 'EFI'), '/EFI')
    await copySorted(ctx.tb, output, join(ctx.trees.esp, 'loader'), '/loader')
    if (ctx.provisioning !== undefined) await ctx.tb.must(['mcopy', '-m', '-i', output, join(ctx.trees.esp, PROVISIONING_DOCUMENT), '::/'])
  },
}
