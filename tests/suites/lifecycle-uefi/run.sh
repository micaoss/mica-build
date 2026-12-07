#!/usr/bin/env bash
# The UEFI lifecycle suite over a built product: assemble the acceptance
# disk, boot it once and read the runtime and shutdown evidence, then the
# update and fault stages over fresh copies.
#
#   bash tests/suites/lifecycle-uefi/run.sh <product>                  (make lifecycle-uefi PRODUCT=<product>)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --runtime-only   stages 1 and 2 alone: the disk and one boot
#   bash tests/suites/lifecycle-uefi/run.sh <product> --core-sets      stages 1 and 2, then the core set scenarios (core-sets.sh)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --delta          stages 1 and 2, then the next root fetched by delta (delta.sh)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --factory-reset  stages 1 and 2, then a factory reset staged and carried out (factory-reset.sh)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --extensions     stages 1 and 2, then an owner CA enrolled and driver extensions installed (extensions.sh)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --extension-trials  stages 1 and 2, then driver extension changes on trial (extension-trials.sh)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --owner-enrolment   stages 1 and 2, then owner certificates and extension archives (owner-enrolment.sh)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --rollback       stages 1 and 2, then a rollback and its reported outcome (rollback-outcome.sh)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --user-storage   stages 1 and 2, then the user's own disks and the write map (user-storage.sh)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --uplinks        stages 1 and 2, then two uplinks and the reachability check (uplinks.sh)
#   bash tests/suites/lifecycle-uefi/run.sh <product> --trial-deadline stages 1 and 2, then trial boots failed past confirmS and one confirmed in time (trial-deadline.sh)
#
# The default suite runs the rollback outcome and the user's disks too, after the runtime boot and before the updates.
#
# --runtime-only is what ci.yml runs as a gate beside the product it has just
# built: the boot is the cheap half (about half a minute; the lab images it
# needs are the expensive half and they cache), while the update and fault
# stages are minutes. One boot answers the question a static image check
# cannot -- whether the thing starts -- and that is the question a rename of
# the boards went three days without anyone asking.
#
# The product names the board, the root, the kernel bundle, the lifecycle
# binary and the signing workspace (product-inputs.sh); the board's facts
# say which emulator the lab boots. Evidence is left under
# _out/file-runtime.*/ and the path is the last line printed.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
product=${1:?product name required}
runtime_only=""
core_sets=""
delta=""
factory_reset=""
extensions=""
extension_trials=""
owner_enrolment=""
rollback=""
user_storage=""
trial_deadline=""
uplinks=""
case "${2:-}" in
'') ;;
--runtime-only) runtime_only=1 ;;
--core-sets) core_sets=1 ;;
--delta) delta=1 ;;
--factory-reset) factory_reset=1 ;;
--extensions) extensions=1 ;;
--extension-trials) extension_trials=1 ;;
--owner-enrolment) owner_enrolment=1 ;;
--rollback) rollback=1 ;;
--user-storage) user_storage=1 ;;
--trial-deadline) trial_deadline=1 ;;
--uplinks) uplinks=1 ;;
*) echo "usage: bash tests/suites/lifecycle-uefi/run.sh <product> [--runtime-only|--core-sets|--delta|--factory-reset|--extensions|--extension-trials|--owner-enrolment|--rollback|--user-storage|--trial-deadline|--uplinks]" >&2; exit 1 ;;
esac
eval "$(bash tests/suites/lifecycle-uefi/product-inputs.sh "${product}")"
arch="$(sed -n 's/^MICA_ARCH=//p' "_out/boards/${BOARD}/board.env")"
bash tests/suites/signed-boot-lab/images.sh --lifecycle >/dev/null

echo "== 1. the acceptance disk (runtime-build.sh) =="
evidence="$(bash tests/suites/lifecycle-uefi/runtime-build.sh "${ROOT_IMAGE}" "${KERNEL_DIR}" "${CERT}" "${KEY}" "${RUNKIT}" "${BOARD}" "${CORES}" | tail -n1)"
[ -d "${evidence}/image" ] || { echo "error: runtime-build.sh left no evidence directory (${evidence})" >&2; exit 1; }
echo "evidence: ${evidence}"

echo "== 2. the runtime boot: full services, the writable namespace policy, an ordered shutdown =="
# The host's /dev/kvm, when it has one, goes to the lab container; boot.sh takes KVM where it can (its log says which).
kvm=(); [ -e /dev/kvm ] && kvm=(--device /dev/kvm)
timeout -k 10 400 docker run --rm --label ai-agent=true --network traefik "${kvm[@]}" -v "${evidence}:/w" \
    -v "$PWD/tests/suites/lifecycle-uefi:/harness:ro" ai-agent/mica-p2-lab \
    bash /harness/boot.sh image/disk.img writable 300 "${arch}" >"${evidence}/runtime.log" 2>&1 || true
