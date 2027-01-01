#!/usr/bin/env node
"use strict";

// Audits videos that state.json claims are processed but that never landed in any day shard,
// publishes an auditable ledger, and optionally re-queues them by videoId alone.
//
// Why this exists: persistCompleted used to mark every inspected video as processed before
// checking whether the inspection actually produced songs. A zero-song scrape (429, missing
// comment continuation, partial render) therefore removed the video from every future run
// without leaving a trace anywhere: not in the shards, not in lastFailures, not in review.
// Those videos are recoverable because fetchVideoSongList only needs the id - channel, title
// and publish time are backfilled from the watch page - but they are no longer offered by the
// live source, so they have to be re-queued from this ledger.
//
// Two inputs make that re-queue honest rather than optimistic:
// - recovery/priority-ids.json hoists named videos ahead of the id-sorted backlog, so a
//   reported video does not wait behind thousands of others to be retried.
// - state.noSongAttempts is the retry pool. It is never emptied by a zero-song verdict; the
//   record only stores how many passes have been spent and when the next one is allowed.
// A 429 leaves state untouched, so a throttled pass loses nothing and is retried later.


const fs = require("node:fs");
const path = require("node:path");
const { readChannelSetlistImports, summarizeChannelSetlistCoverage, collectRawDayVideoIds } = require("./channel-setlist-imports");
const { normalizeOverrides, validateCurationOverrides, hashNormalizedText } = require("../curation");
const { createBlockedSourceMatcher, loadEffectiveBlocklist } = require("../blocked-vtuber-utils");
const {
  isRetryDue,
  nextEligibleMs: retryEligibleMs,
  retryLadderMinutes,
} = require("./no-song-retry");
const ROOT = path.resolve(__dirname, "../..");
const DATA_ROOT = path.resolve(process.env.STATIC_DATA_ROOT || path.join(ROOT, "data/static/v1"));
const NOW = new Date(process.env.STATIC_NOW || Date.now());
const SEED_LIMIT = boundedInt(process.env.STATIC_REPAIR_SEED_LIMIT, 0);
// Throttled passes leave every seeded candidate in the queue, so seeding another 60 each time
// would grow state.json without bound while YouTube keeps returning 429. Keep only a bounded
// repair window in the queue; the rest of the pool waits in state.noSongAttempts.
const QUEUE_CAP = boundedInt(process.env.STATIC_REPAIR_QUEUE_CAP, 240);
// Nothing is ever terminal: a zero-song verdict only sets a cooldown. Streamers publish the
// setlist minutes, hours or days after the stream, so every dropped video stays in the retry
// pool forever and only the spacing between attempts grows (15m -> 45m -> 2h -> ... -> 7d).
const RETRY_LADDER_MINUTES = retryLadderMinutes();
const LEDGER_PATH = path.join(DATA_ROOT, "recovery", "dropped-videos.json");
const PRIORITY_PATH = path.join(DATA_ROOT, "recovery", "priority-ids.json");
const REPAIR_SOURCE_GROUP = "static_repair";
const PENDING_PRIORITY_THRESHOLD = 500;
// Bump whenever the song parser gains a source field it could not read before. Retry
// counters were produced by the old parser, so a zero-song verdict from a lower schema
// says nothing about the video and must not be able to spend the budget or go terminal.
const NO_SONG_ATTEMPTS_SCHEMA = 2;

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[static-repair] ${error.stack || error.message}`);
    process.exitCode = 1;
  }
}

function main() {
  assertOwnedRoot(DATA_ROOT);
  const statePath = path.join(DATA_ROOT, "state.json");
  const state = readJsonIfExists(statePath) || { processedVideoIds: [], queue: [] };
  // Validate the complete imported ownership registry before changing state.
  const priorityIds = readPriorityIds();
  const { ids: published, metadataIncomplete, unreadable, priorityRaw, importPositiveIds, importAuditedIds, importNegativeAbsentRawIds } =
    collectPublishedVideoIds(DATA_ROOT, priorityIds);
  if (Number(state.noSongAttemptsSchema || 0) !== NO_SONG_ATTEMPTS_SCHEMA) {
    state.noSongAttempts = {};
    state.noSongAttemptsSchema = NO_SONG_ATTEMPTS_SCHEMA;
    writeJson(statePath, state);
  }
  const processed = [...new Set(state.processedVideoIds || [])].sort();
  const noSongAttempts = state.noSongAttempts || {};
  const queuedVideoIds = new Set((state.queue || []).map((entry) => entry.videoId));
  const queuedMetadataRepairCount = metadataIncomplete.filter((videoId) => queuedVideoIds.has(videoId)).length;
  const dropped = processed.filter((videoId) => !published.has(videoId));
  const attemptsFor = (videoId) => Number(noSongAttempts[videoId]?.attempts || 0);
  const nowMs = NOW.getTime();
  // A raw immutable day record can exist solely because a known non-song was
  // previously mistaken for a setlist. Only explicit reported IDs, with every
  // raw row exactly bound to a reviewed chapter drop, qualify for this recovery.
  // Fail closed if the raw-day scan was incomplete.
  let reviewedZeroConfirmedIds = [];
  let reviewedZeroAuditDeferred = Boolean(unreadable.length);
  if (!unreadable.length) {
    try {
      reviewedZeroConfirmedIds = collectReviewedZeroPriorityIds(priorityIds, priorityRaw, processed, importAuditedIds);
    } catch (error) {
      // This optional recovery must not stop ordinary backlog repair just
      // because its source proof or imported ownership could not be checked.
      reviewedZeroAuditDeferred = true;
      console.warn(`[static-repair] reviewed-zero audit deferred: ${error.message}`);
    }
  }
  const processedSet = new Set(processed);
  const rawPriorityPending = new Set(priorityIds.filter((id) =>
    processedSet.has(id) && priorityRaw.has(id) && !metadataIncomplete.includes(id) && !importPositiveIds.has(id)));
  const ownedRepairEntry = (id) => {
    const matches = (state.queue || []).filter((entry) => entry.videoId === id);
    if (matches.length !== 1) return false;
    const [entry] = matches;
    return entry.sourceGroup === REPAIR_SOURCE_GROUP &&
      entry.snapshotId?.startsWith("repair-") &&
      entry.sourceUrl === `https://www.youtube.com/watch?v=${id}` &&
      Array.isArray(entry.sourceGroups) && entry.sourceGroups.length === 1 &&
      entry.sourceGroups[0] === REPAIR_SOURCE_GROUP;
  };
  // A conflicting live queue or spent retry is not owned by this one-shot
  // correction. In particular, do not let the explicit request bypass cooldown
  // repeatedly after a separate native inspection returned zero.
  const reviewedZeroConflicts = new Set([...rawPriorityPending].filter((id) =>
    Object.prototype.hasOwnProperty.call(noSongAttempts, id) ||
    (queuedVideoIds.has(id) && !ownedRepairEntry(id))));
  const reviewedZeroIds = reviewedZeroConfirmedIds.filter((id) => !reviewedZeroConflicts.has(id));
  const reviewedZeroSet = new Set(reviewedZeroIds);
  const prioritySet = new Set(priorityIds.filter((id) => !reviewedZeroConflicts.has(id) && !importPositiveIds.has(id)));
  // The retry pool is the union of every recorded zero-song verdict and the legacy terminal set
  // (ids the old code marked processed even though they never reached a day shard),
  // plus validated no-song imports with no positive/raw owner on a complete
  // raw-day scan. Such a new negative stays unprocessed until a native
  // inspection actually finds songs; never invent a prior native attempt.
  // The existing bounded seed and retry ladder govern all entries.
  const retryPool = [...new Set([...dropped, ...Object.keys(noSongAttempts), ...reviewedZeroIds, ...importNegativeAbsentRawIds])]
    .filter((id) => !importPositiveIds.has(id)).sort();
  const nextEligibleMs = (videoId) => retryEligibleMs(noSongAttempts[videoId], videoId, RETRY_LADDER_MINUTES);
  // A reported id is retried immediately: it skips the cooldown entirely.
  const noSongRetryDue = (videoId) =>
    prioritySet.has(videoId) || isRetryDue(noSongAttempts[videoId], videoId, nowMs, RETRY_LADDER_MINUTES);
  const repairable = retryPool;
  const retryDueVideoIds = retryPool.filter(noSongRetryDue);
  const incompleteSet = new Set(metadataIncomplete);

  const ledger = {
    schemaVersion: 1,
    generatedAt: NOW.toISOString(),
    processedVideoCount: processed.length,
    publishedVideoCount: published.size,
    importedPositiveVideoCount: importPositiveIds.size,
    importedNegativeAbsentRawVideoCount: importNegativeAbsentRawIds.size,
    unpublishedVideoCount: dropped.length,
    droppedVideoCount: retryDueVideoIds.length,
    totalDroppedVideoCount: dropped.length,
    retryPoolVideoCount: retryPool.length,
    retryPoolDueVideoCount: retryDueVideoIds.length,
    abandonedVideoCount: 0,
    reviewedZeroPriorityVideoIds: reviewedZeroIds,
    reviewedZeroDeferredPriorityVideoIds: [...rawPriorityPending].filter((id) => !reviewedZeroSet.has(id)),
    metadataIncompleteVideoCount: metadataIncomplete.length,
    metadataIncompleteVideoIds: metadataIncomplete.slice(0, 200),
    noSongRetryLadderMinutes: RETRY_LADDER_MINUTES,
    unreadableShardCount: unreadable.length,
    unreadableShards: unreadable.slice(0, 10),
    dropped: retryPool.map((videoId) => ({
      videoId,
      attempts: attemptsFor(videoId),
      retryDue: noSongRetryDue(videoId),
      nextEligibleAt: new Date(nextEligibleMs(videoId)).toISOString(),
      repairable: true,
      lastResult: noSongAttempts[videoId]?.lastResult || null,
      lastAttemptAt: noSongAttempts[videoId]?.lastAttemptAt || null,
    })),
  };
  writeJson(LEDGER_PATH, ledger);

  let seeded = 0;
  const queuedRepairCount = (state.queue || []).filter((entry) => entry.sourceGroup === REPAIR_SOURCE_GROUP).length;
  const seedBudget = SEED_LIMIT > 0 ? Math.max(0, Math.min(SEED_LIMIT, QUEUE_CAP - queuedRepairCount)) : 0;
  if (SEED_LIMIT > 0 && seedBudget === 0) {
    console.log(`[static-repair] queue window full queuedRepair=${queuedRepairCount} cap=${QUEUE_CAP}`);
  }
  // Adopting an exact, already-owned repair entry doesn't grow the queue. Do
  // that even when its capacity is exhausted, but not in a seed=0 audit-only
  // run. This clears a terminal marker before its outstanding retry returns.
  const transitionedReviewedZero = new Set(SEED_LIMIT > 0
    ? reviewedZeroIds.filter(ownedRepairEntry) : []);
  if (seedBudget > 0 || transitionedReviewedZero.size) {
    const queued = new Set((state.queue || []).map((entry) => entry.videoId));
    const capturedAt = state.lastSourceCapturedAt || NOW.toISOString();
    // Reported videos are seeded first: the dropped list is id-sorted, so a video whose id
    // starts with a lowercase letter would otherwise wait behind thousands of others.
    const retryPoolSet = new Set(retryPool);
    const priority = priorityIds.filter((videoId) => prioritySet.has(videoId) &&
      (retryPoolSet.has(videoId) || incompleteSet.has(videoId) || reviewedZeroSet.has(videoId)));
    // Do not seed this new historical recovery lane above the existing 500
    // pending work gate, even while an older repair pass is still underway.
    const reviewedZeroBudget = Math.max(0, PENDING_PRIORITY_THRESHOLD - state.queue.length);
    // Published records that shipped without title/channel are already "done" as far as the
    // dropped audit is concerned, but they sit in the wrong day shard and are invisible to
    // search. Re-queue them right behind the reported ids.
    const metadataFirst = metadataIncomplete.filter((videoId) => !prioritySet.has(videoId));
    // Videos whose zero-song verdict has aged past the cooldown go next: the setlist is
    // often posted the day after the stream, so one early verdict must not be final.
    const retryDue = retryDueVideoIds
      .filter((videoId) => !prioritySet.has(videoId) && !incompleteSet.has(videoId))
      .sort((left, right) => nextEligibleMs(left) - nextEligibleMs(right));
    const frontSet = new Set([...priority, ...metadataFirst, ...retryDue]);
    const seedOrder = [
      ...priority,
      ...metadataFirst,
      ...retryDue,
      // Only due retries are seeded. Anything still inside its cooldown stays out of the queue
      // entirely, which keeps state.json small and stops a synchronized retry burst.
    ];
    // Priority means "processed in this pass": an id already sitting behind a long queue
    // has to move to the front, otherwise it waits several passes anyway.
    if (seedBudget > 0) {
      const hoist = (entry) => frontSet.has(entry.videoId) && !reviewedZeroConflicts.has(entry.videoId);
      state.queue = [
        ...state.queue.filter(hoist),
        ...state.queue.filter((entry) => !hoist(entry)),
      ];
    }
    const priorityEntries = [];
    const backlogEntries = [];
    for (const videoId of seedOrder) {
      if (seeded >= seedBudget) break;
      const isReviewedZero = reviewedZeroSet.has(videoId);
      if (queued.has(videoId)) continue;
      if (isReviewedZero && seeded >= reviewedZeroBudget) continue;
      const entry = {
        videoId,
        title: "",
        channelName: "",
        channelId: "",
        channelHandle: "",
        keyword: "",
        keywords: [],
        sourceGroup: REPAIR_SOURCE_GROUP,
        sourceGroups: [REPAIR_SOURCE_GROUP],
        sourceUrl: `https://www.youtube.com/watch?v=${videoId}`,
        sourceUrls: [`https://www.youtube.com/watch?v=${videoId}`],
        publishedText: "",
        publishedTimestamp: null,
        durationText: "",
        thumbnailUrl: "",
        snapshotId: `repair-${NOW.toISOString().replace(/[-:.]/gu, "").slice(0, 15)}Z`,
        snapshotCapturedAt: capturedAt,
      };
      if (frontSet.has(videoId)) priorityEntries.push(entry);
      else backlogEntries.push(entry);
      queued.add(videoId);
      if (isReviewedZero) transitionedReviewedZero.add(videoId);
      seeded += 1;
    }
    if (priorityEntries.length) {
      const hoisted = new Set(priorityEntries.map((entry) => entry.videoId));
      state.queue = [...priorityEntries, ...state.queue.filter((entry) => !hoisted.has(entry.videoId))];
    }
    state.queue.push(...backlogEntries);
    // Native repair writer owns this atomic queue + stale marker transition.
    // A failed inspection leaves the queue entry durable; a zero-song result
    // now enters the ordinary cooldown pool without a terminal marker. A good
    // result is marked processed by persistCompleted as before.
    if (transitionedReviewedZero.size) {
      state.processedVideoIds = state.processedVideoIds.filter((videoId) => !transitionedReviewedZero.has(videoId));
    }
    state.updatedAt = NOW.toISOString();
    writeJson(statePath, state);
    // One-shot priority: consume this explicit recovery only after the native
    // queue owns it, or cooldown retries would be accelerated forever.
    writePriorityIds(priorityIds.filter((videoId) => !transitionedReviewedZero.has(videoId) && !importPositiveIds.has(videoId) &&
      (reviewedZeroAuditDeferred || rawPriorityPending.has(videoId) || retryPoolSet.has(videoId) ||
        incompleteSet.has(videoId) || reviewedZeroSet.has(videoId))));
  }

  console.log(
    `[static-repair] processed=${processed.length} published=${published.size} unpublished=${dropped.length} retryPool=${retryPool.length} repairable=${repairable.length} abandoned=0 priority=${priorityIds.length} noSongSchema=${state.noSongAttemptsSchema} unreadable=${unreadable.length} seeded=${seeded} queue=${(state.queue || []).length}`,
    `[static-repair] retryDue=${retryDueVideoIds.length} retryLadder=${RETRY_LADDER_MINUTES.join(",")}min`,
  );
}

