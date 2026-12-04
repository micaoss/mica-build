#!/usr/bin/env bash
# An engine release: engine.<YYYYMMDD-HHMM>, the source tag a board repository runs the engine at
# (docs/plan/20261204-0300-qemu-armhf-pilot.md, step 1d). The engine is this repository's source at the tag's
# commit, run in the toolchain image the tag records (bin/toolchain-image.sh): a caller checks it out at the tag
# and calls its reusable workflows at the tag (uses: micaoss/mica-build/.github/workflows/<w>.yml@engine.<stamp>).
#
#   bash bin/engine-release.sh files <tag> <out>    engine.env and SHA256SUMS for this checkout's HEAD into <out>
#                                                   (release-engine.yml attaches them)
#   bash bin/engine-release.sh check <tag>          a published engine release resolves: its SHA256SUMS holds,
#                                                   engine.env names the commit the tag points at and a
#                                                   toolchain index the registry serves at that digest
#
# engine.env (mica-build engine v1):
#   RELEASE=engine.<YYYYMMDD-HHMM>
#   COMMIT=<the tag's commit>
#   TOOLCHAIN=ghcr.io/micaoss/mica-build-engine:toolchain-<stamp>@sha256:<index digest>
#
# The toolchain is the one the commit's inputs name (its stamp), as CI on main published it; a commit whose
# toolchain is not published has no engine release. An engine tag is no product release: its name has one dot,
# so the release readers (src/release/scoped.ts, src/pool/registry.ts: <scope>.<variant>.<stamp>) never list it.
set -euo pipefail

die() { echo "engine-release: error: $*" >&2; exit 1; }
usage() { echo 'usage: bash bin/engine-release.sh files <tag> <out> | check <tag>' >&2; exit 2; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOCKER="${MICA_BUILD_DOCKER:-docker}"
REPO="${MICA_ENGINE_REPO:-micaoss/mica-build}"

tag_ok() { [[ "$1" =~ ^engine\.[0-9]{8}-[0-9]{4}$ ]] || die "'$1' is not engine.<YYYYMMDD-HHMM>"; }

# The digest the registry serves for a reference, or nothing.
digest_of() { "${DOCKER}" buildx imagetools inspect --format '{{ json .Manifest.Digest }}' "$1" 2>/dev/null | tr -d '"' || true; }

case "${1-}" in
files)
    [ "$#" -eq 3 ] || usage
    tag="$2" out="$3"
    tag_ok "${tag}"
    commit="$(git -C "${ROOT}" rev-parse HEAD)"
    [ -z "$(git -C "${ROOT}" status --porcelain)" ] || die "${ROOT} is dirty; an engine release is a commit"
    stamp="$(bash "${ROOT}/bin/toolchain-image.sh" --stamp)"
    image="ghcr.io/micaoss/mica-build-engine:toolchain-${stamp}"
    digest="$(digest_of "${image}")"
    [[ "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]] || die "${image} is not published; CI on main publishes the toolchain of a commit whose inputs changed"
    mkdir -p "${out}"
    printf '# mica-build engine v1\nRELEASE=%s\nCOMMIT=%s\nTOOLCHAIN=%s@%s\n' "${tag}" "${commit}" "${image}" "${digest}" >"${out}/engine.env"
    (cd "${out}" && sha256sum engine.env >SHA256SUMS)
    cat "${out}/engine.env"
    ;;
check)
    [ "$#" -eq 2 ] || usage
    tag="$2"
    tag_ok "${tag}"
    work="$(mktemp -d)"
    trap 'rm -rf "${work}"' EXIT
    gh release download "${tag}" -R "${REPO}" -D "${work}" -p engine.env -p SHA256SUMS >/dev/null ||
        die "${REPO} has no release ${tag} with engine.env and SHA256SUMS"
    (cd "${work}" && sha256sum --strict --quiet -c SHA256SUMS) || die "${tag}: engine.env is not what its SHA256SUMS lists"
    value() { sed -n "s/^$1=//p" "${work}/engine.env"; }
    [ "$(value RELEASE)" = "${tag}" ] || die "${tag}: engine.env names RELEASE=$(value RELEASE)"
    commit="$(value COMMIT)"
    target="$(gh api "repos/${REPO}/commits/${tag}" --jq .sha)" || die "${tag}: the tag does not resolve to a commit"
    [ "${target}" = "${commit}" ] || die "${tag} points at ${target}, and engine.env names ${commit}"
    toolchain="$(value TOOLCHAIN)"
    [[ "${toolchain}" =~ ^ghcr\.io/micaoss/mica-build-engine:toolchain-[0-9a-f]{16}@sha256:[0-9a-f]{64}$ ]] || die "${tag}: TOOLCHAIN=${toolchain} is no toolchain index by digest"
    [ "$(digest_of "${toolchain}")" = "${toolchain#*@}" ] || die "${tag}: the registry does not serve ${toolchain}"
    echo "engine-release: ${tag} resolves: commit ${commit}, toolchain ${toolchain}"
    ;;
*) usage ;;
esac
