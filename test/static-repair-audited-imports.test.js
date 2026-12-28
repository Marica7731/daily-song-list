"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("native seeder skips selected and zero-song audited imports but retains unrelated repair and the ledger", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsl-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "data", "static", "v1");
  const selected = "selected001", zero = "zero_song01", legacy = "legacy00001";
  const write = (name, value) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  const read = (name) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  write("state.json", { processedVideoIds: [selected, zero, legacy], queue: [],
    noSongAttemptsSchema: 2, noSongAttempts: {} });
  write("imports/synthetic.json", {
    schemaVersion: 1, kind: "channel-setlists",
    summary: { candidateCount: 2, inspectedCount: 2, setlistVideoCount: 1, auditCount: 2,
      occurrenceCount: 1, noSongCount: 1, failedCount: 0, allCandidatesAccounted: true },
    videos: [{ videoId: selected, songs: [{ seconds: 12 }] }],
    audits: [{ videoId: selected, result: "selected", selectedSongCount: 1 },
      { videoId: zero, result: "no_song", selectedSongCount: 0 }],
  });
  write("recovery/priority-ids.json", [selected, zero, legacy]);
  const result = spawnSync(process.execPath, [path.join(__dirname, "../scripts/static/repair-dropped.js")], {
    env: { ...process.env, STATIC_DATA_ROOT: root, STATIC_REPAIR_SEED_LIMIT: "60",
      STATIC_REPAIR_QUEUE_CAP: "60", STATIC_NOW: "2026-12-28T00:00:00Z" }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(read("state.json").queue.map((e) => e.videoId), [legacy]);
  assert.deepEqual(read("recovery/priority-ids.json"), [selected, zero, legacy]);
  assert.deepEqual(read("recovery/dropped-videos.json").dropped.map((e) => e.videoId).sort(),
    [selected, zero, legacy].sort());
  assert.match(result.stdout, /auditedRetryDue=2/u);
});

test("post-pass reseed does not push a 463-item ordinary queue over 500", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsl-repair-two-pass-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "data", "static", "v1");
  const selected = Array.from({ length: 42 }, (_, i) => "selected" + String(i).padStart(3, "0"));
  const zero = Array.from({ length: 18 }, (_, i) => "zerosong" + String(i).padStart(3, "0"));
  const ids = [...selected, ...zero];
  const legacy = "legacy00001";
  const ordinary = Array.from({ length: 463 }, (_, i) => ({ videoId: "ordinary" + String(i).padStart(3,"0") }));
  const write = (name, data) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  };
  const read = (name) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  write("state.json", { processedVideoIds: [...ids, legacy], queue: ordinary,
    noSongAttemptsSchema: 2, noSongAttempts: {} });
  write("imports/synthetic.json", {
    schemaVersion: 1, kind: "channel-setlists",
    summary: { candidateCount: 60, inspectedCount: 60, setlistVideoCount: 42, auditCount: 60,
      occurrenceCount: 42, noSongCount: 18, failedCount: 0, allCandidatesAccounted: true },
    videos: selected.map(videoId => ({ videoId, songs: [{ seconds: 12 }] })),
    audits: ids.map((videoId, i) => ({ videoId, result: i < 42 ? "selected" : "no_song",
      selectedSongCount: i < 42 ? 1 : 0 })),
  });
  const run = () => {
    const result = spawnSync(process.execPath, [path.join(__dirname, "../scripts/static/repair-dropped.js")], {
      env: { ...process.env, STATIC_DATA_ROOT: root, STATIC_REPAIR_SEED_LIMIT: "60",
        STATIC_REPAIR_QUEUE_CAP: "60", STATIC_NOW: "2026-12-28T00:00:00Z" }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return read("state.json");
  };
  const first = run();
  // Model the collector queue projection with the exact shared validated import set.
  const { readChannelSetlistImports, auditedChannelVideoIds } = require("../scripts/static/channel-setlist-imports");
  const audited = auditedChannelVideoIds(readChannelSetlistImports(root));
  const reconciled = first.queue.filter(e => !audited.has(e.videoId));
  assert.deepEqual(reconciled.map(e => e.videoId), [legacy, ...ordinary.map(e => e.videoId)]);
  write("state.json", { ...first, queue: reconciled });
  assert.deepEqual(run().queue.map(e => e.videoId), reconciled.map(e => e.videoId));
  assert.equal(read("state.json").queue.length, 464);
  assert.equal(read("recovery/dropped-videos.json").dropped.length, 61);
});

test("ordinary drain and repair handoff keep legitimate backlog on either side of 500", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsl-repair-handoff-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "data", "static", "v1");
  const make = (p, n) => Array.from({ length: n }, (_, i) => p + String(i).padStart(3, "0"));
  const selected = make("selected", 42);
  const zero = make("zerosong", 18);
  const audited = [...selected, ...zero];
  const ordinary = make("ordinary", 473);
  const newWork = make("arrivals", 43);
  const legacy = "legacy00001";
  const write = (name, data) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  };
  const read = (name) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
  write("state.json", { processedVideoIds: [...audited, legacy],
    queue: ordinary.map(videoId => ({ videoId })), noSongAttemptsSchema: 2, noSongAttempts: {} });
  write("imports/synthetic.json", { schemaVersion: 1, kind: "channel-setlists",
    summary: { candidateCount: 60, inspectedCount: 60, setlistVideoCount: 42, auditCount: 60,
      occurrenceCount: 42, noSongCount: 18, failedCount: 0, allCandidatesAccounted: true },
    videos: selected.map(videoId => ({ videoId, songs: [{ seconds: 12 }] })),
    audits: audited.map((videoId, i) => ({ videoId, result: i < 42 ? "selected" : "no_song",
      selectedSongCount: i < 42 ? 1 : 0 })),
  });
  const repair = () => {
    const result = spawnSync(process.execPath, [path.join(__dirname, "../scripts/static/repair-dropped.js")],
      { env: { ...process.env, STATIC_DATA_ROOT: root, STATIC_REPAIR_SEED_LIMIT: "60",
        STATIC_REPAIR_QUEUE_CAP: "60", STATIC_NOW: "2026-12-28T02:18:00Z" }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return read("state.json");
  };
  const first = repair();
  assert.deepEqual(first.queue.map(e => e.videoId), [legacy, ...ordinary]);
  // Model the ordinary-source arrivals and the next native drain; exercise the real
  // repair CLI at each handoff without contacting any provider.
  write("state.json", { ...first, queue: [...first.queue, ...newWork.map(videoId => ({ videoId }))] });
  const afterArrival = repair();
  assert.equal(afterArrival.queue.length, 517);
  assert.ok(afterArrival.queue.length > 500);
  const drained = afterArrival.queue.filter(e => !ordinary.slice(0, 120).includes(e.videoId));
  write("state.json", { ...afterArrival, queue: drained });
  const afterDrain = repair();
  assert.deepEqual(afterDrain.queue.map(e => e.videoId), [legacy, ...ordinary.slice(120), ...newWork]);
  assert.equal(afterDrain.queue.length, 397);
  assert.equal(read("recovery/dropped-videos.json").dropped.length, 61);
});
