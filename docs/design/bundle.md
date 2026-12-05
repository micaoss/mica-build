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

One directory, written by `--bundle` into a directory that is not there, and never changed after
(src/product/bundle.ts). Every file is the input to a step that signs; nothing in it is signed with a private key. Its
component directories are the prepared directories of step 2b (`components <kind> --prepare`, schema
`mica/prepared/v1`, src/image/prepared.ts): each holds its files and a `prepared.json` with the parameters the
`--sign` half takes.

| Path | What | Written by |
| --- | --- | --- |
| `bundle.json` | the record (section 2) | `--bundle` |
| `lifecycle/` | the pinned lifecycle executables; the boot image embeds `mica-runkit` | the lifecycle pool |
| `root/` | the composed squashfs with its verity tree and geometry, its manifest and content digest | `components root --prepare` |
| `rootfs-inputs.txt` | the root's inputs digest, which reuses a previous release's root | the compose |
| `release-inputs/` | `rootfs-report.runtime.json`, the composition record `rootfs-packages.txt` (its access-point secret grade, never the secret) and the public metadata baked into the root (`meta/`), for a release's notes, gate and collection | the compose |
| `core-set/` | the pool's core components to be signed; or `seed/`: the published, already signed set a release seeds with | `components core-set --prepare`, MICA_SEED_CORE_SET |
| `kernel/` | `modules.tar` (unsigned), the radio firmware with regdb, `config`, `trusted-keys.pem`, and `input/`: the kernel image, `cmdline`, `os-release`, `kernel.release`, `mica-runkit`, the FIT inputs | `components kernel --prepare` |
| `firmware/` | a FIT board's loader, or nothing but the record's parameters (a UEFI board's systemd-boot is signed at assembly) | `components firmware --prepare` |

The board's layout, images and flash tables are not copied: assembly reads them from the fetched board, and the bundle
names their digests (`boardFiles`, section 2).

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
| `release` | the release name of a `--release` build, else empty; assembly runs the release |
| `sourceDateEpoch` | the SOURCE_DATE_EPOCH every reproducible step ran at |
| `grade` | `development` (a GENERATED signing workspace) or `release` |
| `secretMaterial` | `true` when the bundle holds secret material: a wifi product's root carries its access-point secret (section 6) |
| `trust` | the sha256 of each public certificate and key the bundle was built against: `verity`, `boot`, `updates` (`updates/public.key`), and `module` for a kernel that signs its modules |
| `locks` | the sha256 of each file under `locks/` (the board's `board.lock` and the platform release join in P0 and step 3) |
| `boardFiles` | the sha256 of each fetched board file assembly reads: `board.env`, `images.tsv`, `layout.tsv`, `flash.tsv`, the product's `layout-<storage>.tsv` |
| `tools` | `packager`: the inputs digest (`mica.boot.inputs`) of the packager image assembly runs, the boot-tools image of the EFI architecture or the FIT tools image |
| `toBeSigned` | every digest a signature covers or a signed record embeds (below) |
| `files` | `{ path, sha256, bytes }` of every file in the bundle except bundle.json, sorted by path |

`toBeSigned`, one entry per signature assembly makes, in the order it makes them:

| Entry | Digest | Signed by (key) | Into |
| --- | --- | --- | --- |
| `root` | `rootHash` (VERITY_ROOT_HASH, out of `root/prepared.json`), and the sha256 of `root/rootfs.img` | CMS over the root hash (verity/content key) | `rootfs.roothash.p7s`, the root component |
| `modules` | the sha256 of `kernel/modules.tar`, only for a kernel with CONFIG_MODULE_SIG | sign-file appended signature (module key) | the support image |
| `support` | the sha256 of `kernel/modules.tar` and of each radio firmware file; the support image's root hash is computed from them at assembly (after module signing, for a signing kernel) | CMS (verity/content key) | the kernel component's `support` |
| `policy` | the sha256 of the canonical boot policy (`kernel/prepared.json`), without the identity assembly derives | (none of its own: it is inside the boot image) | the UKI or FIT |
| `boot` | the sha256 of each file under `kernel/input/` | Authenticode via sbsign (boot key), or the FIT configuration via `mkimage -k` (boot key) | the kernel component |
| `firmware` | the sha256 of each file under `firmware/` but its `prepared.json` | the boot key (UEFI: systemd-boot), the metadata key (the firmware record) | the firmware component |
| `coreSet` | the sha256 of each pool core image to be signed; or of the seeded set's `core-set.json` and core images | content and metadata keys (pool set); none (a seed is already signed, and is authenticated against the updates public key) | the core set |
| `deployment` | none: it is made of the signed components and the generation, both assembly's | metadata key | the deployments, the image, the archives |

No generation is in the bundle. Assembly assigns it (`--generation`, or the release plan's) and writes it into the
firmware record and the deployments it signs (r3 section 4, item 7).

## 3. Assembly's rule: re-derive, never trust

Before it opens a key, `--assemble` (`checkBundle`, src/product/bundle.ts):

1. Reads bundle.json, and refuses a schema, product or board other than the one it was asked for.
2. Hashes every file under the bundle and refuses any file that `files` does not list, any listed file missing, any
   sha256 or size that differs, and anything but directories and regular files.
3. Re-derives every `toBeSigned` entry from the bundle's bytes and refuses any that differs from the record, and any
   entry derived and not recorded. The list is a claim to check, never an input.
4. Refuses a `grade` the signing workspace is not (a release workspace has no GENERATED marker), any `trust` digest
   that is not the workspace's own public certificate or key (a domain on one side only included), and any
   `boardFiles` digest that is not the fetched board's.
5. Builds the packager image and refuses a `tools.packager` digest other than its inputs digest.

Every refusal names the bundle, the entry and both digests. Only then does it sign, in the order of the table above,
and assemble: the components, the deployments of generations g-1 and g, the factory image, the update archives, the
image kinds, and on a release the release directory and its gate. The `version` and `release` come from the
record; `--assemble` takes no stamp of its own, and `--bundle` takes no generation.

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
  the GENERATED marker; of MICA_MODULE_SIGNING, only the certificate. Step 2c's proof runs it against a workspace
  that holds those files only.
- The plain call is `--bundle` into `_out/products/<p>/bundle`, then `--assemble` of it in the same process; the
  directory is removed when the build is done.

## 6. Open points

- **The access-point secret.** The compose writes a wifi product's AP secret into its root (MICA_AP_SECRET_FILE).
  A bundle of such a product is therefore secret material, and its record says so (`secretMaterial: true`); it is
  never a public artifact. Step 2d composes a wifi product in the assemble job (section 7). The secret is also
  readable from the root of a published wifi image; where it lives is mica-core's question, and once the root
  carries none, wifi products take the split like any other.
- **The spec's home.** mica-build-tools/docs/spec owns specifications. This document moves there after step 2c
  proves it, through that lane; it stays here until then.
- **Board bundles (r3-M).** In r3-M the board repository builds `kernel/`, `loader/` and the board package, and
  mica-build composes the root. The bundle above is the whole product's; the board's part of it is the board
  bundle `_out/boards/<board>` already is (boards/README.md); its attestation comes with the board repositories.

## 7. In CI (step 2d)

`.github/workflows/release-product.yml`, which ci.yml (release-products) and release.yml (product) both call, runs
two jobs:

- **bundle**, with no secret: the public certificates and `updates/public.key` from the repository variables
  (`bin/release-signing.sh public`), `product-build <p> --release <stamp> --bundle`, the bundle as a tar (sorted,
  mtime 0, owner 0), its provenance attested with the job's OIDC token (actions/attest-build-provenance, pinned),
  and the tar uploaded as the artifact `bundle-<p>`. A context without the token is "not attested"; the job goes on.
- **assemble**, the one job given the release keys (`bin/release-signing.sh private`): the attestation checked
  with `gh attestation verify` against this repository, release-product.yml and the run's commit, reported in the
  job summary and never enforced (step 2e enforces it); `product-build <p> --generation <g> --assemble`;
  `--verify`; the boot suites, which sign the updates they apply with the release keys; then the private keys and
  secrets are removed from the runner's disk before the release files are collected.

A product with the wifi feature skips the bundle job's build: the assemble job builds it in one call (the plain
call: bundle then assemble), with its AP secret. The previous root, the generation, the plan and the release gate
are assembly's; the seed core set is put into the bundle.

A release's runtime report (`release/rootfs-report.runtime.json`) records the compose's work tree with its mtimes,
so two composes of one tree differ in it and in the release files that embed its digest (`manifest.json`,
`provenance.json`, `SHA256SUMS`). Everything else of a product is the same bytes split or not.
