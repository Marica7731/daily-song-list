#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const assert = require("node:assert/strict");
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/u;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/u;
const REVISION = /^[a-f0-9]{40}$/u;
const OBSERVED = new Set(["karaoke", "non-karaoke", "unknown"]);
const HOLDS = new Set(["access", "no-song", "unverified"]);
const MAX_BATCH = 500;
const bool = (value) => typeof value === "boolean";
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const record = (value) => value && typeof value === "object" && !Array.isArray(value);
function validate(row, seen) {
  assert(record(row), "catalogue row must be an object");
  const { channelId, videoId, catalogue, native, public: released, track } = row;
  assert(matches(CHANNEL_ID, channelId) && matches(VIDEO_ID, videoId), "invalid immutable channel or video ID");
  assert(!seen.has(videoId), `duplicate video ID: ${videoId}`);
  seen.add(videoId);
  assert(OBSERVED.has(catalogue), `unknown catalogue disposition: ${videoId}`);
  assert(row.hold === undefined || HOLDS.has(row.hold), `unknown hold: ${videoId}`);
  assert(record(native) && record(released), `missing native or published check: ${videoId}`);
  assert(native.checked === true, `native check not completed: ${videoId}`);
  for (const key of ["positive", "processed", "queued", "retry"]) {
    assert(bool(native[key]), `native ${key} must be explicitly observed: ${videoId}`);
  }
  assert(["present", "absent", "unknown"].includes(released.status), `invalid published observation: ${videoId}`);
  if (released.status === "present") {
    assert(matches(CHANNEL_ID, released.channelId), `missing published immutable channel ID: ${videoId}`);
  }
  if (native.positive) assert(matches(CHANNEL_ID, native.channelId), `missing positive native immutable channel ID: ${videoId}`);
  if (track !== undefined) {
    assert(record(track) && typeof track.title === "string" && track.title.trim().length > 0, `invalid track check: ${videoId}`);
    for (const key of ["verifiedStart", "nativePresent", "publishedPresent", "searchPresent"]) {
      assert(track[key] === null || bool(track[key]), `track ${key} must be boolean or explicitly unknown: ${videoId}`);
    }
    assert(released.status === "present" || track.publishedPresent !== true, `track contradicts published entity: ${videoId}`);
    assert(native.positive || track.nativePresent !== true, `track contradicts native positive: ${videoId}`);
  }
}
function observedPublicEntity(released, videoId) {
  if (released.source !== "published-source-entity" || released.videoId !== videoId) return false;
  // A website's healthy release does not make a wall, redirect, or timeout into a 404.
  return (released.status === "present" && released.httpStatus === 200) ||
    (released.status === "absent" && released.httpStatus === 404);
}
function classifyRow(row, coherentRelease) {
  const { channelId, videoId, catalogue, native, public: released, track, hold } = row;
  const result = (status, next) => ({ channelId, videoId, status, next, ...(hold ? { hold } : {}) });
  if (native.positive && native.channelId !== channelId) {
    return result("identity-conflict", "resolve-exact-owner");
  }
  if (!coherentRelease || !observedPublicEntity(released, videoId)) {
    return result("publication-unverified", "verify-same-release");
  }
  if (released.status === "present" && released.channelId !== channelId) {
    return result("identity-conflict", "resolve-exact-owner");
  }
  if (released.status === "present") {
    if (!track) return result("published-video", "none");
    if (track.publishedPresent === true && track.searchPresent === false) {
      return result("search-display-gap", "verify-search-index-and-query");
    }
    if (track.publishedPresent === true) {
      return result("published-track", track.searchPresent === true ? "none" : "verify-search");
    }
    if (track.publishedPresent === null) return result("track-unverified", "verify-public-setlist");
    if (track.searchPresent === true) return result("search-entity-mismatch", "verify-search-index-and-entity");
    if (track.nativePresent === true) return result("track-projection-gap", "verify-builder-and-publication");
    if (hold || track.verifiedStart !== true || track.nativePresent === null) {
      return result("track-evidence-hold", "retain-review");
    }
    return result("native-track-gap", "review-exact-start-for-existing-import");
  }
  if (native.positive) return result("native-positive-not-published", "verify-builder-and-publication");
  if (native.retry) return result("native-no-song-retry", "retain-existing-retry");
  if (native.queued) return result("native-pending", "retain-existing-queue");
  if (native.processed) return result("processed-without-positive", "check-audit-drop-or-no-song");
  if (hold) return result("catalogue-hold", "retain-review");
  if (catalogue === "non-karaoke") return result("out-of-scope", "none");
  if (catalogue === "unknown") return result("catalogue-unverified", "verify-karaoke");
  return result("absent-from-intake", "review-timed-setlist-for-existing-import");
}
function classify(input) {
  assert(record(input) && input.schemaVersion === 1, "expected coverage input schemaVersion 1");
  assert(matches(REVISION, input.nativeCommit) && matches(REVISION, input.publicCommit), "require exact native/public commit SHAs");
  assert(Array.isArray(input.catalogue) && input.catalogue.length >= 1 && input.catalogue.length <= MAX_BATCH,
    `catalogue must be a bounded 1–${MAX_BATCH}-video batch`);
  const seen = new Set();
  const rows = input.catalogue.map((row) => {
    validate(row, seen);
    return classifyRow(row, input.publicManifestVerified === true && input.nativeCommit === input.publicCommit);
  });
  const counts = {};
  for (const { status } of rows) counts[status] = (counts[status] || 0) + 1;
  return {
    schemaVersion: 1,
    kind: "archive-coverage-review",
    nativeCommit: input.nativeCommit,
    publicCommit: input.publicCommit,
    total: rows.length,
    counts,
    rows,
  };
}
if (require.main === module) {
  try {
    assert(process.argv.length === 3, "usage: node classify-archive-coverage.js <input.json|->");
    process.stdout.write(`${JSON.stringify(classify(JSON.parse(fs.readFileSync(process.argv[2] === "-" ? 0 : process.argv[2], "utf8"))), null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`archive coverage: ${error.message}\n`);
    process.exitCode = 1;
  }
}
module.exports = { classify };
