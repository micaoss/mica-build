#!/usr/bin/env bash
# ENTRY SCRIPT -- signed-boot lab proof 4: what a required-signature FIT
# configuration buys, and what it refuses.
#
# WHAT IT PROVES. That U-Boot, with a public key in its control FDT marked
# `required = "conf"`, boots a FIT whose configuration signature verifies and
# refuses every other shape: a FIT with no signature at all, a FIT signed by a
# key the control FDT does not carry, and a FIT whose kernel, DTB or initramfs
# has one bit changed after signing -- each refused with U-Boot's own message,
# and the boot stops rather than continuing with the payload.
#
# ON WHICH TARGET. The U-Boot SANDBOX, built from the same upstream commit
# boards/cx3576/loader/Dockerfile builds for the board, so the verification
# code under test is the code that ships. It is not the board: cx3576 silicon
# is not here and QEMU has no rk3576 machine, so what this proves is the
# behaviour of that U-Boot's FIT verifier, not a boot on the device.
# tests/suites/signed-boot-lab/cx3576-control-fdt.sh covers the other half -- that the
# board's own control FDT takes the key.
#
#   bash tests/suites/signed-boot-lab/images.sh --uboot
#   bash tests/suites/signed-boot-lab/fit-sandbox.sh [--board <a FIT board, default s905x5m>] \
#       [--kernel <file, default the board's development Image>] \
#       [--dtb <file, default the board's development FIT_DTB>]
set -euo pipefail
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
lab_require_image "${UBOOT_IMAGE}"

BOARD=s905x5m; KERNEL=""; DTB=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --board)  BOARD="${2:?--board takes a board}"; shift 2 ;;
        --kernel) KERNEL="${2:?--kernel takes a file}"; shift 2 ;;
        --dtb)    DTB="${2:?--dtb takes a file}"; shift 2 ;;
        *) echo "error: '$1' is not an option this script takes" >&2; exit 2 ;;
    esac
done
# The board's facts, not its name: a FIT board's kernel is kernel/dev/Image and its DTB the one FIT_DTB names.
facts="${REPO_ROOT}/boards/${BOARD}/board.env"
[ -f "${facts}" ] || { echo "error: ${BOARD} is not a board of this tree" >&2; exit 2; }
[ "$(sed -n 's/^BOOT_BACKEND=//p' "${facts}")" = uboot-fit ] || { echo "error: ${BOARD} boots no FIT" >&2; exit 2; }
fit_dtb="$(sed -n 's/^FIT_DTB=//p' "${facts}")"
[ -n "${KERNEL}" ] || KERNEL="${REPO_ROOT}/_out/boards/${BOARD}/kernel/dev/Image"
[ -n "${DTB}" ] || DTB="${REPO_ROOT}/_out/boards/${BOARD}/kernel/dev/${fit_dtb}"
for f in "${KERNEL}" "${DTB}"; do
    [ -s "${f}" ] || { echo "error: ${f} does not exist; build the board kernel first: make ${BOARD}-kernel" >&2; exit 1; }
done

mkdir -p "${LAB_WORK}"
cp "${KERNEL}" "${LAB_WORK}/fit-kernel"
cp "${DTB}" "${LAB_WORK}/fit-board.dtb"
lab_docker_run "${UBOOT_IMAGE}" bash /lab/fit-sandbox-inner.sh /w/fit-kernel /w/fit-board.dtb
