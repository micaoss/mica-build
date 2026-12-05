#!/usr/bin/env bash
# The release trust material of a release-product.yml job, written to a private directory of the runner.
#
#   bin/release-signing.sh public|private <dir>
#
# public: the public halves only, the repository variables MICA_VERITY_TRUST_CERT, MICA_BOOT_TRUST_CERT,
# MICA_UPDATES_PUBLIC_KEY and MICA_MODULE_TRUST_CERT (env VERITY_CERT, BOOT_CERT, UPDATES_PUBLIC, MODULE_CERT): what
# `product-build --bundle` reads. private: those and the private keys, the repository secrets MICA_RELEASE_*_KEY
# (env VERITY_KEY, BOOT_KEY, UPDATES_KEY, MODULE_KEY): what `--assemble` signs with. The grade follows the
# certificates: MICA-development-* certificates write the development-grade marker the image reports; mixed grades
# are refused. With GITHUB_ENV set, the job's MICA_SIGNING_OUTPUT and trust certificates are pointed at <dir>.
set -euo pipefail
umask 077
mode="${1:-}" signing="${2:-}"
case "$mode" in
  public) pairs="VERITY_CERT:verity/signer.cert.pem BOOT_CERT:boot/signer.cert.pem UPDATES_PUBLIC:updates/public.key MODULE_CERT:modules/signer.cert.pem" ;;
  private) pairs="VERITY_KEY:verity/signer.key.pem VERITY_CERT:verity/signer.cert.pem BOOT_KEY:boot/signer.key.pem BOOT_CERT:boot/signer.cert.pem UPDATES_KEY:updates/signer.key.pem UPDATES_PUBLIC:updates/public.key MODULE_KEY:modules/signer.key.pem MODULE_CERT:modules/signer.cert.pem" ;;
  *) echo "usage: bin/release-signing.sh public|private <dir>" >&2; exit 2 ;;
esac
[ -n "$signing" ] || { echo "usage: bin/release-signing.sh public|private <dir>" >&2; exit 2; }
mkdir -p "$signing/verity" "$signing/boot" "$signing/updates" "$signing/modules"
for pair in $pairs; do
  name="${pair%%:*}"
  [ -n "${!name:-}" ] || { echo "error: the release secret or variable for ${pair#*:} is not set" >&2; exit 1; }
  printf '%s\n' "${!name}" >"$signing/${pair#*:}"
done
mkdir -p meta/modules && cp "$signing/modules/signer.cert.pem" meta/modules/signer.cert.pem
grades=""
for cert in verity boot; do
  case "$(docker run --rm --label ai-agent=true --network none -v "$signing/$cert/signer.cert.pem:/cert.pem:ro" "$(bash bin/mica-tools from --ref mica-build-env:base)" \
      openssl x509 -in /cert.pem -noout -subject -nameopt multiline | sed -n 's/^ *commonName *= *//p')" in
    MICA-development-*) grades="$grades development" ;;
    *) grades="$grades production" ;;
  esac
done
case "$grades" in
  " development development") printf 'DEVELOPMENT-GRADE\nDOMAINS=boot verity updates\n' >"$signing/GENERATED" ;;
  " production production") ;;
  *) echo "error: the verity and boot certificates are of different grades:$grades" >&2; exit 1 ;;
esac
if [ -n "${GITHUB_ENV:-}" ]; then
  {
    echo "MICA_SIGNING_OUTPUT=$signing"
    echo "MICA_VERITY_TRUST_CERT=$signing/verity/signer.cert.pem"
    echo "MICA_BOOT_TRUST_CERT=$signing/boot/signer.cert.pem"
  } >>"$GITHUB_ENV"
fi
