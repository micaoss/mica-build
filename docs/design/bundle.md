# The product bundle: a build split at its first signature

A product build today signs while it builds: `src/product/build.ts` composes the root, then each `components`
step reads a private key as it packs. This document specifies the split that takes the keys out of the build
(docs/plan/20261204-0300-qemu-armhf-pilot.md, steps 2a-2e; docs/plan/20261203-1500-board-repos-r3.md, sections 3
and 10.6):

    product-build <p> --bundle <dir>      everything up to the first signature; reads no private key
    product-build <p> --assemble <dir>    re-derives the bundle's digests, then signs and assembles
    product-build <p>                     the two in one process, byte for byte the same output

The bundle is our target-files: unsigned, reproducible, and complete. Assembly is the signer: it reads the bundle
and the keys, and nothing else.

## 1. What the bundle holds

One directory, `bundle/`, written by `--bundle` and never changed after. Every file is the input to a step that
signs today; nothing in it is signed with a private key.

| Path | What | From today's |
| --- | --- | --- |
| `bundle.json` | the record (section 2) | new |
| `root/rootfs-verity.img`, `root/rootfs-verity.env` | the composed squashfs with its verity hash tree, and its geometry (VERITY_ROOT_HASH, salt, blocks, sizes) | `build/` of the compose |
| `root/manifest.tsv`, `root/rootfs-content.sha256` | the root's package manifest (its `provides`) and its content digest | `build/build-inputs/manifest.tsv`, `build/rootfs-content.sha256` |
| `kernel/` | the board's kernel directory of the product's profile as the board bundle holds it: the image, `config`, `kernel.release`, `modules.tar` (unsigned modules), `mica-required.fragment`, `trusted-keys.pem`, the device trees or FIT inputs the backend stages | `_out/boards/<board>/kernel[/<profile>]` |
| `kernel/firmware/` | the board's firmware files a radio kernel ships, and the regulatory database inputs | `_out/boards/<board>/firmware`, the wireless-regdb row |
| `loader/` | a FIT board's loader (`uboot/<UBOOT_BIN_NAME>`) and its four host tools; a UEFI board's systemd-boot archive out of the pool | the board bundle, the amd64 pool |
| `lifecycle/mica-runkit` | the static lifecycle executable the boot image embeds | `lifecycle` |
| `cores/` | the core components out of the pool (`*.deb`), or the published core set a release seeds with (`core-set.json` and `cores/`, already signed) | `components core-set`, `MICA_SEED_CORE_SET` |
| `policy.json` | the boot policy's unsigned inputs: the board section, the watchdog, dataEncryption, the owner confirmation, the partition UUIDs, the metadata trust set (public keys) | the `components kernel` arguments |
| `layout/` | the board's `layout.tsv` or `flash.tsv`, `images.tsv`, and the product's image and update kinds | the board bundle, `product.env` |
| `meta/` | the product's public metadata as validated for the compose (`validate-public-meta`) | `meta/<product>` |

The root is composed for one trust grade: the compose writes the GENERATED marker of a development signing
workspace into it (src/rootfs/build.ts). A bundle therefore names its grade (section 2), and assembly refuses keys of
another grade. The public certificates the kernel embeds are compiled in by the board's kernel build, so a bundle's
kernel directory is also of one grade (r3 section 10.6, "one difference from Android").

## 2. bundle.json

Canonical JSON (`canonicalJson`, src/image/components.ts), schema `mica/bundle/v1`:

| Member | What |
| --- | --- |
| `product`, `board`, `arch`, `profile` | the product as `src/product/product.ts` resolved it |
| `version` | the version the build is stamped with (`treeVersion` or `--version`); assembly stamps the same |
| `sourceDateEpoch` | the SOURCE_DATE_EPOCH every reproducible step ran at |
| `grade` | `development` (a GENERATED signing workspace) or `release` |
| `trust` | the sha256 of each public certificate and key the bundle was built against: verity, boot, module, updates (`updates/public.key`) |
| `locks` | the sha256 of each file under `locks/` and of the board's `board.lock` once it has one (P0); `platform` names the platform release (step 3) |
| `tools` | the inputs digest (`mica.boot.inputs`) of the packager image assembly runs: the boot-tools image of the EFI architecture, or the FIT tools image; and the digest of the mica-build-env image the components run in |
| `toBeSigned` | every digest a signature covers or a signed record embeds (below) |
| `files` | `{ path, sha256, bytes }` of every file in the bundle except bundle.json, sorted by path |

`toBeSigned`, one entry per signature assembly makes, in the order it makes them:

