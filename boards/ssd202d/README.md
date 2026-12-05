# ssd202d

A SigmaStar SSD202D (MStar infinity2m) gateway of Mica OS: 2x Cortex-A7, 128 MiB DDR3, 128 MiB SPI NAND with the
root on UBI, 100 Mbit Ethernet and a Silicon Labs EFR32MG21 radio module on a UART. The boot ROM runs the vendor
IPL, which loads the SPL; the SPL loads U-Boot from its raw region, and U-Boot boots the FIT from UBI. The board
definition (`board.env`), the flash layout (`flash.tsv`), the kernel build (`kernel/`), U-Boot (`loader/`) and the
board package (`package/`) are here. `make ssd202d-kernel`, `make ssd202d-firmware` and `make board-pool` build
its kernel, its U-Boot and its package.

The boot trust is none: the vendor IPL does not verify what it loads, and U-Boot checks the FIT's hashes without a
signature. The kernel embeds the dm-verity trust certificate of the deployment it will boot (`VERITY_TRUST_CERT`,
default `meta/verity/signer.cert.pem`) and requires a signed root.

The flash (`flash.tsv`) starts with 2 MiB of the vendor's, kept verbatim: the CIS, which holds the flash
parameters and the partition table the boot ROM and the vendor IPL read, and the vendor IPL, the chain's only DDR
init. The loader region after it is this board's, 0x200000-0x37FFFF: one SPL in the first IPL_CUST slot
(0x200000), the second slot (0x260000) left erased, one U-Boot proper (0x2C0000, four blocks) and two spare
blocks. UBI starts at 0x380000. The first 22 blocks (0x0-0x2BFFFF: the vendor region and both IPL_CUST slots) are
programmed without bad-block skipping and checked on read-back, with the flash's on-die ECC on: a skipped block
would move what follows away from where the partition table puts it, and U-Boot proper's start with it.

The vendor IPL loads the first IPL_CUST slot and turns to the second (`Load Backup IPL_CUST from SPINAND`) only
when the first's header or checksum fails; an erased second slot is simply no backup. There is one SPL and one
U-Boot proper, so a loader update (the recovery package) that loses power before it is verified leaves a board
that needs a programmer.

The vendor region is a local build input, never committed: `ssd202d-vendor-0x000000-0x1fffff.bin`, 2,097,152
bytes, sha256 `17367762dfe109f10c06c63183df991f2c98da3dd097c16f7ce59815e8733ff2` (on the bench host under
`/srv/ybo/hub/ssd202d-bringup/vendor/`). It is SigmaStar and Tuya code under an unknown licence: an image that
carries it is not redistributed without clearance. A build names the file in `MICA_SSD202D_VENDOR_FILE`; without
it, or with any other file, the flash image is refused. The image's `flash.json` records the 22 raw blocks.

The kernel is the board's snapshot in https://github.com/micaoss/mica-linux (the `ssd202d-kernel` row of
`locks/upstream.lock`, `mica/ssd202d-<date>`): mainline stable 6.12 with the SSD20xD drivers and SoC device trees
mainline lacks carried from linux-chenxing, one commit per driver or area, each naming its origin and licence, and
the board's device tree as its own commit, compiled inside the kernel build.

