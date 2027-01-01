"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawnSync } = require("node:child_process");
const { buildStaticSite } = require("../scripts/static/collect-and-build");
const { indexReviewedSourceClocks, bindReviewedSourceClocks, projectReviewedSourceClocks,
  rawClockKey, isValidClockProjection } = require("../scripts/static/reviewed-source-clocks");

const fixture = require("./fixtures/reviewed-source-clocks-20270101.json");
const index = indexReviewedSourceClocks();
const fixtureVideos = fixture.videos;
const get = (id) => fixtureVideos.find((v) => v.videoId === id);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

test("exact pinned selectors, later metadata changes, duplicates, known positive and true zero", () => {
  const raw = JSON.stringify(fixtureVideos);
  const bounds = fixtureVideos.map((v) => bindReviewedSourceClocks(v, index));
  assert.equal(bounds.reduce((n, b) => n + b.size, 0), 75);
  assert.equal(fixtureVideos.filter((v) => index.has(v.videoId)).reduce((n, v) => n + v.songs.filter((s) => s.seconds > 0).length, 0), 40);
  for (const [i, v] of fixtureVideos.entries()) {
    const out = projectReviewedSourceClocks(v, bounds[i]);
    assert.equal(out.songs.length, v.songs.length);
    assert.deepEqual(out.songs.filter((s) => s.seconds > 0), v.songs.filter((s) => s.seconds > 0));
    if (!index.has(v.videoId)) assert.equal(out, v);
    for (const row of out.songs.filter((s) => s.clockStatus)) assert.ok(isValidClockProjection(row, { source: true }));
  }
  const v = get("hcC9cnQ8UXo"), first = v.songs[0], b = bindReviewedSourceClocks(v, index);
  const renamed = { ...first, title: "canonicalized metadata", artist: "canonicalized metadata" };
  assert.equal(projectReviewedSourceClocks({ ...v, songs: [renamed] }, b).songs[0].clockStatus, "unresolved");
  const corrected = { ...first, seconds: 10000, time: "2:46:40" };
  assert.deepEqual(projectReviewedSourceClocks({ ...v, songs: [corrected] }, b).songs[0], corrected);
  const changed = { ...first, raw: first.raw + " edited" };
  assert.equal(projectReviewedSourceClocks({ ...v, songs: [changed] }, b).songs[0], changed);
  assert.equal(bindReviewedSourceClocks({ ...v, songs: [...v.songs, first] }, index).size, b.size - 1);
  assert.equal(bindReviewedSourceClocks({ ...v, songs: [{...first, title: "different source metadata"}] }, index).size, 0);
  assert.equal(JSON.stringify(fixtureVideos), raw);
});

