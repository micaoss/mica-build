# qemu-armhf pilot: the first board through the r3-M flow

> **SUPERSEDED** (2026-12-05) by [the mini-x64 pilot](20261205-1900-mini-x64-pilot.md): the user wants the pilot on
> an x64 board. Kept for its history; micaoss/mica-board-qemu-armhf is not created.

> Status: **APPROVED inside mica-build** (the master, 2026-12-04, r153 answer): steps 1b, 1c, 1d, 2a-2e, 3 and P0, each
> its own PR with its probe. The platform release (step 3) is a release: on the master's word, which needs the user's.
> - The repository micaoss/mica-board-qemu-armhf (public, created with gh repo create) is NOT approved yet: the master
>   puts name and visibility to the user; nothing is created before that word is relayed. It is reached after step 3.
> - Public certificates from the platform release (no repository configuration): yes. The board declares its
>   consumers.json entry: yes. CI cost: accepted.
> - Signature schemes that are not deterministic are named in the 2b report, before P2.
> - P4 and P5 each on the master's word.
> Scope (the user, 2026-12-03): migration steps 1, 2 and 3 of [r3](20261203-1500-board-repos-r3.md), then qemu-armhf as the
> pilot board. The other boards stay in tree until the user says more.

## 0. What the pilot proves

One board lives in its own repository, builds and attests its board parts and a development image there, and its
release `qemu-armhf.basic.<stamp>` is signed and assembled by mica-build from that board's bundle. The pilot is
done when a release assembled from the board repository's bundle is bit for bit the release the in-tree path
builds from the same inputs.

qemu-armhf is the cheapest board to start with:
- QEMU-bootable, so the board repository's own CI can boot its development image;
- no AP secret, no vendor region, no firmware blobs, no field devices;
- a FIT/UBI board, which exercises the nested-signing path that matters most (signed FIT configuration, policy, modules).

## 1. Order: what lands in mica-build first

Every item is its own PR on mica-build main, with its own probe, and each is revertible by one commit. The
in-tree path stays the release path until step P5.

| Step | What | Proof |
|---|---|---|
| 1b | `--board-dir`: a board read from any directory; boards/<b> stays the default | same receipt.txt from boards/ and from a copy outside the tree (qemu-armhf.basic, mini-x64.basic) |
| 1c | build-boards.yml, release-product.yml and a new board-suites.yml take `engine-ref`, `board-repo` and `board-path` inputs; ci.yml calls them on the in-tree boards | job graph unchanged; probe green; artefacts byte-identical to the previous main probe |
| 1d | `engine.<YYYYMMDD-HHMM>` tags: source ref + toolchain index digest + SHA256SUMS | the tag resolves; a caller at the tag runs the same jobs |
| 2a-2e | as r140: bundle spec (docs/design), `components --prepare/--sign`, `product-build --bundle/--assemble`, CI on the split (assemble job alone holds the existing repo secrets), the signer's digest re-derivation (enforced) and provenance (report only) | plain build = bundle + assemble, byte for byte, locally and in a probe |
| 3 | the first `platform.<stamp>` release from main | the release lock names it; a product built against it equals one built from main's pins |
| P0 | the board-repo minimum of r3 step 4, for qemu-armhf only: `boards/qemu-armhf/locks/board.lock` (its kernel and U-Boot rows move out of locks/upstream.lock), its consumers.json entry moved into the board (`declarations/consumers.json`), engine tests that use qemu-armhf as a fixture switched to a fake board fixture | the no-board-names gate passes with qemu-armhf named nowhere in src/, stages/, common/ or tests/ except the board directory; probe green |

## 2. The repository

- Name: `micaoss/mica-board-qemu-armhf` (public, like mica-build, so its ghcr packages are anonymously pullable
  as mica-build-engine already is).
- Created by me with `gh repo create` only after your OK; no environment, secret, key or variable is created in it.
- History: `git filter-repo --path boards/qemu-armhf/ --path-rename boards/qemu-armhf/:` on a fresh clone (run in a
  labelled container; filter-repo is not installed here), so the board's history comes along. mica-build keeps its
  own history untouched.
- Layout (the board directory at the root):

```
board.env bsp.env flash.tsv images.tsv outputs.tsv watchdog.env evidence.json README.md Makefile
kernel/ loader/ package/ manifests/ products/basic/ tests/boot/
declarations/consumers.json          (from src/rootfs/runtime/consumers.json, P0)
locks/board.lock                     (kernel + U-Boot rows, P0)
locks/platform.pin                   (RELEASE=platform.<stamp>, SHA256SUMS; step 3)
locks/engine.pin                     (RELEASE=engine.<stamp>; step 1d)
.github/workflows/ci.yml             (the caller, section 3)
```

