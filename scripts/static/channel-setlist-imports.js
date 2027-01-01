"use strict";
const fs = require("node:fs");
const path = require("node:path");
function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
function unique(values) { return [...new Set(values.filter(Boolean))]; }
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
    const videosById = new Set(videoIds);
    for (const audit of payload.audits) {
      const count = audit.selectedSongCount;
      // The stored setlist can be curated after its audit, so an exact row
      // count need not match. A positive audit must still own an actual
      // setlist, and a stored setlist must have a selected positive audit.
      if (!Number.isInteger(count) || count < 0 || videosById.has(audit.videoId) !== (count > 0) ||
          (count > 0 && audit.result !== "selected") ||
          (count === 0 && audit.result !== "no_timestamp_candidates" && audit.result !== "no_usable_song_source")) {
        throw new Error(`channel setlist audit binding mismatch: ${name}`);
      }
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
    const noSongAudits = payload.audits.filter((audit) => Number(audit.selectedSongCount) === 0 &&
      (audit.result === "no_timestamp_candidates" || audit.result === "no_usable_song_source"))
      .map((audit) => ({ videoId: audit.videoId, result: audit.result,
        auditAt: payload.generatedAt || "", channelId: payload.channel?.id || "",
        channelHandle: payload.channel?.handle || "", channelUrl: payload.channel?.url || "" }));
    return { path: `imports/${name}`, summary, auditedVideoIds, videos, noSongAudits };
  });
}

// Reads every day shard and keeps only the ids, so a 70MB tree does not have to be held in
// memory at once. Handles both shard layouts: single YYYY-MM-DD.json files and legacy
// YYYY-MM-DD/part-NNNN.json directories.
function collectRawDayVideoIds(dataRoot, priorityIds = []) {
  const prioritySet = new Set(priorityIds);
  const priorityRaw = new Map();
  const daysRoot = path.join(dataRoot, "days");
  const ids = new Set();
  const metadataIncomplete = [];
  if (!fs.existsSync(daysRoot)) return { ids, metadataIncomplete, unreadable: [], priorityRaw, rawScanComplete: false };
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
  let rawScanComplete = true;
  for (const file of files) {
    // One malformed or truncated shard must not abort the whole audit: the repair pass
    // depends on this number, and a single bad file used to block every recovery run.
    try {
      const shard = readJson(file);
      if (!Array.isArray(shard?.videos)) throw new Error("invalid day shard video list");
      for (const video of shard.videos) {
        if (!video?.videoId) {
          rawScanComplete = false;
          continue;
        }
        if (typeof video.videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/u.test(video.videoId)) rawScanComplete = false;
        ids.add(video.videoId);
        if (prioritySet.has(video.videoId)) {
          const records = priorityRaw.get(video.videoId) || [];
          records.push(video);
          priorityRaw.set(video.videoId, records);
        }
        // An id-only repair whose watch metadata was unavailable still publishes its songs,
        // but with an empty title/channel and the capture time as the publish date, which puts
        // it in the wrong day shard. Those records need one more inspection.
        if (!String(video.title || "").trim() || !String(video.channelName || "").trim()) {
          metadataIncomplete.push(video.videoId);
        }
      }
    } catch (error) {
      rawScanComplete = false;
      unreadable.push({ file: path.relative(dataRoot, file), message: error.message });
    }
  }
  return { ids, metadataIncomplete, unreadable, priorityRaw, rawScanComplete };
}


// Positive archive rows are authoritative for their exact video ID, regardless
// of an earlier no-song audit from another import. Negative audit results are
// evidence of one inspection, never a terminal publication.
function summarizeChannelSetlistCoverage(imports) {
  const positive = new Set(imports.flatMap((entry) => entry.videos.map((video) => video.videoId)));
  const noSong = new Map();
  const auditTime = (record) => Date.parse(record?.auditAt || "") || 0;
  for (const entry of imports) {
    for (const audit of entry.noSongAudits) {
      if (positive.has(audit.videoId)) continue;
      const old = noSong.get(audit.videoId);
      if (!old || auditTime(audit) > auditTime(old)) noSong.set(audit.videoId, audit);
    }
  }
  return { positive, noSong };
}
module.exports = { readChannelSetlistImports, summarizeChannelSetlistCoverage, collectRawDayVideoIds };