// A validated positive import owns current visibility even when the old raw
// day exists solely because a chapter was mistaken for a song. Keep raw
// source evidence separately for exact one-shot priority rechecks.
function collectPublishedVideoIds(dataRoot, priorityIds = []) {
  const raw = collectRawDayVideoIds(dataRoot, priorityIds);
  const imports = readChannelSetlistImports(dataRoot);
  const { positive, noSong } = summarizeChannelSetlistCoverage(imports);
  const audited = new Set(imports.flatMap((entry) => entry.auditedVideoIds));
  // On an incomplete raw scan absence is unproven; do not expand the retry
  // pool from new import-negative evidence. Legacy dropped and genuine native
  // retry records retain their existing behavior.
  const importNegativeAbsentRawIds = new Set();
  if (raw.rawScanComplete && noSong.size) {
    // Match the collector's existing verified identity exclusions. Do not
    // manufacture new repair work for an imported negative from a known
    // blocked channel or historic blocked video ID. Native legacy dropped
    // and existing retry semantics are deliberately unchanged.
    const blockedEntries = loadEffectiveBlocklist().entries.filter((entry) => entry.status === "blocked" &&
      (entry.regions.includes("TW") || entry.reason === "user_confirmed_static_channel_exclusion"));
    const blockedIdentity = createBlockedSourceMatcher({ entries: blockedEntries });
    const blockedIds = new Set(blockedEntries.flatMap((entry) => entry.historicalVideoIds || []));
    for (const [id, audit] of noSong) {
      if (!raw.ids.has(id) && !positive.has(id) && !blockedIds.has(id) && !blockedIdentity({
        channelId: audit.channelId, channelHandle: audit.channelHandle, channelUrl: audit.channelUrl,
      })) importNegativeAbsentRawIds.add(id);
    }
  }
  return { ids: new Set([...raw.ids, ...positive]), importPositiveIds: positive,
    importAuditedIds: audited, importNegativeAbsentRawIds, priorityRaw: raw.priorityRaw,
    metadataIncomplete: raw.metadataIncomplete.filter((id) => !positive.has(id)), unreadable: raw.unreadable };
}

