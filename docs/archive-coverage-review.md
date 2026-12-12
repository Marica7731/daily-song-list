# Bounded historical archive coverage review

This is a read-only classifier for an existing ordered channel-intake batch, not a crawler, search client, publisher, or channel-completion gate.

```sh
node classify-archive-coverage.js input.json
cd repo-layout && node --test test/archive-coverage.test.mjs
```

Inputs use `schemaVersion: 1`, full `nativeCommit` and `publicCommit` SHAs, explicit `publicManifestVerified: true` after manifest/readback verification, and 1–500 entries in `catalogue`. Each entry must carry immutable `channelId` and `videoId`, `catalogue` (reviewed `karaoke`, `non-karaoke` or `unknown`), `native` (`checked: true` and explicit `positive`, `processed`, `queued`, `retry` booleans), and `public.status` (`present`, `absent` or `unknown`). Positive native and present public records each require their independently observed owner `channelId`. Public observations also require `source: "published-source-entity"`, the exact queried `videoId`, and `httpStatus` 200 (present) or 404 (absent). Do not infer an owner by display name or copy it from the request into a lookup result.

- Derive `native.positive` from auditable positive source records (signed day shard or imported reviewed setlist), not from `processedVideoIds` alone. Read the base at the exact verified Pages deploy commit. A newer main revision versus an older Pages revision yields `publication-unverified`, not a gap.
- Mark public absent only for an exact entity lookup on an independently verified healthy complete release; transport failures, access walls, and incomplete checks are `unknown`, not absent. The classifier never accesses YouTube.
- Preserve catalogue holds (`access`, `no-song`, `unverified`); do not turn access errors into a no-song decision. Unknown catalogue status requires human/AI evidence before reviewing an import. Pending and native retry are not missing-intake work.
- Optional `track` allows one exact, context-checked occurrence per video: `title`, `verifiedStart`, `nativePresent`, `publishedPresent`, `searchPresent`. Each flag is an observed boolean or null for unknown. Caller must distinguish repeated performances/medleys when matching track/source/timestamp: a title string alone is not sufficient evidence.
- Report `absent-from-intake` as “not represented in the observed intake state,” not as proof no historical attempt was made. Route positive, verified timestamped sets through the existing reviewed native import and published-source/readback gates. Never edit source shards/state directly, enqueue speculative bulk records, or mark the entire channel complete based on a bounded catalogue.

## Existing ordered cycle

1. Make a bounded list from the canonical channel catalogue; include only exact IDs and separately record access/no-song outcomes.
2. Verify deployed manifest against its actual commit, then independently read native positives from original signed day shards/imports and queue/retry/processed memberships at the same commit. Join exact published source entities for that release, not search results.
3. Run the classifier. Only confirmed `absent-from-intake` rows enter scoped timed-setlist review; positively verified track-level gaps get their own review. Use the existing import writer and Pages gates after verification. Outcomes such as `publication-unverified` and `catalogue-hold` are not blank setlists or successful coverage.

`example.json` is synthetic (not a live receipt). For repository integration, copy the two files under `repo-layout/` into the same relative locations. Run `node --test test/archive-coverage.test.mjs` for the focused test; normal `npm test` (and existing `npm run check`) discovers it automatically.
