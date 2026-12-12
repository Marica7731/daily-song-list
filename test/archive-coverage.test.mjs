import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import classifier from "../scripts/static/classify-archive-coverage.js";
const { classify } = classifier;
const channelId = "UC7CtvN04ublW4LGTPksG6mg";
const wrongChannelId = "UCw7iM67NS0RXhYHoxv-lpPg";
const commit = "dba7f2d9c310ef628b33dace090f267db6ca6e74";
const videoId = "5T5jt-wPku4";
const source = (status, videoId, httpStatus) => ({ status, videoId, httpStatus, source: "published-source-entity" });
const entry = (changes = {}) => ({
  channelId, videoId, catalogue: "karaoke",
  native: { checked: true, positive: false, processed: false, queued: false, retry: false },
  public: source("absent", changes.videoId || videoId, 404), ...changes,
});
const input = (catalogue, pins = {}) => ({ schemaVersion: 1, nativeCommit: commit, publicCommit: commit, publicManifestVerified: true, catalogue, ...pins });
const native = (changes) => ({ ...entry().native, ...changes });
const output = (changes, pins) => classify(input([entry(changes)], pins)).rows[0].status;
const published = { ...source("present", videoId, 200), channelId };
const track = (changes = {}) => ({
  title: "ディナーベル", verifiedStart: true, nativePresent: false, publishedPresent: false, searchPresent: false, ...changes,
});

test("never-enqueued video versus pending, no-song retry, historical processed/drop, and positive", () => {
  assert.equal(output(), "absent-from-intake");
  assert.equal(output({ native: native({ queued: true }) }), "native-pending");
  assert.equal(output({ native: native({ queued: true, retry: true }) }), "native-no-song-retry");
  assert.equal(output({ native: native({ processed: true }) }), "processed-without-positive");
  assert.equal(output({ native: native({ positive: true, channelId }) }), "native-positive-not-published");
});

test("published occurrence, search gap, projection gap, verified missing raw occurrence, and unverified occurrence", () => {
  assert.equal(output({ public: published }), "published-video");
  assert.equal(output({ public: published, track: track({ publishedPresent: true, searchPresent: true }) }), "published-track");
  assert.equal(output({ public: published, track: track({ publishedPresent: true }) }), "search-display-gap");
  assert.equal(output({ public: published, track: track({ publishedPresent: null }) }), "track-unverified");
  assert.equal(output({ public: published, track: track({ searchPresent: true }) }), "search-entity-mismatch");
  assert.equal(output({
    public: published, native: native({ positive: true, channelId }), track: track({ nativePresent: true }),
  }), "track-projection-gap");
  assert.equal(output({ public: published, track: track() }), "native-track-gap");
  assert.equal(output({ public: published, track: track({ verifiedStart: false }) }), "track-evidence-hold");
  assert.equal(output({ public: published, track: track({ nativePresent: null }) }), "track-evidence-hold");
});

test("ownership conflicts, stale releases, and unverified public check fail closed", () => {
  assert.equal(output({ public: { ...published, channelId: wrongChannelId } }), "identity-conflict");
  assert.equal(output({ native: native({ positive: true, channelId: wrongChannelId }) }), "identity-conflict");
  assert.equal(output({ public: { status: "unknown" } }), "publication-unverified");
  assert.equal(output({}, { publicCommit: "f".repeat(40) }), "publication-unverified");
  assert.equal(output({}, { publicManifestVerified: false }), "publication-unverified");
  for (const code of [0, 302, 401, 403, 429, 500, 503]) {
    assert.equal(output({ public: source("absent", videoId, code) }), "publication-unverified");
  }
  assert.equal(output({ public: source("absent", "CavDO9shdak", 404) }), "publication-unverified");
  assert.equal(output({ public: { ...source("absent", videoId, 404), source: "search" } }), "publication-unverified");
  assert.throws(() => output({ native: native({ positive: true }) }), /immutable channel/);
  assert.throws(() => output({ native: native({ retry: undefined }) }), /explicitly observed/);
});

test("temporary access, catalogue no-song and uncertainty never become accepted imports", () => {
  assert.equal(output({ hold: "access" }), "catalogue-hold");
  assert.equal(output({ hold: "no-song" }), "catalogue-hold");
  assert.equal(output({ hold: "unverified" }), "catalogue-hold");
  assert.equal(output({ hold: "access", public: published, track: track() }), "track-evidence-hold");
  assert.equal(output({ catalogue: "unknown" }), "catalogue-unverified");
  assert.equal(output({ catalogue: "non-karaoke" }), "out-of-scope");
});

test("batch is bounded, rejects duplicate videos and contradictory evidence", () => {
  assert.throws(() => classify(input([entry(), entry()])), /duplicate video/);
  assert.throws(() => output({ videoId: 12345678901 }), /invalid immutable/);
  assert.throws(() => classify(input(Array.from({ length: 501 }, () => entry()))), /bounded/);
  assert.throws(() => output({ track: track({ publishedPresent: true }) }), /contradicts published/);
  assert.throws(() => output({ track: track({ nativePresent: true }) }), /contradicts native/);
});

test("CLI reads a single input and writes JSON only to stdout", () => {
  const file = fileURLToPath(new URL("../scripts/static/classify-archive-coverage.js", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-coverage-test-"));
  try {
    const sample = input([
      entry(),
      entry({ videoId: "CavDO9shdak", channelId: wrongChannelId }),
      entry({ videoId: "NWjUSfNkPWU", public: { ...published, videoId: "NWjUSfNkPWU" }, track: track({ publishedPresent: true, searchPresent: true }) }),
    ]);
    const serialized = JSON.stringify(sample);
    const samplePath = path.join(dir, "sample.json");
    fs.writeFileSync(samplePath, serialized);
    const result = spawnSync(process.execPath, [file, samplePath], { encoding: "utf8", cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).counts, { "absent-from-intake": 2, "published-track": 1 });
    assert.equal(fs.readFileSync(samplePath, "utf8"), serialized);
    assert.deepEqual(fs.readdirSync(dir), ["sample.json"]);
    const invalid = spawnSync(process.execPath, [file, "-"], { input: "{}", encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