U-Boot comes from the MStar fork: the `ssd202d-uboot` row pins the board's tree in
https://github.com/micaoss/mica-uboot (`mica/ssd202d-spinand`, pinned by commit, no dated snapshots), https://github.com/fifteenhex/u-boot.git
`mstar_rebase_mainline_20220624_dongshanpi_picow` at 6e1a42f610d861acc32331f6c66a0f0b7a5a0264 (2022.07-rc3) with the
board's commits on top. Mainline U-Boot has no MStar support (no mach-mstar), and this is the tree the bench board
boots. The board's commits add the GD5F1GM7 SPI NAND to the SPL, an SPL method that loads U-Boot proper raw
(from 0x2C0000, skipping bad blocks, booting it only when its CRCs hold) in place of the fork's SPL_UBI, and the
Mica FIT boot over UBI. The environment lives nowhere. The build packs `loader.bin`, the whole loader region: the
SPL (with the vendor IPL's `IPLC` header) at +0x0, `u-boot.img` at +0xC0000, the rest erased. The fork has no `fdt_add_pubkey`, so the FIT host tools are built from mainline
U-Boot (the `ssd202d-uboot-tools` row, mica-uboot's mirror `u-boot/v2026.07`). The board is not a release target (`BOARD_RELEASE_TARGET=0`); its one product, `ssd202d.basic`
(`products/basic/product.env`), runs OpenRC.

## The radio module

The EFR32MG21 (a Tuya ZS3L module) sits on the fuart, `/dev/ttyS1` (`root:dialout 0660`, mdev), with RTS/CTS and
without DMA (the device tree's `&fuart`, pins `fuart_mode1`; the UART DMA, urdma, loses transmit data; the console
is `pm_uart`, `ttyS0`). Its firmware is the user's own: on the boards in use, Silicon Labs' multiprotocol CPC RCP
(`mp-zb-ot-ble-rcp-uart`: Zigbee, OpenThread and BLE HCI over CPC, SDK 2026.6.2) at 576000 baud 8N1 with RTS/CTS
(460800 before 2026-11-11); the RCP and the host's `cpcd.conf` must name the same rate. Never set ttyS1 to
921600 baud or more: the UART driver asks for a clock of 16 times the rate, and the clock mux then falls back from
172.8 MHz to the 12 MHz crystal, which garbles every rate until a reboot. Nothing in the image talks to the module:
the UART stays a plain tty for the stack that runs on it. Two SoC lines drive it, left to userspace: nothing in
the device tree claims them, and it names them (`gpio-line-names`) on the `gpio-msc313` chip:

| Line | Pad | Name | What it does |
|---|---|---|---|
| 10 | GPIO47 (`UART0_RX`) | `radio-reset` | the module's reset, active low |
| 11 | GPIO48 (`UART0_TX`) | `radio-boot-select` | low as the reset is released: the module's bootloader |

The pin controller has no pull settings for these pads, so until userspace drives them they are undriven inputs
and the module's own pulls decide (the EFR32's reset has an internal pull-up, so the module runs its application).

The kernel offers what a radio stack asks for, built in: TUN (`/dev/net/tun`, a Thread border router's `wpan0`),
Bluetooth LE with the H:4 UART line discipline and rfkill, the AF_ALG crypto bluez uses, IPv6 multicast routing
and route information options, and ipset with the `set` and `pkttype` matches on nftables (`NFT_COMPAT`, for
iptables' nft backend; the legacy iptables tables are off).

### System Bluetooth

`ssd202d.basic` has the `bluetooth` feature: OpenRC takes `mica-bluetooth-mini` (bluez without udev), and
`bluetoothd` runs from boot. The CPC firmware does not present a plain H:4 HCI on the UART (`btattach` straight on
ttyS1 does not work with it): its BLE reaches the host as `cpcd` -> `cpc-hci-bridge` -> a pty -> `btattach -B <pty>
-P h4` -> `hci0` -> `bluetoothd`, beside the user's `zigbeed` (CPC instance 1) and `otbr-agent` (instance 2) on the
same `cpcd`.

`cpcd`, `libcpc` and `cpc-hci-bridge` are under Silicon Labs' licence and ship in no image of ours: they come from
the user's radio bundle at `/srv/radio` (on DATA). The bundle's contract (`/usr/lib/mica/ssd202d/radio.sh`):

| Path | What |
|---|---|
| `/srv/radio/bin/cpcd`, `/srv/radio/bin/cpc-hci-bridge` | executables |
| `/srv/radio/lib/` | their libraries (`libcpc.so.*`), on `LD_LIBRARY_PATH` |
| `/srv/radio/lib/ld-musl-armhf.so.1` | optional: for a bundle built against musl, each binary runs as `ld-musl-armhf.so.1 --library-path /srv/radio/lib /srv/radio/bin/<binary>` (this root's libc is glibc) |

The board's package `mica-ssd202d-bluetooth` (`extras/ssd202d-bluetooth`) runs that chain in its own order, all in
the default runlevel:

1. `mica-ssd202d-radio-reset`: boot-select high, reset low for 100 ms, then high, then 300 ms (the lines below).
2. `mica-cpcd`: the bundle's `cpcd` with this board's `/etc/mica/cpcd.conf` (`/dev/ttyS1`, 576000, RTS/CTS,
   encryption off, cpcd's own reset pins off); the bundle's own `cpcd.conf` is not read.
3. `mica-cpc-hci-bridge`: the bundle's bridge in `/run/mica/cpc-hci/`, where it links its pty as `pts_hci`; the
   start waits up to 30 s for the link, then puts `bt.conf` there (`/etc/mica/bt.conf` links to it).
4. `mica-bt`: attaches `/run/mica/cpc-hci/pts_hci` (`/etc/mica/bt.conf`), and `bluetoothd` takes `hci0`. With no
   `bt.conf` (no bundle, or no pty) it starts nothing and is not failed.

The user's own `zigbeed` and `otbr-agent` connect to `cpcd_0` after `mica-cpcd`; the user's own `cpcd` must not run
beside it (two daemons on ttyS1 break both). Without the bundle `mica-cpcd` and the bridge start nothing and say so,
`mica-bt` finds no pty, and `bluetoothd` runs with no adapter. `/srv` is a DATA project directory: an
application-data reset clears it and the bundle with it, so after such a reset the board is back in that no-adapter
state until the user puts the bundle back. By hand (`/sys/class/rfkill/rfkill*/soft` holds a soft block):

```sh
rc-service mica-cpc-hci-bridge status
bluetoothctl show                             # hci0
```

The module reports its own public Bluetooth address; the host sets none. It is flashed through its Gecko
bootloader over the same UART (boot-select low through the reset, below; then `cpcd -f image.gbl` at 115200
without flow control). Its factory firmware is unknown.

The legacy sysfs GPIO interface is on beside the character device (`/dev/gpiochip*`, `root:gpio 0660`). A
line's sysfs number is its chip's base plus the line; the base is assigned at boot (512 is expected for
`gpio-msc313`, not guaranteed), so look it up by the chip's label. As root:

```sh
chip=$(dirname "$(grep -lx gpio-msc313 /sys/class/gpio/gpiochip*/label)")
base=$(cat "$chip/base")
reset=$((base + 10)) boot=$((base + 11))
for n in $reset $boot; do echo $n > /sys/class/gpio/export; done
echo high > /sys/class/gpio/gpio$reset/direction          # an output, driven high: the module runs
echo high > /sys/class/gpio/gpio$boot/direction
cat /sys/class/gpio/gpio$reset/value
```

`direction` takes `high` or `low` to make a line an output at that level without a glitch; `in` releases it
(undriven again). A reset into the module's application, with boot-select high: `echo 0 >
/sys/class/gpio/gpio$reset/value; sleep 0.1; echo 1 > /sys/class/gpio/gpio$reset/value`. Into its bootloader:

```sh
echo 0 > /sys/class/gpio/gpio$boot/value     # 1. boot-select low
echo 0 > /sys/class/gpio/gpio$reset/value    # 2. reset low
sleep 0.1
echo 1 > /sys/class/gpio/gpio$reset/value    # 3. reset high: the module starts its bootloader
sleep 0.1
echo 1 > /sys/class/gpio/gpio$boot/value     # 4. release boot-select
```

`echo <n> > /sys/class/gpio/unexport` gives a line back. The character device does the same without sysfs, by
name: `gpioset`/`gpioget` (libgpiod, from the user's stack) with `radio-reset` and `radio-boot-select`.

## Flashing

The image is the raw 128 MiB main area (no OOB, on-die ECC on): `make product PRODUCT=ssd202d.basic` with
`MICA_SSD202D_VENDOR_FILE` set writes `_out/products/ssd202d.basic/image/mica-ssd202d-<stamp>.img` and its
`flash.json`. It carries the vendor region, so it stays on the bench. A board is written in three parts, cut from
the image:

```sh
img=_out/products/ssd202d.basic/image/mica-ssd202d-<stamp>.img
dd if="$img" of=vendor.bin bs=128k count=16                # 0x000000-0x1FFFFF, compared, never written
dd if="$img" of=loader.bin bs=128k skip=16 count=12        # 0x200000-0x37FFFF, the loader region
dd if="$img" of=ubi.bin bs=128k skip=28 count=<used>       # 0x380000-, the PEBs up to the last one not erased
```

The rules (`flash.json`): the first 22 blocks (0x0-0x2BFFFF: the vendor region and both IPL_CUST slots) are
written in place and read back, and a bad block among them is a refusal, not a skip. U-Boot proper is written from
its own start, skipping bad blocks inside its region. The UBI region is erased whole and written skipping bad
blocks; UBI formats the erased PEBs on attach.

**In system** (the board reaches a U-Boot with `mtd` and the network: the bench U-Boot or this board's own), over
TFTP from the serial console. U-Boot's `mtd erase` and `mtd write` skip bad blocks, so the raw rule is held by
checking first that no bad block lies below 0x2C0000:

```
mtd bad spi-nand0
setenv ipaddr <board>; setenv serverip <tftp server>
tftp 0x21000000 vendor.bin; mtd read spi-nand0 0x24000000 0x0 0x200000; cmp.b 0x21000000 0x24000000 0x200000
tftp 0x21000000 loader.bin
mtd erase spi-nand0 0x200000 0x180000
mtd write spi-nand0 0x21000000 0x200000 0x60000
mtd write spi-nand0 0x210c0000 0x2c0000 0x80000
mtd read spi-nand0 0x24000000 0x200000 0x60000; cmp.b 0x21000000 0x24000000 0x60000
mtd read spi-nand0 0x24000000 0x2c0000 0x80000; cmp.b 0x210c0000 0x24000000 0x80000
tftp 0x22000000 ubi.bin
mtd erase spi-nand0 0x380000 0x7c80000
mtd write spi-nand0 0x22000000 0x380000 ${filesize}
mtd read spi-nand0 0x24000000 0x380000 ${filesize}; cmp.b 0x22000000 0x24000000 ${filesize}
reset
```

Every `cmp.b` must report the whole length equal; stop at the first that does not. A bad block at or below
0x2BFFFF stops the procedure.

**Out of system** (no U-Boot comes up): SNANDer for MStar (openipc/snander-mstar with the bench's fixes) through a
CH341A on the SoC's debug I2C, `-p mstar`. It writes in place without skipping bad blocks, so it is only for a
flash with none in the parts it writes:

```
snander -p mstar -a 0x200000 -w loader.bin -v
snander -p mstar -a 0x380000 -l 0x7c80000 -e
snander -p mstar -a 0x380000 -w ubi.bin -v
```

A board whose vendor region was lost takes `vendor.bin` at 0x0 the same way, first.