// Intentionally conservative: exact selectors, all rows, only an explicit
// priority ID, single raw record, no import ownership or conflicting action.
// This is not a global "zero after heuristic cleaning" retry rule.
function collectReviewedZeroPriorityIds(priorityIds, priorityRaw, processed, importAuditedIds) {
  const processedSet = new Set(processed);
  const candidates = priorityIds.filter((id) => processedSet.has(id) && priorityRaw.get(id)?.length === 1 && !importAuditedIds.has(id));
  if (!candidates.length) return [];
  // Native loadCurationContext intentionally tolerates a missing file for
  // ordinary projection. Reopening a terminal record needs a stricter read:
  // absent, corrupt, or incomplete evidence is not a negative determination.
  const overrides = readJson(path.join(ROOT, "config", "curation-overrides.json"));
  if (overrides.schemaVersion !== 1 || !Array.isArray(overrides.records)) {
    throw new Error("invalid curation override evidence");
  }
  const validated = validateCurationOverrides(overrides);
  if (validated.errors.length) throw new Error("invalid curation override evidence");
  const records = normalizeOverrides(overrides).records;
  const blockedEntries = loadEffectiveBlocklist().entries.filter((entry) => entry.status === "blocked" &&
    (entry.regions.includes("TW") || entry.reason === "user_confirmed_static_channel_exclusion"));
  const blockedIdentity = createBlockedSourceMatcher({ entries: blockedEntries });
  const blockedIds = new Set(blockedEntries.flatMap((entry) => entry.historicalVideoIds || []));
  const additions = readJson(path.join(ROOT, "config", "reviewed-static-setlist-additions.json"));
  if (!Array.isArray(additions.videos)) throw new Error("invalid reviewed setlist additions");
  const excluded = new Set(additions.videos.map((entry) => entry.videoId));
  return candidates.filter((id) => {
    const video = priorityRaw.get(id)[0];
    if (excluded.has(id) || blockedIds.has(id) || blockedIdentity({
      channelId: video.channelId, channelHandle: video.channelHandle, channelUrl: video.channelUrl,
    })) return false;
    if (!video.title || !video.channelName || !video.channelId || !Array.isArray(video.songs) || !video.songs.length) return false;
    const rules = records.filter((record) => record.videoId === id);
    if (rules.some((r) => r.action !== "drop_entry")) return false;
    return video.songs.every((song) =>
      song.occurrenceId && song.sourceId && /^[a-f0-9]{64}$/u.test(song.sourceHash) &&
      Number.isInteger(song.seconds) && typeof song.raw === "string" && song.raw.trim() &&
      rules.some((r) => r.action === "drop_entry" && r.reason === "confirmed_non_song_chapter" &&
        r.reviewedAt && r.reviewedBy && r.videoId === id && r.occurrenceId === song.occurrenceId &&
        r.sourceId === song.sourceId && r.sourceHash === song.sourceHash && r.seconds === song.seconds &&
        r.rawHash === hashNormalizedText(song.raw)));
  });
}

function assertOwnedRoot(root) {
  const normalized = path.resolve(root);
  if (normalized === path.parse(normalized).root || !normalized.replaceAll("\\", "/").endsWith("/data/static/v1")) {
    throw new Error(`refusing unsafe static data root: ${normalized}`);
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, file);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readJsonIfExists(file) {
  try {
    return readJson(file);
  } catch {
    return null;
  }
}

function boundedInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}


function readPriorityIds() {
  try {
    const parsed = readJsonIfExists(PRIORITY_PATH);
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string" && /^[\w-]{11}$/u.test(id)) : [];
  } catch {
    return [];
  }
}

function writePriorityIds(ids) {
  if (!fs.existsSync(PRIORITY_PATH)) return;
  writeJson(PRIORITY_PATH, [...new Set(ids)]);
}

module.exports = { collectPublishedVideoIds };
