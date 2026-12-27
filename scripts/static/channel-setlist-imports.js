"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Read and validate the same immutable import sources for collection and repair.
function readChannelSetlistImports(dataRoot) {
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


// Read native day shards without changing them. This is shared by the repair audit
// and reconciliation so a negative import cannot invalidate an existing setlist.
function collectPublishedVideoIds(dataRoot, { includePositiveIds = false } = {}) {
  const daysRoot = path.join(dataRoot, "days");
  const ids = new Set();
  const positiveIds = new Set();
  const metadataIncomplete = [];
  const result = (unreadable) => ({ ids, metadataIncomplete, unreadable, ...(includePositiveIds ? { positiveIds } : {}) });
  if (!fs.existsSync(daysRoot)) return result([]);
  const files = [];
  for (const name of fs.readdirSync(daysRoot).sort()) {
    const target = path.join(daysRoot, name);
    if (/^\d{4}-\d{2}-\d{2}\.json$/u.test(name) && fs.statSync(target).isFile()) files.push(target);
    if (/^\d{4}-\d{2}-\d{2}$/u.test(name) && fs.statSync(target).isDirectory()) {
      for (const part of fs.readdirSync(target).filter((item) => /^part-\d{4}\.json$/u.test(item)).sort()) {
        files.push(path.join(target, part));
      }
    }
  }
  const unreadable = [];
  for (const file of files) {
    // One malformed or truncated shard must not abort the whole audit: the repair pass
    // depends on this number, and a single bad file used to block every recovery run.
    try {
      const shard = readJson(file);
      for (const video of shard.videos || []) {
        if (!video?.videoId) continue;
        ids.add(video.videoId);
        if (Array.isArray(video.songs) && video.songs.length) positiveIds.add(video.videoId);
        // An id-only repair whose watch metadata was unavailable still publishes its songs,
        // but with an empty title/channel and the capture time as the publish date, which puts
        // it in the wrong day shard. Those records need one more inspection.
        if (!String(video.title || "").trim() || !String(video.channelName || "").trim()) {
          metadataIncomplete.push(video.videoId);
        }
      }
    } catch (error) {
      unreadable.push({ file: path.relative(dataRoot, file), message: error.message });
    }
  }
  return result(unreadable);
}


function reconcileImportedCoverage(state, imports, nativeCoverage, now) {
  const importedVideoIds = new Set(imports.flatMap((entry) => entry.videos.map((video) => String(video.videoId))));
  const audited = new Set(imports.flatMap((entry) => entry.auditedVideoIds));
  if (!audited.size) return { importedVideoIds, changed: false };

  const processed = new Set(state.processedVideoIds || []);
  const retries = { ...(state.noSongAttempts || {}) };
  let changed = false;
  for (const videoId of importedVideoIds) {
    if (!processed.has(videoId)) {
      processed.add(videoId);
      changed = true;
    }
    if (Object.hasOwn(retries, videoId)) {
      delete retries[videoId];
      changed = true;
    }
  }
  for (const videoId of audited) {
    // A real setlist in any import or native shard wins over an empty audit. Do not
    // infer absence from an unreadable shard. Never spend a retry attempt merely
    // because the same audit was loaded again.
    if (importedVideoIds.has(videoId) || (nativeCoverage.positiveIds || nativeCoverage.ids).has(videoId) || nativeCoverage.unreadable.length) continue;
    if (processed.delete(videoId)) changed = true;
    if (!Object.hasOwn(retries, videoId)) {
      retries[videoId] = { attempts: 0, firstSeenAt: now.toISOString() };
      changed = true;
    }
  }
  const queue = (state.queue || []).filter((candidate) => !importedVideoIds.has(String(candidate?.videoId || "")));
  if (queue.length !== (state.queue || []).length) changed = true;
  if (changed) {
    state.processedVideoIds = [...processed].sort();
    state.noSongAttempts = retries;
    state.queue = queue;
  }
  return { importedVideoIds, changed };
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
function unique(values) { return [...new Set(values.filter(Boolean))]; }

module.exports = { readChannelSetlistImports, collectPublishedVideoIds, reconcileImportedCoverage };