| Entry | Digest | Signed by (key) | Into |
| --- | --- | --- | --- |
| `root` | VERITY_ROOT_HASH, and the sha256 of `rootfs-verity.img` | CMS over the root hash (verity/content key) | `rootfs.roothash.p7s`, the root component |
| `modules` | the sha256 of each module in `modules.tar`, by path | sign-file appended signature (module key), only for a kernel with CONFIG_MODULE_SIG | the support image |
| `support` | the support image's verity root hash, computed from the unsigned modules (or, for a signing kernel, recomputed after module signing: the entry then names the module digests it is built from) | CMS (verity/content key) | the kernel component's `support` |
| `policy` | the sha256 of the canonical `boot.json` minus `identity.kernelBuildId` and `identity.supportId`, which assembly derives | (none of its own: it is inside the boot image) | the UKI or FIT |
| `boot` | the sha256 of each boot input: the kernel image, the device trees or FIT inputs, `cmdline`, `mica-runkit`, `kernel.release` | Authenticode via sbsign (boot key), or the FIT configuration via `mkimage -k` (boot key) | the kernel component |
| `firmware` | the sha256 of the loader (FIT) or of the systemd-boot archive (UEFI) | the boot key (UEFI: systemd-boot), the metadata key (the firmware record) | the firmware component |
| `coreSet` | the sha256 of each core component archive, or the id of the seeded published set | content and metadata keys (pool set); none (a seed is already signed, and is authenticated against the updates public key) | the core set |
| `deployment` | none: it is made of the signed components and the generation, both assembly's | metadata key | the deployments, the image, the archives |

No generation is in the bundle. Assembly assigns it (`--generation`, or the release plan's) and writes it into the
firmware record and the deployments it signs (r3 section 4, item 7).

## 3. Assembly's rule: re-derive, never trust

Before it opens a key, `--assemble`:

1. Reads bundle.json, and refuses a schema, product or board other than the one it was asked for.
2. Hashes every file under the bundle and refuses any file that `files` does not list, any listed file missing, and
   any sha256 or size that differs.
3. Re-derives every `toBeSigned` digest from the bundle's bytes with the same functions the build uses
   (`artifactFile`, `componentId`, the verity tool's `veritysetup verify` over `rootfs-verity.img` with its
   geometry), and refuses any that differs from the record. The list is a claim to check, never an input.
4. Refuses a `grade` the signing workspace is not (a release workspace has no GENERATED marker), and any `trust`
   digest that is not the workspace's own public certificate or key.
5. Refuses a `tools` digest other than the packager image it is about to run.

Every refusal names the bundle, the entry and both digests. Only then does it sign, in the order of the table above,
and assemble: the components, the deployments of generations g-1 and g, the factory image, the update archives, the
image kinds, and on a release the release directory and its gate.

## 4. What is signed, and what is made again after

Signed at assembly (the keys never reach `--bundle`):
- the root hash (verity/content key);
- the modules, for a kernel that checks module signatures (module key);
- the support image's root hash (verity/content key);
- the UKI (boot key, sbsign) or the FIT configuration (boot key, mkimage -k), with the policy inside;
- the firmware: systemd-boot (boot key) and the firmware record (metadata key);
- the core set, when the build signs the pool's (content and metadata keys); a release seeds the published one;
- the deployments with their generation (metadata key).

Made again from the signed parts (no key of their own):
- the kernel, root, firmware and core components' records and ids;
- the factory image (disk or flash) with both deployments and the seeded DATA;
- the update archives (`.micaupd` of each update kind), the image kinds' flashing formats, SHA256SUMS;
- on a release: the release notes, the package inventory, the release lock rows.

Every signature assembly makes is deterministic for the same key and bytes, which is what makes the split provable
byte for byte: CMS with `-noattr` over RSA PKCS#1 v1.5 (verity and modules), Ed25519 (metadata), Authenticode
under a frozen signing clock (stages/boot/kernel.sh), and FIT signatures (RSA) at the fixed SOURCE_DATE_EPOCH stages/boot/fit.sh exports. Step 2b's report
re-checks each scheme and names any that is not.

## 5. What does not change

- The plain `product-build <p>` stays the release path until step 2d, and stays the same bytes after.
- The release gate (the development-grade refusal, the AP secret grade, the version guard, the generation rules)
  runs at assembly, the only half with keys.
- `--bundle` opens nothing under MICA_SIGNING_OUTPUT except the public certificates and `updates/public.key`, and
  the GENERATED marker; a unit test holds it (2c).

## 6. Open points

- **The access-point secret.** The compose writes a wifi product's AP secret into its root (MICA_AP_SECRET_FILE).
  A bundle of such a product is therefore secret material: it is never an uploaded artifact, and in step 2d either
  its bundle job holds the AP secret or the compose moves to the assemble job. qemu-armhf has no wifi, so the pilot
  is not blocked; the choice is made in 2d, before a wifi product takes the split.
- **The spec's home.** mica-build-tools/docs/spec owns specifications. This document moves there after step 2c
  proves it, through that lane; it stays here until then.
- **Board bundles (r3-M).** In r3-M the board repository builds `kernel/`, `loader/` and the board package, and
  mica-build composes the root. The bundle above is the whole product's; the board's part of it is the board
  bundle `_out/boards/<board>` already is (boards/README.md), and its attestation is step 2d's.
