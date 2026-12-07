# Boards

A board is one directory under `boards/` that carries its whole build: the
board definition, the kernel and U-Boot builds with their upstream source
pins, the package inputs, the evidence and the board's tests. Nothing of a
board's build lives in another board; what every board takes identically
comes from the top-level `common/`. `bun src/cli.ts new-board <new> --from
<nearest>` copies a board, build included, and the copy is then the new
board's own. `tests/gates/board-contract.ts` holds every board to this layout.

`boards/boards.tsv` lists the supported boards, one row per board, for this
repository's tools and for consumers (`src/cli.ts boards`); a board directory is
supported only when listed. After the header line `# mica-boards boards v1`,
tab-separated and sorted by board:

```
<board>	<arch>	<boot backend>          the directory boards/<board>/, its MICA_ARCH and BOOT_BACKEND
```

What a release of a board outputs is the board's own `boards/<board>/outputs.tsv`,
which travels in its board component; a release must output exactly what it
names. After the header line `# mica-boards board outputs v1`, tab-separated rows
sorted by kind (package, file), then value:

```
package	<package>                  an archive of its pool, pool.<board>.<arch>.<release>
file	<component>	<path>           a file of one component artifact, <component>.<board>.<release>, by its
                                   path in the assembled board tree: board (board.env, evidence.json, images.tsv, manifests/,
                                   outputs.tsv, trust/), kernel (kernel/), uboot (uboot/, uboot-package/),
                                   firmware (firmware/, component-copyright)
```

```
boards/<board>/
  board.env             the board definition: BOARD_FEATURES, MICA_ARCH, the boot backend, ...
  images.tsv            what the board is flashed and updated with: image|update <kind> <packer> <runtime image> <suffix>
                        (image disk builtin and update full mandatory; builtin rows name - as runtime image)
  outputs.tsv           what a release of the board outputs: its pool's packages and each component's files
  Makefile              sets BOARD; the kernel and firmware targets and the board's own (a recovery package, a userland bridge)
  bsp.env               FIT boards: what the builds take (KERNEL_EXPECT, KERNEL_CONFIG, KERNEL_DTB, KERNEL_DTB_ARTIFACT, UBOOT_DEFCONFIG, DDR_BLOB, BL31_BLOB, KERNEL_FRAGMENTS)
  kernel/
    Dockerfile          the kernel build; context = the board directory (FIT) or kernel/ (UEFI)
    Dockerfile.dockerignore
    configure.sh        FIT: the resolved configuration and its floor
    build.sh            FIT: the compile and the artefacts
    config/             the committed configuration and fragments -- NOT the same kind of file on
                        both families; see *Which file says how a kernel was configured*
    dts/, patches/      FIT: device tree and patches (with a series file)
    hooks/              FIT: the board's hooks (below)
  loader/
    Dockerfile          FIT: the U-Boot build; context = loader/
    ...                 the loader policy: build scripts, the sources copied in, tests, vendor loader
  manifests/, package/, firmware/, evidence.json, tests/, extras/
```

## Kernel and U-Boot sources

A board's U-Boot is built from its branch of https://github.com/micaoss/mica-uboot, and its kernel from its
branch of https://github.com/micaoss/mica-linux. Each branch carries the board's changes as commits on the
upstream tree it is based on. The `<board>-uboot` and `<board>-kernel` rows of the board's nearest upstream lock
name the branch and its commit, and the build fetches that commit; nothing is patched into the tree here. The
nearest lock is the board's own `boards/<board>/locks/upstream.lock` when it has one (cx3576 and mini-x64, the
file their own repositories keep as `locks/upstream.lock`), with no fallback to the root's; otherwise
`locks/upstream.lock` (mica-build-tools:docs/spec/release-lock.md 4.1.2). A row a board's own lock needs from the
root is copied there under the board's name.

The kernel moves weekly. Its rows name `mica/<board>-<YYYYMMDD>`, a snapshot that is never rewritten; a board
with no kernel changes of its own (mini-x64, uefi-x64, uefi-arm64) builds `mica/general-<YYYYMMDD>`, the
stable kernel as it is. A kernel change is made like this:

1. Commit it on `mica/<board>` in mica-linux. The next snapshot (the repository's weekly sync, or one cut by
   hand with its workflow_dispatch for an urgent fix) carries it as `mica/<board>-<date>`.
2. `bin/mica-tools locks update` moves the row to the newest snapshot of the board (or of `general`); CI builds
   the component on it, and a red build keeps the old pin.