test("real native static rebuild preserves counts and raw bytes; projects only surviving exact rows", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reviewed-source-clock-"));
  const root = path.join(tmp, "data/static/v1");
  try {
    fs.mkdirSync(path.join(root, "days"), { recursive: true });
    const shard = path.join(root, "days/2026-12-31.json");
    const statePath = path.join(root, "state.json");
    const state = { continuityStart: "2026-12-01", historyGaps: [], queue: [],
      processedVideoIds: fixtureVideos.map((v) => v.videoId), sourceCoverage: { status: "success" } };
    fs.writeFileSync(shard, JSON.stringify({ schemaVersion: 1, day: "2026-12-31", videos: fixtureVideos }));
    fs.writeFileSync(statePath, JSON.stringify(state));
    const beforeRaw = fs.readFileSync(shard), beforeState = fs.readFileSync(statePath);
    const now = new Date("2027-01-01T02:40:00Z");
    const options = { channelSetlistImports: [] };
    const baseline = buildStaticSite(root, state, now, { ...options, reviewedSourceClockIndex: new Map() });
    const baselineSources = new Map();
    for (const v of fixtureVideos) {
      const file = path.join(root, "sources", v.videoId.slice(0, 2), v.videoId + ".json");
      if (fs.existsSync(file)) baselineSources.set(v.videoId, read(file));
    }
    const after = buildStaticSite(root, state, now, options);
    assert.deepEqual(after, baseline);
    assert.deepEqual(fs.readFileSync(shard), beforeRaw);
    assert.deepEqual(fs.readFileSync(statePath), beforeState);

    let expected = 0, actual = 0;
    for (const [id, original] of baselineSources) {
      const out = read(path.join(root, "sources", id.slice(0, 2), id + ".json"));
      const bindings = bindReviewedSourceClocks(get(id), index);
      const targetKeys = new Map();
      for (const s of original.songs) {
        const key = rawClockKey(id, s);
        if (bindings.has(key)) targetKeys.set(key, (targetKeys.get(key) || 0) + 1);
      }
      assert.equal(out.songs.length, original.songs.length);
      for (const [i, s] of original.songs.entries()) {
        const row = out.songs[i], key = rawClockKey(id, s);
        const target = s.seconds === 0 && bindings.has(key) && targetKeys.get(key) === 1;
        if (target) {
          expected++;
          assert.deepEqual(row, { ...s, sourceSeconds: 0, seconds: null, time: "", clockStatus: "unresolved" });
        } else assert.deepEqual(row, s);
        if (row.clockStatus === "unresolved") actual++;
      }
    }
    assert.equal(actual, expected);
    assert.ok(actual > 0, "fixture must exercise surviving unresolved rows");
    for (const type of ["songs", "artists", "vtubers"]) {
      const dir = path.join(root, "entities", type);
      let pending = 0;
      for (const file of fs.readdirSync(dir)) {
        const entity = read(path.join(dir, file));
        for (const row of [...entity.occurrences, ...entity.sourcesPreview]) {
          assert.ok(isValidClockProjection(row));
          if (row.clockStatus === "unresolved") pending++;
        }
      }
      assert.ok(pending > 0, "missing projected entity rows for " + type);
    }
    const validator = spawnSync(process.execPath, [path.join(__dirname, "../scripts/static/validate-static.js")], {
      env: { ...process.env, STATIC_DATA_ROOT: root }, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(validator.status, 0, validator.stderr);
    assert.match(validator.stdout, /STATIC_DATA_OK/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("actual static browser helpers retain correct positive and zero links and separate unknown clocks", () => {
  const vm = require("node:vm");
  const js = fs.readFileSync(path.join(__dirname, "../assets/static-app.js"), "utf8");
  const helpers = js.slice(js.indexOf("function isClockUnresolved("), js.indexOf("\nfunction ", js.indexOf("function watchUrl("))) + "\n" +
    js.split("\n").filter(line=>line.startsWith("function escapeText(") || line.startsWith("function escapeAttr(")).join("\n");
  const context = vm.createContext({}); vm.runInContext(helpers + "\nthis.ui = {sourceDetailHtml, watchUrl, clockText};", context);
  const { sourceDetailHtml, watchUrl, clockText } = context.ui;
  const base={videoId:"jNONtMCTmXg",watchUrl:"https://www.youtube.com/watch?v=jNONtMCTmXg&ref=test",songs:[{title:"zero",time:"00:00",seconds:0},{title:"known",time:"2:05",seconds:125}]};
  const unchanged=sourceDetailHtml(base);
  assert.match(unchanged,/href="https:\/\/www\.youtube\.com\/watch\?v=jNONtMCTmXg&amp;ref=test"[^>]*>00:00 · zero<\/a>/);
  assert.match(unchanged,/ref=test&amp;t=125s"[^>]*>2:05 · known<\/a>/);
  assert.doesNotMatch(unchanged,/时间待核实|打开视频/);
  const uncertain={title:"unknown",time:"",seconds:null,clockStatus:"unresolved"};
  const out=sourceDetailHtml({...base,songs:[uncertain,...base.songs]});
  assert.match(out,/<span class="source-clock-pending-row">时间待核实 · unknown<\/span>/);
  assert.match(out,/href="https:\/\/www\.youtube\.com\/watch\?v=jNONtMCTmXg"[^>]*>打开视频<\/a>/);
  assert.ok(out.indexOf("2:05 · known") < out.indexOf("时间待核实 · unknown"));
  assert.equal(watchUrl({videoId:base.videoId,seconds:999,clockStatus:"unresolved"}),"https://www.youtube.com/watch?v=jNONtMCTmXg");
  assert.equal(clockText({time:"00:00",seconds:0}),"00:00");
});
