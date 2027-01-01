"use strict";

const reviewed = require("../../config/reviewed-static-source-clocks.json");

function rawClockKey(videoId, row) {
  return JSON.stringify([videoId, row.occurrenceId, row.sourceId, row.sourceHash, row.raw]);
}

function indexReviewedSourceClocks(payload = reviewed) {
  if (payload.schemaVersion !== 1 || !Array.isArray(payload.records)) throw new Error("invalid reviewed source clocks");
  const byVideo = new Map();
  for (const row of payload.records) {
    if (!/^[\w-]{11}$/u.test(row.videoId) || !row.occurrenceId.startsWith(row.videoId + ":") ||
        !/^[a-f0-9]{64}$/u.test(row.sourceHash) || typeof row.raw !== "string" || !row.raw.trim() ||
        typeof row.title !== "string" || !row.title || typeof row.artist !== "string" ||
        row.seconds !== 0 || row.status !== "unresolved" ||
        (row.kind === "description" ? row.sourceId !== "description:" + row.videoId + ":" + row.sourceHash.slice(0, 16)
          : row.kind !== "comment" || !/^Ug[\w-]+$/u.test(row.sourceId))) {
      throw new Error("invalid reviewed source clock selector: " + row.occurrenceId);
    }
    const video = byVideo.get(row.videoId) || new Map();
    const key = rawClockKey(row.videoId, row);
    if (video.has(key)) throw new Error("duplicate reviewed source clock selector: " + row.occurrenceId);
    video.set(key, row);
    byVideo.set(row.videoId, video);
  }
  return byVideo;
}

// Called on the winning original RAW video, before curation or normalization.
function bindReviewedSourceClocks(video, index) {
  const selectors = index.get(video.videoId);
  const bindings = new Set();
  if (!selectors) return bindings;
  const seen = new Map();
  for (const row of video.songs || []) {
    const key = rawClockKey(video.videoId, row);
    if (!selectors.has(key)) continue;
    seen.set(key, (seen.get(key) || 0) + 1);
    const selector = selectors.get(key);
    if (row.seconds === 0 && row.title === selector.title && row.artist === selector.artist) bindings.add(key);
  }
  for (const [key, count] of seen) if (count !== 1) bindings.delete(key);
  return bindings;
}

// Only surviving rows still at 0 are uncertain. Source/occurrence/raw are immutable
// exact selectors, title/artist may change during curation and quality normalization.
function projectReviewedSourceClocks(video, bindings) {
  if (!bindings?.size) return video;
  const seen = new Map();
  for (const row of video.songs || []) {
    const key = rawClockKey(video.videoId, row);
    if (bindings.has(key)) seen.set(key, (seen.get(key) || 0) + 1);
  }
  let changed = false;
  const songs = (video.songs || []).map((row) => {
    if (row.seconds !== 0) return row;
    const key = rawClockKey(video.videoId, row);
    if (!bindings.has(key) || seen.get(key) !== 1) return row;
    changed = true;
    return { ...row, sourceSeconds: 0, seconds: null, time: "", clockStatus: "unresolved" };
  });
  return changed ? { ...video, songs } : video;
}

function clockProjectionFields(row) {
  return row?.clockStatus === "unresolved" ? { clockStatus: "unresolved" } : {};
}
function clockSortValue(row) {
  return row?.clockStatus === "unresolved" ? Number.MAX_SAFE_INTEGER : Number(row?.seconds || 0);
}
function isValidClockProjection(row, { source = false } = {}) {
  if (row?.clockStatus === undefined) return true;
  return row.clockStatus === "unresolved" && row.seconds === null && row.time === "" &&
    (!source || row.sourceSeconds === 0);
}

module.exports = { rawClockKey, indexReviewedSourceClocks, bindReviewedSourceClocks, projectReviewedSourceClocks, clockProjectionFields, clockSortValue, isValidClockProjection };
