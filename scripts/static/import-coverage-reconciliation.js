"use strict";
const fs = require("node:fs");
const path = require("node:path");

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

// Review-only proposed pure coverage planner. Callers must provide exact whole-corpus
// projection result from the SAME publication pipeline, not a raw songs.length heuristic.
function reconcileAuditedCoverage(state, imports, nativeCoverage, effective, now) {
  const audited = new Set(imports.flatMap(x => x.auditedVideoIds));
  const rawPositive = new Set(imports.flatMap(x => x.videos.map(v => String(v.videoId))));
  for (const id of nativeCoverage.positiveIds || []) rawPositive.add(id);
  const held = new Set(), retire = new Set(), keepMetadataRepair = new Set();
  const processed = new Set(state.processedVideoIds || []);
  const retries = { ...(state.noSongAttempts || {}) };
  let changed = false;
  for (const id of audited) {
    // A failed/incomplete full projection cannot authorize destructive retirement or reopening.
    if (!effective || nativeCoverage.unreadable.length) { held.add(id); continue; }
    if (effective.visibleIds.has(id)) {
      retire.add(id);
      if (effective.metadataIncompleteIds.has(id)) keepMetadataRepair.add(id);
      if (!processed.has(id)) { processed.add(id); changed = true; }
      if (Object.hasOwn(retries,id)) { delete retries[id]; changed = true; }
      continue;
    }
    // Raw positive removed by curation/quality/explicit exclusion is NOT proven no-song.
    // Preserve durable old history; hold automatic inspection and repair for this exact id only.
    if (rawPositive.has(id)) { held.add(id); continue; }
    // Fully evaluated audit-only empty source: preserve retry history, do not spend attempt.
    if (processed.delete(id)) changed = true;
    if (!Object.hasOwn(retries,id)) { retries[id]={attempts:0,firstSeenAt:now.toISOString()}; changed=true; }
  }
  const queue = (state.queue || []).filter(x=>!retire.has(String(x?.videoId||""))||keepMetadataRepair.has(String(x?.videoId||"")));
  if (queue.length !== (state.queue || []).length) changed=true;
  if (changed) {state.processedVideoIds=[...processed].sort();state.noSongAttempts=retries;state.queue=queue;}
  return {changed,retiredVisibleIds:retire,holdIds:held,keepMetadataRepairIds:keepMetadataRepair};
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
module.exports = { collectPublishedVideoIds, reconcileAuditedCoverage };
