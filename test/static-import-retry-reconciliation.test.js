"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { readChannelSetlistImports, collectPublishedVideoIds, reconcileImportedCoverage } = require("../scripts/static/channel-setlist-imports");
const { inspectionEligibility } = require("../scripts/static/no-song-retry");
const NOW = new Date("2026-12-27T00:00:00Z");
const IDs = {
  positive: "AAAAAAAAAAA",
  noSong: "BBBBBBBBBBB",
  cooling: "CCCCCCCCCCC",
  native: "DDDDDDDDDDD",
  overlap: "EEEEEEEEEEE",
  old: "FFFFFFFFFFF",
  missing: "GGGGGGGGGGG",
};
const video = (videoId) => ({ videoId, title: "setlist", channelName: "creator", songs: [{ title: "Test title", seconds: 12 }] });
function payload(positive, empty) {
  return {
    schemaVersion: 1, kind: "channel-setlists",
    summary: { candidateCount: positive.length + empty.length, inspectedCount: positive.length + empty.length,
      setlistVideoCount: positive.length, auditCount: positive.length + empty.length, occurrenceCount: positive.length,
      noSongCount: empty.length, failedCount: 0, allCandidatesAccounted: true },
    videos: positive.map(video),
    audits: [...positive.map(videoId => ({ videoId, selectedSongCount: 1, result: "selected" })),
      ...empty.map(videoId => ({ videoId, selectedSongCount: 0, result: "no_usable_song_source" }))],
  };
}
function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "static-import-retry-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "data/static/v1");
  fs.mkdirSync(path.join(root, "imports"), { recursive: true });
  fs.mkdirSync(path.join(root, "days"), { recursive: true });
  const write = (relative, data) => fs.writeFileSync(path.join(root, relative), JSON.stringify(data));
  write("imports/a.json", payload([IDs.positive], [IDs.noSong, IDs.cooling, IDs.native, IDs.overlap, IDs.missing]));
  write("imports/b.json", payload([IDs.overlap], []));
  write("days/2026-12-26.json", { videos: [video(IDs.native)] });
  const state = {
    noSongAttemptsSchema: 2, processedVideoIds: [IDs.positive, IDs.noSong, IDs.cooling, IDs.native, IDs.old],
    queue: [IDs.positive, IDs.noSong, IDs.cooling, IDs.overlap].map(videoId => ({ videoId, sourceGroup: "static_repair" })),
    noSongAttempts: {
      [IDs.positive]: { attempts: 3 },
      [IDs.noSong]: { attempts: 1, firstSeenAt: "2026-12-24T00:00:00Z", lastAttemptAt: "2026-12-25T00:00:00Z", lastResult: "no_usable_song_source" },
      [IDs.cooling]: { attempts: 4, lastAttemptAt: NOW.toISOString() },
      [IDs.overlap]: { attempts: 3 },
    },
  };
  write("state.json", state);
  return { root, state, write };
}
test("import reconciliation retires only positive coverage; empty audit stays queued or due", t => {
  const { root, state } = fixture(t);
  const imports = readChannelSetlistImports(root);
  const coverage = collectPublishedVideoIds(root, { includePositiveIds: true });
  const beforeDue = structuredClone(state.noSongAttempts[IDs.noSong]);
  const beforeCooling = structuredClone(state.noSongAttempts[IDs.cooling]);
  const applied = reconcileImportedCoverage(state, imports, coverage, NOW);
  assert.equal(applied.changed, true);
  assert.deepEqual([...applied.importedVideoIds].sort(), [IDs.positive, IDs.overlap]);
  assert.deepEqual(state.queue.map(x => x.videoId), [IDs.noSong, IDs.cooling]);
  assert.deepEqual(state.processedVideoIds, [IDs.positive, IDs.native, IDs.overlap, IDs.old]);
  assert.deepEqual(state.noSongAttempts[IDs.noSong], beforeDue);
  assert.deepEqual(state.noSongAttempts[IDs.cooling], beforeCooling);
  assert.equal(state.noSongAttempts[IDs.missing].attempts, 0);
  assert.equal(state.noSongAttempts[IDs.positive], undefined);
  assert.equal(state.noSongAttempts[IDs.overlap], undefined);
  assert.equal(state.noSongAttempts[IDs.native], undefined);
  const eligibility = inspectionEligibility(state, NOW.getTime());
  assert.deepEqual(eligibility.readyQueue.map(x => x.videoId), [IDs.noSong]);
  assert.equal(eligibility.unqueuedDue, 1);
  const frozen = structuredClone(state);
  assert.equal(reconcileImportedCoverage(state, imports, coverage, new Date("2026-12-28")).changed, false);
  assert.deepEqual(state, frozen);
});
test("actual static:repair entry skips imported positives and seeds due audit-only item", t => {
  const { root } = fixture(t);
  const bytes = fs.readFileSync(path.join(root, "days/2026-12-26.json"));
  const rawImport = fs.readFileSync(path.join(root, "imports/a.json"));
  const run = () => execFileSync(process.execPath, [path.resolve(__dirname, "../scripts/static/repair-dropped.js")], {
    encoding: "utf8", timeout: 10000, env: { ...process.env, STATIC_DATA_ROOT: root,
      STATIC_NOW: NOW.toISOString(), STATIC_REPAIR_SEED_LIMIT: "60", STATIC_REPAIR_QUEUE_CAP: "240" },
  });
  assert.match(run(), /seeded=2/);
  const state = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
  const ledger = JSON.parse(fs.readFileSync(path.join(root, "recovery/dropped-videos.json"), "utf8"));
  assert.deepEqual(new Set(state.queue.map(x => x.videoId)), new Set([IDs.noSong, IDs.cooling, IDs.old, IDs.missing]));
  assert.ok(!ledger.dropped.some(x => x.videoId === IDs.positive || x.videoId === IDs.overlap || x.videoId === IDs.native));
  assert.equal(ledger.dropped.find(x => x.videoId === IDs.missing).retryDue, true);
  assert.equal(ledger.dropped.find(x => x.videoId === IDs.cooling).retryDue, false);
  assert.match(run(), /seeded=0/);
  const after = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf8"));
  assert.deepEqual(after, state);
  assert.deepEqual(fs.readFileSync(path.join(root, "days/2026-12-26.json")), bytes);
  assert.deepEqual(fs.readFileSync(path.join(root, "imports/a.json")), rawImport);
});
test("unreadable native coverage cannot erase legacy processed video from negative audit", t => {
  const { root, state } = fixture(t);
  fs.writeFileSync(path.join(root, "days/2026-12-27.json"), "{");
  const coverage = collectPublishedVideoIds(root, { includePositiveIds: true });
  assert.equal(coverage.unreadable.length, 1);
  reconcileImportedCoverage(state, readChannelSetlistImports(root), coverage, NOW);
  assert.ok(state.processedVideoIds.includes(IDs.noSong));
  assert.equal(state.noSongAttempts[IDs.missing], undefined);
  assert.equal(state.noSongAttempts[IDs.positive], undefined);
});

test("an empty native legacy row does not turn an empty import into positive coverage", t => {
  const { root, state, write } = fixture(t);
  write("days/2026-12-27.json", { videos: [{ videoId: IDs.noSong, title: "Empty legacy", channelName: "creator", songs: [] }] });
  const coverage = collectPublishedVideoIds(root, { includePositiveIds: true });
  assert.equal(coverage.ids.has(IDs.noSong), true);
  assert.equal(coverage.positiveIds.has(IDs.noSong), false);
  reconcileImportedCoverage(state, readChannelSetlistImports(root), coverage, NOW);
  assert.equal(state.processedVideoIds.includes(IDs.noSong), false);
  assert.equal(state.noSongAttempts[IDs.noSong].attempts, 1);
});