tr -d '\r' <"${evidence}/runtime.log" | grep -a '^boot.sh: accel ' | sed -n '1p' | grep . || echo "boot.sh: accel unknown (no line in ${evidence}/runtime.log)"
grep -F FILE_AB_RUNTIME_PASS "${evidence}/runtime.log" >/dev/null || { echo "error: the runtime boot did not report FILE_AB_RUNTIME_PASS; see ${evidence}/runtime.log" >&2; exit 1; }
# The watchdog (runtime.sh): the runkit handed the device over with the timeout it logs, the init feeds the device it
# names, a product that names its watchdog gets that one, and a device other than watchdog0 stays fed 120 s; under
# OpenRC the feeder starts before DATA's grow and check.
handed="$(tr -d '\r' <"${evidence}/runtime.log" | grep -aoE 'mica-init: watchdog[0-9]+ handed over with a [0-9]+s timeout' | sed -n 1p || true)"
[ -n "${handed}" ] || { echo "error: the runkit logged no watchdog handover; see ${evidence}/runtime.log" >&2; exit 1; }
fed="$(tr -d '\r' <"${evidence}/runtime.log" | grep -aoE 'FILE_AB_WATCHDOG_FED_PASS: .*' | sed -n 1p || true)"
[ -n "${fed}" ] || { echo "error: the runtime boot did not report FILE_AB_WATCHDOG_FED_PASS; see ${evidence}/runtime.log" >&2; exit 1; }
handed_device="$(printf '%s' "${handed}" | sed -E 's/^mica-init: (watchdog[0-9]+) .*/\1/')"
case "${fed}" in "FILE_AB_WATCHDOG_FED_PASS: /dev/${handed_device} "*) ;; *) echo "error: the runkit handed over ${handed_device}, and the init feeds ${fed#FILE_AB_WATCHDOG_FED_PASS: }" >&2; exit 1 ;; esac
watchdog="$(bash bin/bun.sh src/cli.ts product "${product}" | sed -n 's/^WATCHDOG=//p' | tr -d '"')"
if [ -n "${watchdog}" ]; then
    case "${fed}" in *"(${watchdog})"*) ;; *) echo "error: ${product} names the watchdog '${watchdog}', and the init feeds ${fed#FILE_AB_WATCHDOG_FED_PASS: }" >&2; exit 1 ;; esac
fi
case "${fed}" in *" /dev/watchdog0 "*) ;; *)
    [ "${INIT}" != systemd ] || grep -F FILE_AB_NO_WATCHDOG_RESET_PASS "${evidence}/runtime.log" ||
        { echo "error: the runtime boot on ${fed#FILE_AB_WATCHDOG_FED_PASS: } did not stay up 120 s past the handover; see ${evidence}/runtime.log" >&2; exit 1; } ;;
esac
if [ "${INIT}" = openrc ]; then
    order="$(tr -d '\r' <"${evidence}/runtime.log" | grep -naE '^ \* (Starting mica-watchdog|Growing DATA|Checking the file systems)' | cut -d: -f1 | tr '\n' ' ' || true)"
    first="$(tr -d '\r' <"${evidence}/runtime.log" | grep -aE '^ \* (Starting mica-watchdog|Growing DATA|Checking the file systems)' | sed -n 1p || true)"
    case "${first}" in *'Starting mica-watchdog'*) ;; *) echo "error: under OpenRC the watchdog feeder does not start before DATA's grow and check (console lines ${order}); see ${evidence}/runtime.log" >&2; exit 1 ;; esac
fi
echo "PASS: ${handed#mica-init: }; ${fed#FILE_AB_WATCHDOG_FED_PASS: }"
if grep -q '^FEATURES=.*\bcontainers\b' "${evidence}/../tree/usr/lib/mica/product.conf"; then
    grep -F FILE_AB_CONTAINER_PASS "${evidence}/runtime.log" >/dev/null || { echo "error: the runtime boot did not report FILE_AB_CONTAINER_PASS; see ${evidence}/runtime.log" >&2; exit 1; }
    if grep -qx 'CONTAINER_ENGINE=docker' "${evidence}/../tree/usr/lib/mica/product.conf"; then
        echo "PASS: micad starts dockerd, a docker compose project is listed by micad, restarted, and stays stopped across a restart of dockerd"
    elif ! grep -q '^FEATURES=.*\bmicad\b' "${evidence}/../tree/usr/lib/mica/product.conf"; then
        echo "PASS: mica-containerd switched on by hand runs a project put with ctl up, restarts it, and runs it again after a restart of the supervisor"
    else
        echo "PASS: a declared container runs under mica-containerd, is restarted, and stays stopped across a restart of the supervisor"
    fi