## 3. CI in the board repository

One caller workflow, `ci.yml`, on push to main and on pull requests, calling mica-build's reusable workflows at
the pinned `engine.<stamp>` (`uses: micaoss/mica-build/.github/workflows/<w>.yml@engine.<stamp>`):

1. `build-boards.yml` (board-repo = this repo, board-path = .): the kernel twice (release and development public
   certificates, as outputs.tsv already lists kernel/prod and kernel/dev), U-Boot, the board package and its pool,
   held to outputs.tsv.
2. The bundle (2c `product-build qemu-armhf.basic --bundle`) against the pinned platform: no key is read. Uploaded
   as an OCI artifact to `ghcr.io/micaoss/mica-board-qemu-armhf` with `actions/attest-build-provenance`
   (GITHUB_TOKEN, packages: write and id-token: write; no secret).
3. `board-suites.yml`: the development image assembled from the same bundle with generated development keys,
   booted under QEMU: tests/boot/run.sh and the runtime stage the probe runs today for qemu-armhf.basic.

The public certificates the release kernel embeds come from the platform release (its assets carry the public
verity, boot, module and updates certificates and trust-certificates.sha256), not from repository variables. So
the board repository needs no configuration at all.

Toolchain: the engine's toolchain image at the digest the engine tag records (ghcr.io/micaoss/mica-build-engine,
public).

## 4. Releasing qemu-armhf.basic during the pilot

- P1 (repo created, CI green there): releases still come from the in-tree board. Nothing changes for release.yml.
- P2 (shadow): release.yml gains an optional input `bundle=<board repo>@<commit>`. With it, the signer job:
  - verifies the attestation (report only, r3 step 6 enforces it later);
  - checks the bundle's platform equals the platform the release is cut from;
  - re-derives every digest in bundle.json from the bundle bytes (enforced);
  - assembles and signs.
  In the pilot it does that as a dry run beside a normal in-tree release, with no publishing: a probe-style dispatch
  that assembles both and compares.
- P3 (bit for bit): the comparison passes when, for the same platform and the same board-repo commit as the in-tree
  boards/qemu-armhf content:
  - bundle.json is identical (every unsigned digest);
  - the release img.gz, micaupd, root.micaupd and kernel.micaupd are byte-identical, signatures included where
    the scheme is deterministic (2b's proof says which are; any field that is not is listed and compared
    structurally);
  - mica-build.lock differs only in the new `board` and `platform` rows.
- P4 (first pilot release, on your word as every release): `release.yml -f product=qemu-armhf.basic -f bundle=micaoss/mica-board-qemu-armhf@<commit>`,
  published as today: same tag scheme, GitHub release in mica-build, res, generation assigned by the signer
  (one above the published history).
- P5 (cutover, one commit in mica-build): boards/qemu-armhf leaves the tree, `bundle=` becomes required for
  qemu-armhf, and boards.tsv names the board's repository and pin. Main's CI then builds qemu-armhf through the
  board repository's latest attested bundle.

Releases of every other board are untouched throughout.

## 5. Rollback

- P1-P4: nothing in mica-build depends on the board repository; release.yml without `bundle=` is today's path. To
  roll back, stop using `bundle=`; the repository can stay or be archived.
- P5: one revert commit restores boards/qemu-armhf in tree and the default path. The board repository keeps any
  changes made after P5; they are copied back with the revert if there are any (I keep the board directory
  identical on both sides until P5 lands, so the first revert is exact).
- Devices: none in the field; generations stay monotonic because the signer reads the published history either way.

## 6. Open points for your OK

1. The repository name and visibility (`micaoss/mica-board-qemu-armhf`, public).
2. That I create it with `gh repo create` (an org-level action; nothing else in it: no secrets, environments,
   variables or rulesets).
3. The public certificates from the platform release instead of repository variables (section 3).
4. P0's consumers.json move: the board declares its package's consumer entry; the engine reads it from the board.
5. Cost: the board repository's CI is about one qemu-armhf product job plus two kernel builds per push (cached
   by inputs).

## 7. Effort

Steps 1b-1d about 1 week; step 2 about 2.5 weeks; step 3 about 1 week; P0-P3 about 1.5 weeks; P4/P5 on your word.
All behind the release line and bench findings.
