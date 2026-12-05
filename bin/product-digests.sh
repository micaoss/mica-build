#!/usr/bin/env bash
# The sha256 of every file of _out/products/<product> but the compose's work tree (build/) and the receipt: the
# list the 2d compare proof diffs. An image's file name carries its build time, so it is normalised, in the name
# and inside image/SHA256SUMS. A release's runtime report records the compose's work tree with its mtimes, so two
# composes of the same tree differ in it and in the release files that embed its digest (manifest.json,
# provenance.json, SHA256SUMS): those four are left out, and listed apart.
set -euo pipefail
cd "_out/products/${1:?usage: bin/product-digests.sh <product>}"
find . -type f ! -path './build/*' ! -path './bundle/*' ! -name receipt.txt \
    ! -path './release/rootfs-report.runtime.json' ! -path './release/manifest.json' ! -path './release/provenance.json' ! -path './release/SHA256SUMS' | sort | while read -r f; do
  case "$f" in
    ./image/SHA256SUMS) printf '%s  %s\n' "$(sed -E 's#-[0-9]{8}-[0-9]{6}\.img#.img#' "$f" | sha256sum | cut -c1-64)" "$f" ;;
    *) printf '%s  %s\n' "$(sha256sum "$f" | cut -c1-64)" "$(printf '%s' "$f" | sed -E 's#-[0-9]{8}-[0-9]{6}\.img#.img#')" ;;
  esac
done