fi
bash tests/suites/lifecycle-uefi/shutdown-check.sh "${evidence}/runtime.log" poweroff "${INIT}"
echo "PASS: runtime boot and ordered shutdown (${evidence}/runtime.log)"
if [ -n "${core_sets}" ]; then
    echo "== 3. core sets on the device (core-sets.sh) =="
    bash tests/suites/lifecycle-uefi/core-sets.sh "${evidence}" "${CERT}" "${KEY}" "${RUNKIT}" "${BOARD}" "${CORES}" >"${evidence}/core-sets.log" 2>&1 || { echo "error: core-sets.sh failed; see ${evidence}/core-sets.log" >&2; tail -n 40 "${evidence}/core-sets.log" >&2; exit 1; }
    grep -E '^(step |sets:|CORE_SETS_PASS)' "${evidence}/core-sets.log"
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, core sets)"
    printf '%s\n' "${evidence}"
    exit 0
fi
if [ -n "${delta}" ]; then
    echo "== 3. the next root fetched by delta (delta.sh) =="
    bash tests/suites/lifecycle-uefi/delta.sh "${evidence}" "${CERT}" "${KEY}" "${RUNKIT}" "${BOARD}" >"${evidence}/delta.log" 2>&1 || { echo "error: delta.sh failed; see ${evidence}/delta.log" >&2; tail -n 40 "${evidence}/delta.log" >&2; exit 1; }
    grep -E '^(objects lacked|fetched|DELTA_PASS)' "${evidence}/delta.log"
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, delta transfer)"
    printf '%s
' "${evidence}"
    exit 0
fi
if [ -n "${extensions}" ]; then
    echo "== 3. an owner CA enrolled and driver extensions installed (extensions.sh) =="
    bash tests/suites/lifecycle-uefi/extensions.sh "${evidence}" "${BOARD}" "${KERNEL_DIR}" >"${evidence}/extensions.log" 2>&1 || { echo "error: extensions.sh failed; see ${evidence}/extensions.log" >&2; tail -n 40 "${evidence}/extensions.log" >&2; exit 1; }
    grep -E '^(step |EXTENSIONS_PASS)' "${evidence}/extensions.log"
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, driver extensions)"
    printf '%s\n' "${evidence}"
    exit 0
fi
if [ -n "${owner_enrolment}" ]; then
    echo "== 3. owner certificates and driver extension archives (owner-enrolment.sh) =="
    bash tests/suites/lifecycle-uefi/owner-enrolment.sh "${evidence}" "${CERT}" "${KEY}" "${RUNKIT}" "${BOARD}" "${KERNEL_DIR}" >"${evidence}/owner-enrolment.log" 2>&1 || { echo "error: owner-enrolment.sh failed; see ${evidence}/owner-enrolment.log" >&2; tail -n 40 "${evidence}/owner-enrolment.log" >&2; exit 1; }
    grep -E '^(kernels: |step |OWNER_ENROLMENT_PASS)' "${evidence}/owner-enrolment.log"
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, owner enrolment)"
    printf '%s\n' "${evidence}"
    exit 0
fi
if [ -n "${extension_trials}" ]; then
    echo "== 3. driver extension changes on trial (extension-trials.sh) =="
    bash tests/suites/lifecycle-uefi/extension-trials.sh "${evidence}" "${CERT}" "${KEY}" "${RUNKIT}" "${BOARD}" "${KERNEL_DIR}" >"${evidence}/extension-trials.log" 2>&1 || { echo "error: extension-trials.sh failed; see ${evidence}/extension-trials.log" >&2; tail -n 40 "${evidence}/extension-trials.log" >&2; exit 1; }
    grep -E '^(kernels: |step |EXTENSION_TRIALS_PASS)' "${evidence}/extension-trials.log"
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, driver extension trials)"
    printf '%s\n' "${evidence}"
    exit 0
fi
if [ -n "${factory_reset}" ]; then
    echo "== 3. a factory reset staged and carried out (factory-reset.sh) =="
    bash tests/suites/lifecycle-uefi/factory-reset.sh "${evidence}" "${BOARD}" >"${evidence}/factory-reset.log" 2>&1 || { echo "error: factory-reset.sh failed; see ${evidence}/factory-reset.log" >&2; tail -n 40 "${evidence}/factory-reset.log" >&2; exit 1; }
    grep -E '^(step |FACTORY_RESET_PASS)' "${evidence}/factory-reset.log"
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, factory reset)"
    printf '%s\n' "${evidence}"
    exit 0
