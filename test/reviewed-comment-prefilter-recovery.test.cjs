const test = require("node:test");
const assert = require("node:assert/strict");
const { validateCurationOverrides } = require("../scripts/curation");
const hash = "870aa0a5beccc4af7ee2670f0a28a4597622213c32e863930065fc540a09a3a7";
const id = "XOOKbRvdMLE";
const sourceId = "UgyL4llvOAsGbQB8FdJ4AaABAg";
const sourceHash = "aefae73c32ac56207639d843e1e7e542b02379f05a823bf9c1c890e4573cf8d4";
const record = {
  action: "replace_entry",
  videoId: id,
  occurrenceId: `${id}:${sourceId}:2414:${hash.slice(0, 16)}`,
  seconds: 2414,
  sourceId,
  sourceHash,
  rawHash: hash,
  replacement: { title: "努努-ゆめゆめ-", artist: "ONE OK ROCK" },
  reviewedStaticPrefilterRecovery: true,
  reviewedAt: "2026-12-07T13:06:00Z",
  reviewedBy: "dot",
  reason: "Reviewed exact original comment occurrence misclassified by date fragment",
};
const errors = (r) => validateCurationOverrides({ schemaVersion: 1, records: [r] }).errors;
test("reviewed historic comment selectors still pin exact source, time and raw fingerprint", () => {
  assert.deepEqual(errors(record), []);
  for (const change of [
    { sourceId: "UgyWrongSourceAlternateID" },
    { rawHash: "0".repeat(64) },
    { seconds: 2415 },
    { videoId: "zzzzzzzzzzz" },
    { reviewedAt: "" },
    { occurrenceId: record.occurrenceId.replace(/:[a-f0-9]{16}$/u, ":0000000000000000") },
    { replacement: { ...record.replacement, seconds: 2414 } },
  ]) assert(errors({ ...record, ...change }).length);
});
test("indexed selectors and creator-reviewed import selectors retain compatibility", () => {
  assert.deepEqual(errors({ ...record, occurrenceId: id + ":8:2414" }), []);
  assert.deepEqual(errors({ ...record, occurrenceId: id + ":2414:8", sourceId: "creator-description:" + id + ":" + sourceHash.slice(0, 16) }), []);
});
