#!/usr/bin/env bash
# The toolchain image the engine runs in on bin/bun.sh's container route: the pinned bun (mica-build-env:base),
# the pinned docker client and buildx, python3 and libcap from the base's Debian snapshot, and node_modules
# installed from this tree's frozen bun.lock. It carries NO engine source: the engine is released as a source tag
# and runs from a host-visible checkout, because it bind-mounts its own scripts into sibling containers
# (docs/plan/20261203-1500-board-repos-r3.md, step 1; tests/gates/mount-sources.test.ts).
#
#   bash bin/toolchain-image.sh            a local tag of the image for this tree's inputs: the published image
#                                          when it exists (ghcr.io/micaoss/mica-build-engine:toolchain-<stamp>),
#                                          built here otherwise
#   bash bin/toolchain-image.sh --stamp    the inputs stamp alone
#   bash bin/toolchain-image.sh --publish <arch-suffix>
#                                          CI on main: build reproducibly (SOURCE_DATE_EPOCH, rewritten
#                                          timestamps, OCI media types, no build-time attestation) and push
#                                          toolchain-<stamp>-<suffix>, unless it exists
#   bash bin/toolchain-image.sh --index <suffix>...
#                                          CI on main: the multi-platform toolchain-<stamp> over the pushed suffixes;
#                                          prints its digest
#
# The stamp is a hash over every input of the image: both base digests, bin/Dockerfile, package.json and bun.lock.
# The same stamp is the same image, so a bumped input never reuses an image of the previous one, and a pull is
# checked against the stamp the image carries (label mica.toolchain.stamp). MICA_TOOLCHAIN_PULL=0 builds here.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${HERE}/.." && pwd)"
DOCKER="${MICA_BUILD_DOCKER:-docker}"
REGISTRY_IMAGE=ghcr.io/micaoss/mica-build-engine
# 2020-01-01T00:00:00Z: a fixed time for every file and history entry, so one stamp builds one digest.
EPOCH=1577836800

# The two image references, read straight out of locks/mica-build-env.lock: the bootstrap cannot ask the
# tree's resolver (bin/mica-tools from runs the lock reader through bin/bun.sh, so a host with no bun would
# recurse forever), and the lock's rules are checked by the first command that runs. A row is
# `image <source> <name> <platform> <reference>`; the bun image is the index row of mica-build-env's base,
# the client image the one reference every platform row of the upstream docker cli carries.
lock_image() { # <source> <name>: the one reference, or a refusal
    local refs
    refs="$(awk -F'\t' -v s="$1" -v n="$2" '$1 == "image" && $2 == s && $3 == n && (s == "upstream" || $4 == "index") { print $5 }' \
        "${REPO_ROOT}/locks/mica-build-env.lock" | LC_ALL=C sort -u)"
    [ "$(printf '%s\n' "${refs}" | grep -c .)" -eq 1 ] && [[ "${refs}" == *@sha256:* ]] ||
        { echo "bin/toolchain-image.sh: error: locks/mica-build-env.lock names no one image row ${1} ${2} by digest" >&2; return 1; }
    printf '%s\n' "${refs}"
}
BUN_IMAGE="$(lock_image mica-build-env base)" || exit 1
CLI_IMAGE="$(lock_image upstream docker:28-cli)" || exit 1
for f in "${HERE}/Dockerfile" "${REPO_ROOT}/package.json" "${REPO_ROOT}/bun.lock"; do
    [ -f "${f}" ] || { echo "bin/toolchain-image.sh: error: ${f} does not exist; it is an input of the toolchain image" >&2; exit 1; }
done
STAMP="$(printf '%s\n' "${BUN_IMAGE}" "${CLI_IMAGE}" "$(sha256sum "${HERE}/Dockerfile" | cut -d' ' -f1)" \
    "$(sha256sum "${REPO_ROOT}/package.json" | cut -d' ' -f1)" "$(sha256sum "${REPO_ROOT}/bun.lock" | cut -d' ' -f1)" |
    sha256sum | cut -c1-16)"
LOCAL="ai-agent/mica-build-bun:${STAMP}"
PUBLISHED="${REGISTRY_IMAGE}:toolchain-${STAMP}"

# The dependency manifests alone as the deps build context (the whole tree would upload _out).
deps_context() {
    local d="${REPO_ROOT}/.tmp/toolchain-deps"
    mkdir -p "${d}"
    cp "${REPO_ROOT}/package.json" "${REPO_ROOT}/bun.lock" "${d}/"
    printf '%s\n' "${d}"
}