fi
if [ -n "${uplinks}" ]; then
    echo "== 3. two uplinks and the reachability check (uplinks.sh) =="
    bash tests/suites/lifecycle-uefi/uplinks.sh "${evidence}" "${BOARD}" >"${evidence}/uplinks.log" 2>&1 || { echo "error: uplinks.sh failed; see ${evidence}/uplinks.log" >&2; tail -n 40 "${evidence}/uplinks.log" >&2; exit 1; }
    grep -E '^(step |UPLINKS_PASS)' "${evidence}/uplinks.log"
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, two uplinks)"
    printf '%s\n' "${evidence}"
    exit 0
fi
if [ -n "${trial_deadline}" ]; then
    echo "== 3. trial boots and the confirm deadline (trial-deadline.sh) =="
    # The acceptance kernel's confirmS (acceptance-watchdog.ts): MICA_TEST_CONFIRM_S, else the product's, else core's.
    confirm="${MICA_TEST_CONFIRM_S:-$(bash bin/bun.sh src/cli.ts product "${product}" | sed -n 's/^WATCHDOG_CONFIRM_S=//p')}"
    bash tests/suites/lifecycle-uefi/trial-deadline.sh "${evidence}" "${BOARD}" "${confirm:-900}" "${INIT}" >"${evidence}/trial-deadline.log" 2>&1 || { echo "error: trial-deadline.sh failed; see ${evidence}/trial-deadline.log" >&2; tail -n 40 "${evidence}/trial-deadline.log" >&2; exit 1; }
    grep -E '^(step |TRIAL_DEADLINE_PASS)' "${evidence}/trial-deadline.log"
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, trial deadline)"
    printf '%s\n' "${evidence}"
    exit 0
fi
if [ -n "${user_storage}" ]; then
    echo "== 3. the user's own disks and the write map (user-storage.sh) =="
    bash tests/suites/lifecycle-uefi/user-storage.sh "${evidence}" "${BOARD}" "${product}" >"${evidence}/user-storage.log" 2>&1 || { echo "error: user-storage.sh failed; see ${evidence}/user-storage.log" >&2; tail -n 40 "${evidence}/user-storage.log" >&2; exit 1; }
    grep -E '^(step |write map|USER_STORAGE_PASS)' "${evidence}/user-storage.log"
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, the user's disks)"
    printf '%s\n' "${evidence}"
    exit 0
fi
if [ -n "${runtime_only}" ]; then
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build and runtime; updates and faults not run)"
    printf '%s\n' "${evidence}"
    exit 0
fi

echo "== 3. a rollback and its reported outcome (rollback-outcome.sh) =="
bash tests/suites/lifecycle-uefi/rollback-outcome.sh "${evidence}" "${BOARD}" "${INIT}" >"${evidence}/rollback-outcome.log" 2>&1 || { echo "error: rollback-outcome.sh failed; see ${evidence}/rollback-outcome.log" >&2; tail -n 40 "${evidence}/rollback-outcome.log" >&2; exit 1; }
grep -E '^(step |ROLLBACK_OUTCOME_PASS)' "${evidence}/rollback-outcome.log"
if [ -n "${rollback}" ]; then
    echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, rollback outcome)"
    printf '%s\n' "${evidence}"
    exit 0
fi
echo "== 3. the user's own disks and the write map (user-storage.sh) =="
bash tests/suites/lifecycle-uefi/user-storage.sh "${evidence}" "${BOARD}" "${product}" >"${evidence}/user-storage.log" 2>&1 || { echo "error: user-storage.sh failed; see ${evidence}/user-storage.log" >&2; tail -n 40 "${evidence}/user-storage.log" >&2; exit 1; }
grep -E '^(step |USER_STORAGE_PASS)' "${evidence}/user-storage.log"

echo "== 3. component updates over a fresh copy (updates.sh) =="
bash tests/suites/lifecycle-uefi/updates.sh "${evidence}" "${CERT}" "${KEY}" "${RUNKIT}" "${BOARD}" >"${evidence}/updates.log" 2>&1 || { echo "error: updates.sh failed; see ${evidence}/updates.log" >&2; tail -n 20 "${evidence}/updates.log" >&2; exit 1; }
echo "PASS: updates (${evidence}/updates.log)"

echo "== 4. faults over fresh copies (faults.sh, inside the lab) =="
timeout -k 10 1200 docker run --rm --label ai-agent=true --network traefik -v "${evidence}:/w" \
    -v "$PWD/tests/suites/lifecycle-uefi:/lab:ro" ai-agent/mica-p2-lab \
    bash /lab/faults.sh "${arch}" >"${evidence}/faults.log" 2>&1 || { echo "error: faults.sh failed; see ${evidence}/faults.log" >&2; tail -n 20 "${evidence}/faults.log" >&2; exit 1; }
echo "PASS: faults (${evidence}/faults.log)"

echo "RESULT: PASS (lifecycle-uefi on ${product}: build, runtime, rollback outcome, the user's disks, updates, faults)"
printf '%s\n' "${evidence}"
