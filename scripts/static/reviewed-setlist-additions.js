"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const GOOGLE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/u;
const YOUTUBE_CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const stable = (x) => Array.isArray(x) ? x.map(stable) : x && typeof x === "object"
  ? Object.fromEntries(Object.keys(x).sort().map(k => [k, stable(x[k])])) : x;
const identity = value => crypto.createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
const formatTime = s => [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
  .map((n, i) => i ? String(n).padStart(2, "0") : String(n)).join(":");

// Keep the existing collection path operational even if optional publication metadata is invalid.
function loadReviewedSetlistAdditions(file, warn = console.warn) {
  try {
    const payload = JSON.parse(fs.readFileSync(file, "utf8"));
    if (payload.schemaVersion !== 1 || !Array.isArray(payload.videos) || payload.videos.length > 100) {
      warn("Ignored malformed reviewed setlist additions");
      return [];
    }
    return payload.videos;
  } catch (error) {
    if (error.code !== "ENOENT") warn("Ignored unreadable reviewed setlist additions");
    return [];
  }
}

function applyReviewedSetlistAdditions(videos, records, { project = (_, rows) => rows, warn = console.warn } = {}) {
  const byVideo = new Map();
  for (const record of records) {
    if (!record || !GOOGLE_VIDEO_ID.test(record.videoId || "")) continue;
    const id = record.videoId;
    byVideo.set(id, byVideo.has(id) ? null : record);
  }
  return videos.map(video => {
    if (!byVideo.has(video.videoId)) return video;
    const record = byVideo.get(video.videoId);
    const existing = video.songs || [];
    if (!record || !YOUTUBE_CHANNEL_ID.test(record.channelId || "") || video.channelId !== record.channelId ||
        !existing.length || !SHA256.test(record.expectedSongsHash || "") ||
        record.expectedSongsHash !== identity(existing) || !Array.isArray(record.additions) ||
        record.additions.length > 100 || (!record.additions.length && !record.retimes?.length)) {
      warn("Skipped reviewed setlist additions for " + video.videoId + ": base or scope changed");
      return video;
    }
    // Archived source rows are immutable. A reviewed clock change is scoped to
    // the exact baseline and occurrence, and applied together with any additions.
    const retimes = record.retimes ?? [];
    const byOccurrence = new Map();
    if (!Array.isArray(retimes) || retimes.length > 100) return video;
    for (const row of retimes) {
      const original = existing.find(song => song.occurrenceId === row?.occurrenceId);
      if (!original || byOccurrence.has(row.occurrenceId) || row.from !== original.seconds ||
          !Number.isInteger(row.seconds) || row.seconds < 0 || row.seconds >= row.from ||
          (row.title !== undefined && (typeof row.title !== "string" || !row.title.trim() || row.title.length > 256)) ||
          (row.artist !== undefined && (typeof row.artist !== "string" || !row.artist.trim() || row.artist.length > 256))) {
        warn("Skipped conflicting reviewed retimes for " + video.videoId);
        return video;
      }
      byOccurrence.set(row.occurrenceId, row);
    }
    const corrected = existing.map(song => {
      const row = byOccurrence.get(song.occurrenceId);
      return row ? { ...song, seconds: row.seconds, time: formatTime(row.seconds),
        title: row.title ?? song.title, artist: row.artist ?? song.artist } : song;
    });
    const secs = new Set(corrected.map(s => s.seconds));
    if (retimes.length && secs.size !== corrected.length) {
      warn("Skipped colliding reviewed retimes for " + video.videoId);
      return video;
    }
    const ids = new Set(existing.map(s => s.occurrenceId));
    const output = [];
    for (const row of record.additions) {
      if (!row || !Number.isInteger(row.seconds) || row.seconds < 0 || row.seconds >= 86400 ||
          typeof row.title !== "string" || !row.title.trim() || row.title.length > 256 ||
          typeof row.artist !== "string" || !row.artist.trim() || row.artist.length > 256 || secs.has(row.seconds)) break;
      const occurrenceId = video.videoId + ":reviewed-start:" + row.seconds;
      if (ids.has(occurrenceId)) break;
      secs.add(row.seconds);
      const time = formatTime(row.seconds);
      output.push({ seconds: row.seconds, title: row.title, artist: row.artist, time, occurrenceId, raw: time + " " + row.title + " / " + row.artist,
        sourceId: "reviewed-timed-setlist:" + video.videoId,
        sourceHash: identity([video.videoId, row.seconds, row.title, row.artist]) });
    }
    if (output.length !== record.additions.length) {
      warn("Skipped reviewed setlist additions for " + video.videoId + ": conflicting or invalid rows");
      return video;
    }
    const projected = project(video, output);
    if (!Array.isArray(projected) || projected.length !== output.length ||
        !projected.every((row,i) => row.occurrenceId === output[i].occurrenceId && row.seconds === output[i].seconds)) {
      warn("Skipped reviewed setlist additions for " + video.videoId + ": curation changed reviewed rows");
      return video;
    }
    return { ...video, songs: [...corrected, ...projected].sort((a,b) => a.seconds - b.seconds) };
  });
}

module.exports = { loadReviewedSetlistAdditions, applyReviewedSetlistAdditions, identity };