U-Boot is pinned by commit. Its rows name a function branch, `mica/<board>-<function>` (a board may have a
loader per function, e.g. `mica/cx3576-emmc`, `mica/qemu-armhf-nor`), which has no dated snapshots and no
weekly sync, so `locks update` leaves them alone. A U-Boot change is committed on that branch in mica-uboot
and then moved by hand: the row gets the new commit, and CI builds the component on it.

What stays in `loader/` is what the build copies in or runs: the build scripts and tests, the Mica sources
(`mica-file-boot.c`, `mica-ubi-boot.c`, `common/uboot/mica-records.h`) and the board's defconfig, device tree
and vendor blobs where its build copies them.

What stays in `kernel/` is the same kind of input: the configuration (`config/`, over the floor composed from
`common/kernel/`), the hooks (the boot logo is rendered at build time, not committed), the build scripts, and
out-of-tree modules a board builds against the tree (s905x5m's `third/seekwave` and `front-panel`).

## A UBI board's flash

A ubi board (`BOARD_STORAGE=ubi`) describes its flash in `flash.tsv`
(`src/image/flash-layout.ts`), and its image is the raw flash, `flash` in
`images.tsv`. Two rows matter to whoever programs it:

- **A local build input.** A fixed region of source `input:<VARIABLE>:<sha256>`
  holds bytes that are not in git, such as a vendor's loader blocks. The
  assembly reads the file the environment variable names. The variable is a
  `MICA_*` one, which `bin/bun.sh` hands into its container. The file is exactly
  the region's size and has that sha256. An unset variable refuses the image
  (`product-build`); the region is never filled with erased bytes in its
  place. CI takes the file from the optional repository secret
  `MICA_FLASH_INPUTS`, one `<VARIABLE> <the file, base64>` line each
  (`release-product.yml`). A secret holds 48 KB at most, so a larger input
  needs another carrier, chosen per board before its first CI release. Where
  an input is still absent, CI skips the product's flash image and says
  `skipped: input MICA_... absent` in the job summary
  (`bun src/cli.ts flash-inputs <board>` names the absent ones); a release
  run refuses instead. verify holds the region's bytes to the sha256.
- **Raw blocks.** `raw <blocks>` (NAND only, ending at or before the UBI
  region): the first `<blocks>` erase blocks are programmed in place, without
  bad-block skipping, and read back. Such a region is read at fixed offsets by
  a boot ROM or a first-stage loader, and a skipped block would move what
  follows. A bad block among them is a refusal, not a skip. From the UBI region
  on, a flasher skips bad blocks as usual, and UBI keeps its own bad-block
  reserve.

  A known limit of programming the whole image in one pass: past the raw
  blocks, a bad block shifts everything behind it by one block. In a loader
  region that holds slots after the raw blocks (ssd202d: U-Boot A and B, read
  by the SPL with the same bad-block skipping), the slot that holds the bad
  block still loads, since the SPL skips as the flasher did. A slot behind it,
  though, no longer starts where the SPL reads it: a bad block in copy A's
  blocks loses copy B. UBI scans for its blocks and is not affected.
  Programming each slot at its own offset is the fix, and not built yet.

`flash.json` beside the image (`_out/products/<product>/image/`, and in a
packer's input) records both: the board, the erase block, `rawBlocks`, and
each input region with its variable and sha256 (`mica/flash-image/v1`).
verify requires it to be the record of the board's `flash.tsv`. A release
publishes it beside the image as `mica-<product>-<release>.flash.json`, the
`data flash.<product>` row of its `mica-build.lock`.

## The kernel command line and the image profile

The product's image profile is one `mica.profile=dev|prod` token on the signed
kernel command line, written for both profiles.

- **FIT boards (cx3576, s905x5m).** The kernel forces its built-in command line
  (`CONFIG_CMDLINE_FORCE=y`), so the token is built into the kernel: `make
  kernel` builds one kernel per profile, each with `CONFIG_CMDLINE` =
  `BOARD_CMDLINE_ARGS` + ` mica.profile=<profile>` (exactly one token;
  `common/kernel/set-profile.sh` sets it and refuses a board line that already
  names `mica.profile` or `mica.recovery`), into `_out/<board>/kernel/dev/` and
  `_out/<board>/kernel/prod/`, from one compile: dev is built whole and prod only
  relinks the Image in the same tree, with the modules, device tree and
  regulatory certificates of that build (none reads the command line).
  `make -C boards/<board> kernel-profile-test` builds prod alone, clean, and requires every file
  to be byte-identical to the relinked one. The board's kernel component carries both as
  `kernel/dev/` and `kernel/prod/`, each a complete kernel
  directory (Image, device tree, config, System.map, kernel.release,
  modules.tar, regdb-certs.pem); the assembly takes `kernel/<profile>/` for a
  product. Each profile's kernel is reproducible on its own.
  **Enforced:** U-Boot carries the FIT public key in its control DTB with
  `required = "conf"` (`common/uboot/embed-fit-trust.sh`) and is built with
  `FIT_SIGNATURE` (cx3576 also `FIT_FULL_CHECK`) and without
  `LEGACY_IMAGE_FORMAT`, `CMD_BOOTI` and `USE_PREBOOT` (`loader/build-mica.sh`),
  so its boot command boots only a FIT whose signed configuration verifies, and
  the kernel ignores any bootloader-supplied arguments: on the boot path the
  command line, profile token included, cannot be replaced by an unsigned image.
  **Not enforced against console access:** both U-Boots keep an interactive
  console (`BOOTDELAY=1`, `CMDLINE`) with `fdt`, `md`/`mw` (and `go` on
  cx3576), so someone at the serial console can alter the in-memory control DTB
  or run an unsigned binary; the same U-Boot serves both profiles. Also not
  covered: verification of U-Boot itself by the SoC boot ROM, which this
  repository does not enable or assert.
- **UEFI boards (uefi-x64, uefi-arm64).** The kernel has no built-in command line
  (`CONFIG_CMDLINE=""`) and the kernel component carries one `kernel/`. The assembly signs
  the UKI with `.cmdline` = `BOARD_CMDLINE_ARGS` + the profile token; whether a
  modified UKI is refused depends on UEFI Secure Boot, which is the assembly's
  and the platform's (mica-build).

## Which file says how a kernel was configured

**The committed `kernel/config/` is not the same kind of file on the two
families, and nothing about reading one tells you which kind you have.** Both
parse, both carry the symbols, and the answers usually agree -- asking either
whether `CONFIG_MEMCG` is present answers `y`, once correctly and once not.

- **UEFI boards: the committed file is the RESOLVED OUTPUT.**
  `kernel/config/<board>.config` is what `olddefconfig` produced, recorded, and
  the `gate` stage of the kernel Dockerfile refuses a build whose resolution
  differs from it. Reading it in the tree answers what the kernel has.
- **FIT boards: the committed file is a VENDOR INPUT.**
  `kernel/config/kernel-<soc>.config` is the vendor's configuration, over which
  the build merges the board's composed floor (`common/kernel/fragments/`, by
  board.env's `KERNEL_FEATURES`) and the board fragments before `olddefconfig` resolves the result. **Reading it does not
  say what the kernel has** -- the floor is merged after it, and a symbol it
  sets can be overridden, dropped for unmet dependencies, or turned back on by
  a `select`.

**For a FIT board the answer is in the published component**: `kernel/dev/config`
and `kernel/prod/config` of `kernel.<board>.<release>`, at the digest that
board's release lock names. The resolved configuration is an artefact
precisely so that this question has an answer outside the builder.

**The profile axis exists only on the FIT boards.** uefi-x64 and uefi-arm64
publish one `kernel/config`; cx3576 and s905x5m publish `kernel/dev/config`
and `kernel/prod/config`. So four boards have **six** configurations, and the
two cells a four-by-two grid would leave blank do not exist rather than having
been missed.

**And the field that makes reading one profile feel safe is the field that
matches.** Measured on a published cx3576 kernel: of the
seven files in each profile directory, `Image`, `System.map` and `config`
differ between dev and prod, while `kernel.release`, `modules.tar`,
`regdb-certs.pem` and the device tree are **byte-identical** -- one source
compiled once, relinked with a different command line. A check that compares
`kernel.release` across the two profiles compares the one field that cannot
tell them apart.

`common/` is what every board takes unchanged:

```
common/
  scripts/   fetch-source.sh, buildx.sh (the builders' shared steps);
             buildx.sh (docker buildx build, with the CI cache of a build's third-party prefix stage)
  kernel/    fragments/ and features.tsv (the shared kernel floor, by feature), compose-floor.sh (a board's floor out of
             its KERNEL_FEATURES), floor-check.sh (the floor, asserted after olddefconfig),
             kernel-config-test.sh (the committed configs against it), export-regdb-certs.ts (the regulatory
             database certificates the kernel trusts), mklogo.ts (the boot-logo renderer, run on the build-env base image), dts-interfaces-check.py (a board's
             interfaces.json against its device tree source, run by its kernel verify hook), watchdog-nowayout-check.py
             (every watchdog driver the resolved config enables calls watchdog_set_nowayout(), run by every
             board's kernel build); the kernel builds' `mica-common` context
  uboot/     mica-records.h (the signed-boot record format), embed-fit-trust.sh (the FIT trust into the control DTB),
             spl-printf-check.sh (the built SPL's strings carry no %ll, which tiny-printf cannot take);
             the U-Boot builds' `mica-common` context
  trust/     stage.sh with stage-inner.sh: validates a public certificate bundle (PEM certificates only, no private key,
             parseable by OpenSSL) and stages it as the `mica-trust` / `mica-boot-trust` context; VERITY_TRUST_CERT and
             FIT_TRUST_CERT are the only trust inputs
  package/   fstab.in and copyright, the board package render and copyright fallback (the producers' `common` context)
```

Each board's copy of its build is its own: the two UEFI boards (uefi-x64,
uefi-arm64) carry the same kernel Dockerfile today, and no check holds the
copies identical -- a change to one board's build is that board's change.
The prefix stage of every kernel and U-Boot Dockerfile (`source`, the UEFI
`src`) holds only the toolchain and the upstream source; CI caches that stage
alone (`common/scripts/buildx.sh`).

## The hooks

A FIT board's kernel build calls these scripts from its `kernel/hooks/` when
they exist. Each receives the source tree first; CROSS_COMPILE is in the
environment where the build sets it.

| Hook | When | Arguments | For |
|---|---|---|---|
| `prepare.sh` | after the patches, before the configuration | `<src> <board-dir> <common/kernel>` | what a board derives into the tree (cx3576 renders its boot logo) |
| `configure.sh` | after `LOCALVERSION_AUTO` is disabled, before the floor is merged | `<src>` | the board's `scripts/config` edits |
| `assert.sh` | after `olddefconfig` and the shared floor check | `<src>` (s905x5m: `<src> <config-dir>`) | the board's own required and refused options |
| `verify.sh` | after the build and the device tree | `<src> <dtb>` | source and device-tree assertions |
| `modules.sh` (s905x5m) | after the in-tree modules are installed, before depmod | `<src> <install-root> <board-dir>` | the board's out-of-tree modules |
| `modules-verify.sh` (s905x5m) | after depmod | `<module-dir>` | the indexed set carries them once |
| `watchdog-nowayout.exceptions` | read before the compile | -- | `CONFIG_<SYMBOL><TAB>why` per enabled watchdog driver that does not call `watchdog_set_nowayout()` because it registers no watchdog device (cx3576: `khadas_wdt`, a GPIO kick of the external watchdog); without the file every enabled driver must call it |

The artefacts are reproducible (`KBUILD_BUILD_*` and `SOURCE_DATE_EPOCH` are
pinned, and the kernel and U-Boot builders take their toolchain from the
digest-pinned mica-build-env `bsp` image of `locks/mica-build-env.lock` rather
than installing it): the proof of a change to a board's build is its kernel and U-Boot
byte-identical to the build before it, where the change was not meant to move
them.

## The boot logo and tty1

`BOARD_BOOT_LOGO=1` is one switch behind three artefacts that move together
(`tests/gates/board-contract.ts`, with the refusals exercised over synthetic
boards in `tests/gates/logo-equivalence.test.ts`): `CONFIG_LOGO` and
`CONFIG_LOGO_LINUX_CLUT224` in the board's fragments, the `mklogo.ts` render
where the board renders one, and `fbcon=logo-pos:center,logo-count:1` with
`vt.global_cursor_default=0` in `BOARD_CMDLINE_ARGS`. The console policy that
keeps tty1 idle -- the logind drop-in and `/etc/systemd/system/getty@tty1.service`
as a symlink to `/dev/null` -- is mica-systemd's, on every systemd root; a board
package that shipped either would be refused by dpkg and by the contract.

**The mask and the preset are not the same rule, and the mask is the stronger
one.** A preset decides whether a unit is ENABLED; the mask decides whether it
can be STARTED AT ALL, including by logind's on-demand `autovt@tty1`, which no
preset touches -- a disabled template remains startable. So if anybody ever
wants a getty on tty1 for one board, the preset would let them and the mask
will not, and the failure will look like the preset being ignored. **Enabling
tty1 means REMOVING THE MASK, not only changing the preset.**