base_images() {
    local image
    for image in "${BUN_IMAGE}" "${CLI_IMAGE}"; do
        # An offline pin's image (local/<repository>@sha256:) is in no registry: bin/local-build.sh loads it into the
        # store from its checkout's layout (src/locks/local-images.ts) before anything runs here.
        case "${image}" in
        local/*) "${DOCKER}" image inspect "${image}" >/dev/null 2>&1 || {
            echo "bin/toolchain-image.sh: error: ${image} is an offline build's image and not in docker's store; load it with a host bun first (bin/local-build.sh does)" >&2
            exit 1
        }; continue ;;
        esac
        "${DOCKER}" image inspect "${image}" >/dev/null 2>&1 || "${DOCKER}" pull -q "${image}" >/dev/null || {
            echo "bin/toolchain-image.sh: error: ${image} could not be obtained; locks/mica-build-env.lock records it and this host cannot reach it" >&2
            exit 1
        }
    done
}

label_stamp() {
    "${DOCKER}" image inspect --format '{{ index .Config.Labels "mica.toolchain.stamp" }}' "$1" 2>/dev/null || true
}

case "${1:-}" in
--stamp)
    printf '%s\n' "${STAMP}"
    exit 0
    ;;
--publish)
    suffix="${2:?usage: bin/toolchain-image.sh --publish <arch-suffix>}"
    target="${PUBLISHED}-${suffix}"
    if "${DOCKER}" buildx imagetools inspect "${target}" >/dev/null 2>&1; then
        echo "bin/toolchain-image.sh: ${target} exists; a stamp is published once" >&2
        exit 0
    fi
    base_images
    SOURCE_DATE_EPOCH="${EPOCH}" "${DOCKER}" buildx build \
        --build-arg "MICA_BUN_IMAGE=${BUN_IMAGE}" --build-arg "MICA_DOCKER_CLI_IMAGE=${CLI_IMAGE}" \
        --build-arg "SOURCE_DATE_EPOCH=${EPOCH}" --build-context "deps=$(deps_context)" \
        --label "mica.toolchain.stamp=${STAMP}" --provenance=false --sbom=false \
        --output "type=image,name=${target},push=true,rewrite-timestamp=true,oci-mediatypes=true" \
        -f "${HERE}/Dockerfile" "${HERE}"
    exit 0
    ;;
--index)
    shift
    [ "$#" -gt 0 ] || { echo "usage: bin/toolchain-image.sh --index <suffix>..." >&2; exit 2; }
    sources=()
    for s in "$@"; do sources+=("${PUBLISHED}-${s}"); done
    "${DOCKER}" buildx imagetools inspect "${PUBLISHED}" >/dev/null 2>&1 ||
        "${DOCKER}" buildx imagetools create -t "${PUBLISHED}" "${sources[@]}" >&2
    "${DOCKER}" buildx imagetools inspect --format '{{ json .Manifest.Digest }}' "${PUBLISHED}" | tr -d '"'
    exit 0
    ;;
'') ;;
*) echo "usage: bin/toolchain-image.sh [--stamp | --publish <suffix> | --index <suffix>...]" >&2; exit 2 ;;
esac

if [ "$(label_stamp "${LOCAL}")" != "${STAMP}" ]; then
    pulled=0
    if [ "${MICA_TOOLCHAIN_PULL:-1}" = 1 ] && "${DOCKER}" pull -q "${PUBLISHED}" >/dev/null 2>&1; then
        if [ "$(label_stamp "${PUBLISHED}")" = "${STAMP}" ]; then
            "${DOCKER}" tag "${PUBLISHED}" "${LOCAL}"
            pulled=1
            echo "bin/toolchain-image.sh: ${LOCAL} is the published ${PUBLISHED}" >&2
        else
            echo "bin/toolchain-image.sh: ${PUBLISHED} does not carry stamp ${STAMP}; building here" >&2
        fi
    fi
    if [ "${pulled}" = 0 ]; then
        base_images
        echo "bin/toolchain-image.sh: building ${LOCAL} (the pinned bun, docker client and buildx, and node_modules from bun.lock)" >&2
        "${DOCKER}" build -q --label ai-agent=true --label "mica.toolchain.stamp=${STAMP}" -t "${LOCAL}" \
            --build-arg "MICA_BUN_IMAGE=${BUN_IMAGE}" --build-arg "MICA_DOCKER_CLI_IMAGE=${CLI_IMAGE}" \
            --build-arg "SOURCE_DATE_EPOCH=${EPOCH}" --build-context "deps=$(deps_context)" \
            -f "${HERE}/Dockerfile" "${HERE}" >/dev/null
    fi
fi
printf '%s\n' "${LOCAL}"
