#!/usr/bin/env bash
set -Eeuo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
root="$(mktemp -d "${DSL_SYNTHETIC_GIT_ROOT:-/tmp}/synthetic-stage-runner.XXXXXXXX")"
export RUNNER_TEMP="$root" GITHUB_ENV="$root/env" STATIC_COVERAGE_RECEIPT="$root/receipt.json" GITHUB_REPOSITORY='fake/local-only'
: > "$GITHUB_ENV"
source "$here/scripts/static/coverage-stage-runner.sh"
stage() { local expected="$1"; printf '%s' "$expected" > "$STATIC_COVERAGE_RECEIPT"; echo "STATIC_COVERAGE_SEALED stage=$expected sha256=$(sha256sum "$STATIC_COVERAGE_RECEIPT" | cut -d ' ' -f1)"; }
run_coverage_stage collector-staged stage collector-staged
first="$STATIC_COVERAGE_PRIOR_RECEIPT_SHA256"
run_coverage_stage collector-final stage collector-final
[[ "$first" != "$STATIC_COVERAGE_PRIOR_RECEIPT_SHA256" ]]
run_coverage_diagnostic true
negative() { if "$@"; then echo 'unexpected pass' >&2; exit 1; fi; }
negative run_coverage_stage collector-final false
negative run_coverage_stage collector-final true
negative run_coverage_stage collector-final stage repair-advisory
duplicate() { stage collector-final; stage collector-final; }
negative run_coverage_stage collector-final duplicate
wrongbytes() { stage collector-final; printf 'drift' > "$STATIC_COVERAGE_RECEIPT"; }
negative run_coverage_stage collector-final wrongbytes
# Re-establish a synthetic valid receipt for diagnostic drift fixture.
run_coverage_stage collector-final stage collector-final
diagnostic_drift() { printf 'drift' > "$STATIC_COVERAGE_RECEIPT"; }
negative run_coverage_diagnostic diagnostic_drift
# Stub only: no gh provider called, preserve exit semantics.
check_guard() (
  source "$here/scripts/static/coverage-writer-queue.sh"
  gh() { case "${MODE}" in clear) echo 0;; queued) echo 1;; unknown) return 1;; esac; }
  guard_writer_continuation
  echo 'WOULD_CONTINUE'
)
MODE=clear; [[ "$(check_guard)" == WOULD_CONTINUE ]]
MODE=queued; [[ "$(check_guard)" == STATIC_WRITER_CONTINUATION_YIELD* ]]
MODE=unknown; if check_guard; then exit 1; else [[ "$?" == 75 ]]; fi
printf 'PASS synthetic stage 3 positive, 6 negative; pending guard 3 cases\n'
