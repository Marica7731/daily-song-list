"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.resolve(__dirname, "../..");
const DATA_ROOT = path.resolve(process.env.STATIC_DATA_ROOT || path.join(ROOT, "data/static/v1"));

function readChannelSetlistImports(dataRoot = DATA_ROOT) {
  const importsRoot = path.join(dataRoot, "imports");
  if (!fs.existsSync(importsRoot)) return [];
  if (!fs.statSync(importsRoot).isDirectory()) throw new Error("channel setlist imports root is not a directory");
  const files = fs.readdirSync(importsRoot)
    .filter((name) => name.endsWith(".json") && name !== "inspection-priority-ids.json")
    .sort();
  return files.map((name) => {
    const payload = readJson(path.join(importsRoot, name));
    if (payload.schemaVersion !== 1 || payload.kind !== "channel-setlists") {
      throw new Error(`unsupported channel setlist import: ${name}`);
    }
    if (!payload.summary || !Array.isArray(payload.videos) || !Array.isArray(payload.audits)) {
      throw new Error(`incomplete channel setlist import: ${name}`);
    }
    const summary = payload.summary;
    const candidateCount = Number(summary.candidateCount);
    const inspectedCount = Number(summary.inspectedCount);
    const setlistVideoCount = Number(summary.setlistVideoCount);
    const auditCount = Number(summary.auditCount);
    const occurrenceCount = Number(summary.occurrenceCount);
    const noSongCount = Number(summary.noSongCount);
    const failedCount = Number(summary.failedCount);
    const auditedVideoIds = payload.audits.map((audit) => String(audit?.videoId || ""));
    const videoIds = payload.videos.map((video) => String(video?.videoId || ""));
    const actualOccurrenceCount = payload.videos.reduce(
      (total, video) => total + (Array.isArray(video?.songs) ? video.songs.length : 0),
      0,
    );
    const actualNoSongCount = payload.audits.filter(
      (audit) => Number(audit?.selectedSongCount || 0) === 0 && audit?.result !== "fetch_error",
    ).length;
    const auditedIdSet = new Set(auditedVideoIds);
    if (!Number.isInteger(candidateCount) || candidateCount <= 0 ||
        inspectedCount !== candidateCount || auditCount !== candidateCount ||
        payload.audits.length !== candidateCount || new Set(auditedVideoIds).size !== candidateCount ||
        auditedVideoIds.some((id) => !/^[A-Za-z0-9_-]{11}$/u.test(id))) {
      throw new Error(`channel setlist audit coverage mismatch: ${name}`);
    }
    if (summary.allCandidatesAccounted !== true || failedCount !== 0 ||
        payload.audits.some((audit) => audit?.result === "fetch_error")) {
      throw new Error(`channel setlist import contains failed candidates: ${name}`);
    }
    if (setlistVideoCount !== payload.videos.length || occurrenceCount !== actualOccurrenceCount ||
        noSongCount !== actualNoSongCount ||
        payload.videos.some((video) => !Array.isArray(video?.songs) || !video.songs.length)) {
      throw new Error(`channel setlist summary mismatch: ${name}`);
    }
    if (videoIds.some((id) => !auditedIdSet.has(id)) || new Set(videoIds).size !== videoIds.length) {
      throw new Error(`channel setlist videos do not match audits: ${name}`);
    }
    const videos = payload.videos.map((video) => ({
      ...video,
      watchUrl: `https://www.youtube.com/watch?v=${video.videoId}`,
      keyword: "",
      keywords: unique([...(video.keywords || []), ...(video.matchedKeywords || [])]),
      sourceSnapshotId: payload.source?.runId ? `channel-setlist:${payload.source.runId}` : "",
      sourceCapturedAt: payload.generatedAt || "",
      songs: video.songs.map((song, index) => ({
        ...song,
        index: Number(song.index) || index + 1,
        occurrenceId: `${video.videoId}:${Number(song.seconds) || 0}:${Number(song.index) || index + 1}`,
      })),
    }));
    return { path: `imports/${name}`, summary, auditedVideoIds, videos };
  });
}

// Only validated imports that actually carry songs count as covered. An audit with
// no usable tracks is evidence of an attempt, not evidence of complete coverage.
function importedSetlistVideoIds(imports) {
  return new Set(imports.flatMap((entry) => entry.videos.map((video) => video.videoId)));
}

function unique(values) { return [...new Set(values.filter(Boolean))]; }
function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }

module.exports = { readChannelSetlistImports, importedSetlistVideoIds };
