# Sourced by existing writer workflows. Stage receipt digest must be emitted by the successful stage.
run_coverage_stage() {
  local expected="$1"; shift
  local stage_log line actual_sha
  [[ "$expected" == collector-staged || "$expected" == repair-advisory || "$expected" == collector-final ]] || return 75
  [[ -n "${RUNNER_TEMP:-}" && -d "$RUNNER_TEMP" && -n "${STATIC_COVERAGE_RECEIPT:-}" && -n "${GITHUB_ENV:-}" ]] || return 75
  stage_log="$(mktemp "$RUNNER_TEMP/dsl-coverage-stage.XXXXXXXX")" || return 75
  # Do not accept a stage failure or reuse an old receipt even if partial bytes were written.
  if ! ( set -o pipefail; "$@" 2>&1 | tee "$stage_log" ); then
    echo "STATIC_COVERAGE_STAGE_FAILED stage=$expected" >&2
    return 75
  fi
  local -a lines
  mapfile -t lines < <(grep '^STATIC_COVERAGE_SEALED ' "$stage_log" || true)
  if (( ${#lines[@]} != 1 )); then echo "STATIC_COVERAGE_SEAL_COUNT_INVALID stage=$expected" >&2; return 75; fi
  line="${lines[0]}"
  if [[ ! "$line" =~ ^STATIC_COVERAGE_SEALED\ stage=([a-z-]+)\ sha256=([0-9a-f]{64})$ || "${BASH_REMATCH[1]}" != "$expected" ]]; then
    echo "STATIC_COVERAGE_SEAL_LINE_INVALID stage=$expected" >&2; return 75
  fi
  actual_sha="${BASH_REMATCH[2]}"
  [[ -f "$STATIC_COVERAGE_RECEIPT" && ! -L "$STATIC_COVERAGE_RECEIPT" ]] || return 75
  [[ "$(sha256sum -- "$STATIC_COVERAGE_RECEIPT" | cut -d ' ' -f 1)" == "$actual_sha" ]] || { echo 'STATIC_COVERAGE_SEAL_BYTES_DRIFT' >&2; return 75; }
  export STATIC_COVERAGE_PRIOR_RECEIPT_SHA256="$actual_sha"
  printf 'STATIC_COVERAGE_PRIOR_RECEIPT_SHA256=%s\n' "$actual_sha" >> "$GITHUB_ENV" || return 75
  echo "STATIC_COVERAGE_STAGE_VERIFIED stage=$expected sha256=$actual_sha"
}
run_coverage_diagnostic() {
  [[ "${STATIC_COVERAGE_PRIOR_RECEIPT_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] || return 75
  local before after
  before="$(sha256sum -- "$STATIC_COVERAGE_RECEIPT" | cut -d ' ' -f 1)" || return 75
  [[ "$before" == "$STATIC_COVERAGE_PRIOR_RECEIPT_SHA256" ]] || return 75
  STATIC_COVERAGE_REPAIR_DIAGNOSTIC_ONLY=1 STATIC_REPAIR_SEED_LIMIT=0 "$@" || return 75
  after="$(sha256sum -- "$STATIC_COVERAGE_RECEIPT" | cut -d ' ' -f 1)" || return 75
  [[ "$before" == "$after" ]] || { echo 'STATIC_COVERAGE_DIAGNOSTIC_RECEIPT_DRIFT' >&2; return 75; }
}
