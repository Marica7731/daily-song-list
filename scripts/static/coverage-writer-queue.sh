# Same concurrency group supports only one pending run. Do not knowingly replace a pending writer.
# This is advisory; an external dispatch can still race; exact parent CAS protects published bytes.
guard_writer_continuation() {
  local workflow pending
  for workflow in static-update.yml static-repair-dropped.yml static-recover-history.yml import-static.yml discover-vtuber-streams.yml heartbeat-dirty-data.yml import-main-no-history.yml; do
    if ! pending="$(gh run list --repo "$GITHUB_REPOSITORY" --workflow "$workflow" --limit 20 --json status --jq '[.[] | select(.status == "requested" or .status == "queued" or .status == "waiting" or .status == "pending")] | length')" || [[ ! "$pending" =~ ^[0-9]+$ ]]; then
      echo "STATIC_WRITER_CONTINUATION_UNKNOWN workflow=$workflow" >&2; exit 75
    fi
    if (( pending > 0 )); then echo "STATIC_WRITER_CONTINUATION_YIELD workflow=$workflow pending=$pending"; exit 0; fi
  done
}
