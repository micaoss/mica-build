#!/usr/bin/env bash
# The bun+docker-cli image the QEMU port runs in: the engine's toolchain image (bin/toolchain-image.sh), named by
# its inputs.
#
# One spelling, because run.sh and tests/suites/session-probe/run.sh both need it and
# a second copy of a tag derivation is a tag that drifts.
#
# --build obtains it if it is not local (the published image, or a local build). Nothing in `make build-env`
# builds this image, so a caller that assumes it exists finds it missing at exactly the
# moment it is needed -- which is a CI runner, where nothing has run before.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
if [ "${1:-}" = --build ]; then
    bash bin/toolchain-image.sh
else
    printf 'ai-agent/mica-build-bun:%s\n' "$(bash bin/toolchain-image.sh --stamp)"
fi
