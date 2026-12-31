#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  fetchMygitTodaySnapshotSource,
  fetchVideoSongList,
} = require("../update-songlist");
const { isLikelyNonSongEntry, repairPublishedSongMetadata } = require("../song-utils");
const {
  applyCurationToSources,
  hashNormalizedText,
  loadCurationContext,
} = require("../curation");
const { cleanStaticVideos } = require("./quality-guard");
const { createBlockedSourceMatcher, loadEffectiveBlocklist } = require("../blocked-vtuber-utils");
const { inspectionEligibility, isRetryDue, retryLadderMinutes } = require("./no-song-retry");
const { collectPublishedVideoIds, reconcileAuditedCoverage } = require("./import-coverage-reconciliation");
const { openCoverageTransaction } = require("./coverage-parent-manifest");
const { buildQualityReview } = require("./quality-review");
const { canonicalizeStaticSong, shouldPublishStaticSong } = require("./yorushika-catalog");

const { loadReviewedSetlistAdditions, applyReviewedSetlistAdditions } = require("./reviewed-setlist-additions");

const ROOT = path.resolve(__dirname, "../..");
const REVIEWED_SETLIST_ADDITIONS_PATH = path.join(ROOT, "config/reviewed-static-setlist-additions.json");
const DATA_ROOT = path.resolve(process.env.STATIC_DATA_ROOT || path.join(ROOT, "data/static/v1"));
const VIDEO_LIMIT = positiveInt(process.env.STATIC_VIDEO_LIMIT, 24);
const PAGE_SIZE = positiveInt(process.env.STATIC_PAGE_SIZE, 50);
const PAGE_NUMBER_WIDTH = 4;
const MAX_SHARD_BYTES = positiveInt(process.env.STATIC_MAX_SHARD_BYTES, 4_000_000);
const COLLECTED_CHANNELS_PATH = path.resolve(process.env.STATIC_COLLECTED_CHANNELS || path.join(ROOT, "config/collected-vtubers.json"));
const RECENT_PRIORITY_DAYS = positiveInt(process.env.STATIC_RECENT_PRIORITY_DAYS, 8);
const NOW = new Date(process.env.STATIC_NOW || Date.now());
const HISTORY_GAP = Object.freeze({ from: "2026-08-23", through: "2026-08-31", status: "MISSING" });
// A zero-song inspection is not proof that a video carries no songs: watch-page scrapes fail
// transiently (429s, missing comment continuations, partial renders) and streamers often post
// the setlist minutes or days after the stream. Marking such a video as processed permanently
// amputates it, because enqueueSnapshot skips anything already listed in processedVideoIds.
// A zero-song verdict is therefore never terminal: the attempt is recorded in
// state.noSongAttempts (the retry pool) and only the next-attempt cooldown grows.
// Files written (or confirmed unchanged) by the current build; the generated roots are
// pruned against this set instead of being wiped up front.
const generatedPaths = new Set();
// Only apply verified channel identities to the static pipeline. Title, language,
// region mentions, and display names are not proof of the video's owner.
const staticBlockedChannels = loadEffectiveBlocklist().entries.filter((entry) =>
  entry.status === "blocked" &&
  (entry.regions.includes("TW") || entry.reason === "user_confirmed_static_channel_exclusion"));
const matchStaticBlockedIdentity = createBlockedSourceMatcher({ entries: staticBlockedChannels });
// Some immutable historical rows lack channel metadata. Only globally unique
// video IDs independently verified against the official channel are eligible.
const staticBlockedHistoricalVideoIds = new Set(staticBlockedChannels.flatMap((entry) => entry.historicalVideoIds || []));

function isStaticBlockedChannel(video) {
  if (!video) return false;
  return staticBlockedHistoricalVideoIds.has(video.videoId) || Boolean(matchStaticBlockedIdentity({
    channelId: video.channelId,
    channelHandle: video.channelHandle,
    channelUrl: video.channelUrl,
  }));
}

// Repair runs drain the historical backlog before fresh candidates; the hourly cadence
// deliberately reserves only a small slice of each batch for older entries.
const REPAIR_MODE = /^(?:1|true|yes|on)$/iu.test(String(process.env.STATIC_REPAIR_MODE || ""));
// Repair candidates are re-queued by videoId alone, so they carry no trustworthy publish
// timestamp. Tag them so batch selection files them under backlog instead of "recent".
const REPAIR_SOURCE_GROUP = "static_repair";

if (require.main === module) {
  main().catch((error) => {
    console.error(`[static-update] ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}

async function main() {
  assertOwnedRoot(DATA_ROOT);
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  const tx = openStrictCoverage();
  if (process.env.STATIC_COVERAGE_FINALIZE_ONLY === "1") {
    if (!tx) throw new Error("coverage finalize requires strict transaction");
    return finalizeCoverageGeneration(tx);
  }
  if (tx && ![null, "repair-advisory"].includes(tx.priorStage)) throw new Error("out-of-order strict collector stage");
  // The legacy entrypoint may still collect without imports, but must never retire
  // audited import history without the workflow's independently pinned generation.
  if (!tx && readChannelSetlistImports(DATA_ROOT).length) throw new Error("audited imports require strict coverage transaction");
  const fixture = process.env.STATIC_SOURCE_FIXTURE ? readJson(path.resolve(process.env.STATIC_SOURCE_FIXTURE)) : null;
  const source = fixture ? fixtureSource(fixture) : await liveSource(NOW);
  if (!source.complete) throw new Error(`source coverage is not complete: ${source.reason || "unknown"}`);
  if (!source.snapshotId || !source.items.length) throw new Error("source snapshot is empty or has no identity");

  const statePath = path.join(DATA_ROOT, "state.json");
  const state = tx ? readStrictState(statePath, tx) : (readJsonIfExists(statePath) || initialState(NOW));
  const priorityIds = requestedInspectionPriorityIds();
  const retryOptions = { ladder: retryLadderMinutes(), retryPriorityIds: REPAIR_MODE ? priorityIds : [] };
  enqueueSnapshot(state, source, NOW, retryOptions);
  // Strict intermediate coverage is advisory. Never carry a tentative retirement
  // into a later pass: a new day's cross-channel collision may invalidate it.
  const advisoryState = tx ? structuredClone(state) : state;
  const { imports: channelSetlistImports, decision } = tx
    ? reconcileStrictCoverage(advisoryState, DATA_ROOT, NOW, tx)
    : reconcileChannelSetlistCoverage(advisoryState, DATA_ROOT, NOW);
  const auditedIds = tx ? new Set(channelSetlistImports.flatMap(entry => entry.auditedVideoIds)) : new Set();
  state.channelSetlistImports = channelSetlistImports.map((entry) => ({ path: entry.path, ...entry.summary }));
  const { readyQueue, coolingCount, unqueuedDue } = inspectionEligibility(advisoryState, NOW.getTime(), retryOptions);
  const eligible = readyQueue.filter(({ videoId }) => !decision.holdIds.has(videoId));
  console.log(`[import-coverage] review_holds=${decision.holdIds.size} held_ready=${readyQueue.length - eligible.length}`);
  const batch = selectInspectionBatch(eligible, VIDEO_LIMIT, NOW, priorityIds);
  console.log(`[static-update] inspection_eligible=${readyQueue.length} cooling=${coolingCount} unqueued_retry_due=${unqueuedDue} selected=${batch.length}`);
  const completed = [];
  const failures = [];
  for (const candidate of batch) {
    try {
      const result = candidate.fixtureDetail
        ? { detail: candidate.fixtureDetail, audit: { result: candidate.fixtureDetail.songs?.length ? "selected" : "no_usable_song_source" } }
        : await fetchVideoSongList(candidate);
      completed.push({ candidate, result });
      console.log(`[static-update] video=${candidate.videoId} result=${result.audit?.result || "unknown"} songs=${result.detail?.songs?.length || 0}`);
    } catch (error) {
      failures.push({ videoId: candidate.videoId, message: error.message });
      console.warn(`[static-update] retry-later video=${candidate.videoId}: ${error.message}`);
    }
  }

  if (batch.length > 0 && completed.length === 0) {
    console.warn(
      `[static-update] batch_degraded attempted=${batch.length} failed=${failures.length}; continuing with last successful state`,
    );
  }

  persistCompleted(state, completed, NOW, DATA_ROOT, { coverageTransaction: tx, deferAuditedPositiveIds: auditedIds });
  state.lastAttemptAt = NOW.toISOString();
  state.lastSourceSnapshotId = source.snapshotId;
  state.lastSourceCapturedAt = source.capturedAt;
  state.sourceCoverage = source.coverage;
  state.lastFailures = failures.slice(0, 20);
  state.queue = state.queue.filter((entry) => !completed.some(({ candidate, result }) =>
    candidate.videoId === entry.videoId && !(tx && auditedIds.has(candidate.videoId) && result.detail?.songs?.length)));
  state.updatedAt = NOW.toISOString();
  let staged = null;
  if (tx) staged = reconcileStrictCoverage(structuredClone(state), DATA_ROOT, NOW, tx);
  else writeJson(statePath, state);
  const summary = buildStaticSite(DATA_ROOT, state, NOW, {
    pageSize: PAGE_SIZE,
    maxShardBytes: MAX_SHARD_BYTES,
    channelSetlistImports: staged?.imports || channelSetlistImports,
    publicationProjection: staged?.projection,
  });
  if (summary.songOccurrenceCount < 1) throw new Error("first static release has no song occurrences");
  if (tx) {
    assertProjectionCurrent(tx, staged.projectionManifestSha256);
    writeJson(statePath, state, { coverageTransaction: tx });
    const sealed = tx.seal({ stage: "collector-staged", projectionManifestSha256: staged.projectionManifestSha256, retiredIds: [], holdIds: [...staged.decision.holdIds] });
    console.log("STATIC_COVERAGE_SEALED stage=collector-staged sha256=" + sealed.receiptSha256);
  }
  console.log(
    `[static-update] snapshot=${source.snapshotId} processed=${completed.length}/${batch.length} pending=${state.queue.length} videos=${summary.videoCount} songs=${summary.songOccurrenceCount}`,
  );
}

async function liveSource(now) {
  const result = await fetchMygitTodaySnapshotSource(now, {
    enabled: true,
    lookbackDays: 1,
    maxSnapshots: 1,
    persistState: false,
  });
  const snapshotId = result.summary?.fetchedSnapshotIds?.[0] || result.items?.[0]?.snapshotId || "";
  return {
    complete: result.summary?.status === "success" && result.summary?.fetchedSnapshotCount === 1,
    reason: result.summary?.status || "missing",
    snapshotId,
    capturedAt: result.items?.[0]?.snapshotCapturedAt || result.summary?.collectedAt || now.toISOString(),
    coverage: {
      provider: "Marica7731/mygit today snapshot",
      status: result.summary?.status || "missing",
      fetchedSnapshots: result.summary?.fetchedSnapshotCount || 0,
      selectedSnapshots: result.summary?.snapshotCount || 0,
      candidateVideos: result.items.length,
    },
    items: result.items,
  };
}

function fixtureSource(fixture) {
  return {
    complete: fixture.complete === true,
    reason: fixture.complete ? "success" : "fixture-incomplete",
    snapshotId: String(fixture.snapshotId || ""),
    capturedAt: String(fixture.capturedAt || NOW.toISOString()),
    coverage: fixture.coverage || { provider: "fixture", status: fixture.complete ? "success" : "missing", candidateVideos: fixture.items?.length || 0 },
    items: Array.isArray(fixture.items) ? fixture.items : [],
  };
}

function initialState(now) {
  return {
    schemaVersion: 1,
    continuityStart: now.toISOString(),
    historyGaps: [HISTORY_GAP],
    processedVideoIds: [],
    sourceSnapshots: [],
    queue: [],
    updatedAt: now.toISOString(),
  };
}

function enqueueSnapshot(state, source, now, { ladder = retryLadderMinutes(), retryPriorityIds = [] } = {}) {
  const retryPriority = new Set(retryPriorityIds);
  const retryRecords = state.noSongAttempts || {};
  const processed = new Set(state.processedVideoIds || []);
  const queued = new Set((state.queue || []).map((item) => item.videoId));
  for (const item of source.items) {
    if (!item?.videoId || processed.has(item.videoId) || queued.has(item.videoId) || isStaticBlockedChannel(item)) continue;
    if (!retryPriority.has(item.videoId) && !isRetryDue(retryRecords[item.videoId], item.videoId, now.getTime(), ladder)) continue;
    state.queue.push(compactCandidate(item, source));
    queued.add(item.videoId);
  }
  state.sourceSnapshots = [...(state.sourceSnapshots || []).filter((item) => item.id !== source.snapshotId), {
    id: source.snapshotId,
    capturedAt: source.capturedAt,
    importedAt: now.toISOString(),
    candidateVideos: source.items.length,
    coverage: source.coverage,
  }].slice(-60);
}

function compactCandidate(item, source) {
  return {
    videoId: item.videoId,
    title: item.title || "",
    channelName: item.channelName || "",
    channelId: item.channelId || "",
    channelHandle: item.channelHandle || "",
    keyword: item.keyword || "",
    keywords: item.keywords || [],
    sourceGroup: item.sourceGroup || "mygit_today_snapshot",
    sourceGroups: item.sourceGroups || [item.sourceGroup].filter(Boolean),
    sourceUrl: item.sourceUrl || "",
    sourceUrls: item.sourceUrls || [],
    publishedText: item.publishedText || "",
    publishedTimestamp: item.publishedTimestamp || null,
    durationText: item.durationText || "",
    thumbnailUrl: item.thumbnailUrl || "",
    snapshotId: source.snapshotId,
    snapshotCapturedAt: source.capturedAt,
    ...(item.fixtureDetail ? { fixtureDetail: item.fixtureDetail } : {}),
  };
}

function candidateTimestampMs(candidate) {
  const raw = candidate?.publishedTimestamp ?? candidate?.snapshotCapturedAt ?? "";
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1_000_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
    }
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function candidatePublishedTimestampMs(candidate) {
  return candidateTimestampMs({ publishedTimestamp: candidate?.publishedTimestamp });
}

function inspectionPriorityFallbackIds() {
  const priorityPath = path.join(DATA_ROOT, "imports", "inspection-priority-ids.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(priorityPath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function requestedInspectionPriorityIds(value = process.env.STATIC_PRIORITY_VIDEO_IDS || "") {
  const requested = value || inspectionPriorityFallbackIds().join(",");
  return [...new Set(
    String(requested)
      .split(",")
      .map((videoId) => videoId.trim())
      .filter((videoId) => /^[A-Za-z0-9_-]{11}$/u.test(videoId)),
  )];
}

function selectInspectionBatch(queue, limit, now = NOW, priorityVideoIds = requestedInspectionPriorityIds()) {
  const boundedLimit = Math.max(0, Number.parseInt(limit, 10) || 0);
  if (!boundedLimit || !Array.isArray(queue) || queue.length === 0) return [];

  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const cutoff = nowMs - RECENT_PRIORITY_DAYS * 86400000;
  const recent = [];
  const backlog = [];
  const explicitPriority = [];
  const prioritySet = new Set(priorityVideoIds);

  for (let index = 0; index < queue.length; index += 1) {
    const candidate = queue[index];
    if (isStaticBlockedChannel(candidate)) continue;
    const entry = { candidate, index, timestamp: candidateTimestampMs(candidate) };
    if (prioritySet.has(candidate?.videoId)) explicitPriority.push(entry);
    else if (candidate?.sourceGroup !== REPAIR_SOURCE_GROUP && entry.timestamp >= cutoff) recent.push(entry);
    else backlog.push(entry);
  }

  explicitPriority.sort((a, b) => a.index - b.index);
  recent.sort((a, b) => b.timestamp - a.timestamp || a.index - b.index);
  const backlogReserve = boundedLimit >= 6 ? Math.max(1, Math.floor(boundedLimit / 6)) : 0;
  const chosen = explicitPriority.slice(0, boundedLimit);
  const remainingLimit = Math.max(0, boundedLimit - chosen.length);
  const recentTarget = REPAIR_MODE ? 0 : Math.max(0, remainingLimit - backlogReserve);
  chosen.push(...recent.slice(0, recentTarget));

  chosen.push(...backlog.slice(0, Math.max(0, boundedLimit - chosen.length)));
  if (!REPAIR_MODE && chosen.length < boundedLimit) {
    chosen.push(...recent.slice(recentTarget, recentTarget + (boundedLimit - chosen.length)));
  }

  return chosen.slice(0, boundedLimit).map((entry) => entry.candidate);
}

function persistCompleted(state, completed, now, dataRoot = DATA_ROOT, options = {}) {
  const { coverageTransaction: tx = null, deferAuditedPositiveIds = new Set() } = options;
  const processed = new Set(state.processedVideoIds || []);
  const noSongAttempts = { ...(state.noSongAttempts || {}) };
  const daysRoot = path.join(dataRoot, "days");
  let videoDayIndex = null;
  // A repair candidate can be re-published onto the real publish date after watch metadata is
  // backfilled, while an earlier pass stored it under the capture date. Without removing the
  // old copy the same song occurrence would be counted in two day shards.
  const readVideoDayIndex = () => {
    if (videoDayIndex) return videoDayIndex;
    videoDayIndex = new Map();
    if (tx) {
      const snapshot = tx.verify();
      const input = { tx, files: snapshot.files };
      for (const file of strictInputPaths(input, daysRoot, name =>
        /^\d{4}-\d{2}-\d{2}\.json$/u.test(name) || /^\d{4}-\d{2}-\d{2}\/part-\d{4}\.json$/u.test(name))) {
        const shard = readCoverageJson(input, file);
        if (!Array.isArray(shard.videos)) throw new Error("incomplete coverage day schema");
        const day = path.relative(daysRoot, file).split(path.sep)[0].replace(/\.json$/u, "");
        for (const video of shard.videos) {
          const entries = videoDayIndex.get(video.videoId) || [];
          entries.push({ day, file });
          videoDayIndex.set(video.videoId, entries);
        }
      }
      return videoDayIndex;
    }
    if (!fs.existsSync(daysRoot)) return videoDayIndex;
    for (const name of fs.readdirSync(daysRoot).sort()) {
      const target = path.join(daysRoot, name);
      const singleDay = /^\d{4}-\d{2}-\d{2}\.json$/u.test(name) ? name.slice(0, -5) : null;
      const partDay = /^\d{4}-\d{2}-\d{2}$/u.test(name) && fs.statSync(target).isDirectory() ? name : null;
      const files = singleDay
        ? [{ day: singleDay, file: target }]
        : partDay
          ? fs.readdirSync(target)
              .filter((part) => /^part-\d{4}\.json$/u.test(part))
              .sort()
              .map((part) => ({ day: partDay, file: path.join(target, part) }))
          : [];
      for (const entry of files) {
        try {
          for (const video of readJson(entry.file).videos || []) {
            if (!video?.videoId) continue;
            const days = videoDayIndex.get(video.videoId) || [];
            days.push(entry);
            videoDayIndex.set(video.videoId, days);
          }
        } catch (error) {
          if (tx) throw error;
          // A malformed shard is reported by the legacy repair audit.
        }
      }
    }
    return videoDayIndex;
  };
  for (const { candidate, result } of completed) {
    const detail = result.detail;
    if (!detail?.songs?.length) {
      const record = noSongAttempts[candidate.videoId] || { attempts: 0, firstSeenAt: new Date(now).toISOString() };
      record.attempts += 1;
      record.lastAttemptAt = new Date(now).toISOString();
      record.lastResult = result.audit?.result || "unknown";
      noSongAttempts[candidate.videoId] = record;
      continue;
    }
    // For audited positive raw results, the exact final global visibility alone may
    // retire old queue/history. Non-audited native behavior is unchanged.
    if (!deferAuditedPositiveIds.has(candidate.videoId)) {
      processed.add(candidate.videoId);
      delete noSongAttempts[candidate.videoId];
    }
    const day = isoDay(detail.publishedTimestamp || candidate.publishedTimestamp || candidate.snapshotCapturedAt || now);
    const dayPath = path.join(dataRoot, "days", `${day}.json`);
    const shard = tx
      ? (fs.existsSync(dayPath) ? JSON.parse(tx.readInput(dayPath).toString("utf8")) : { schemaVersion: 1, day, videos: [] })
      : (readJsonIfExists(dayPath) || { schemaVersion: 1, day, videos: [] });
    if (tx && !Array.isArray(shard.videos)) throw new Error("incomplete coverage day schema");
    const normalized = normalizeVideo(detail, candidate, now);
    if (String(candidate.snapshotId || "").startsWith("repair-")) {
      for (const stale of readVideoDayIndex().get(normalized.videoId) || []) {
        if (stale.day === day) continue;
        try {
          const staleShard = tx ? JSON.parse(tx.readInput(stale.file).toString("utf8")) : readJson(stale.file);
          if (!(staleShard.videos || []).some((item) => item.videoId === normalized.videoId)) continue;
          staleShard.videos = (staleShard.videos || []).filter((item) => item.videoId !== normalized.videoId);
          staleShard.updatedAt = now.toISOString();
          writeJson(stale.file, staleShard, { coverageTransaction: tx });
        } catch (error) {
          if (tx) throw error;
          // Same rule as above for legacy non-transaction use.
        }
      }
    }
    const existing = shard.videos.find((item) => item.videoId === normalized.videoId);
    if (existing && rawDayContentEquals(existing, normalized)) {
      // A repeated repair inspection may refresh only its source receipt. Preserve the
      // immutable day record byte-for-byte when the published video content is unchanged.
      continue;
    }
    shard.videos = [...shard.videos.filter((item) => item.videoId !== normalized.videoId), normalized]
      .sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)) || a.videoId.localeCompare(b.videoId));
    shard.updatedAt = now.toISOString();
    writeJson(dayPath, shard, { coverageTransaction: tx });
  }
  state.processedVideoIds = [...processed].sort();
  state.noSongAttempts = noSongAttempts;
}

function rawDayContentEquals(left, right) {
  const stripSource = (video) => Object.fromEntries(
    Object.entries(video).filter(([key]) => key !== "sourceSnapshotId" && key !== "sourceCapturedAt"),
  );
  return JSON.stringify(stripSource(left)) === JSON.stringify(stripSource(right));
}

function normalizeVideo(detail, candidate, now) {
  const publishedAt = new Date(detail.publishedTimestamp || candidate.publishedTimestamp || candidate.snapshotCapturedAt || now).toISOString();
  return {
    videoId: detail.videoId,
    title: detail.title || candidate.title || "",
    channelName: detail.channelName || candidate.channelName || "",
    channelId: detail.channelId || candidate.channelId || "",
    channelHandle: detail.channelHandle || candidate.channelHandle || "",
    channelUrl: youtubeChannelHomeUrl(detail.channelUrl || detail.authorUrl || detail.ownerUrl || candidate.channelUrl || candidate.sourceUrl),
    publishedAt,
    thumbnailUrl: detail.thumbnailUrl || candidate.thumbnailUrl || `https://i.ytimg.com/vi/${detail.videoId}/hqdefault.jpg`,
    watchUrl: `https://www.youtube.com/watch?v=${detail.videoId}`,
    keyword: detail.keyword || candidate.keyword || "",
    keywords: unique([...(detail.keywords || []), ...(candidate.keywords || [])]),
    sourceSnapshotId: candidate.snapshotId || "",
    sourceCapturedAt: candidate.snapshotCapturedAt || "",
    songs: detail.songs.map((song) => ({
      occurrenceId: song.occurrenceId || `${detail.videoId}:${song.seconds}:${song.index || 0}`,
      time: song.time || "",
      seconds: Number(song.seconds) || 0,
      title: String(song.title || "").trim(),
      artist: String(song.artist || "").trim(),
      raw: String(song.raw || ""),
      sourceId: song.sourceId || detail.selectedSourceId || "",
      sourceHash: song.sourceHash || detail.selectedSourceHash || "",
    })).filter((song) => song.title),
  };
}

function buildStaticSite(dataRoot, state, now, options = {}) {
  const channelSetlistImports = options.channelSetlistImports || readChannelSetlistImports(dataRoot);
  const { inputVideos, videos, audit, artistArchive } = options.publicationProjection || projectStaticPublication(dataRoot, channelSetlistImports);
  const review = buildQualityReview(videos, audit, now);
  const generatedRoots = ["rankings", "entities", "sources", "search"];
  for (const name of generatedRoots) resetGeneratedRoot(dataRoot, name);
  generatedPaths.clear();
  const ranges = [
    { id: "today", calendarDays: 1 },
    { id: "3d", calendarDays: 3 },
    { id: "7d", calendarDays: 7 },
    { id: "30d", calendarDays: 30 },
    { id: "all", days: null },
  ];
  const rangeManifest = {};
  for (const range of ranges) {
    const selected = filterRange(videos, now, range.days, range.calendarDays);
    const selectedInput = filterRange(inputVideos, now, range.days, range.calendarDays);
    const pending = filterCandidateRange(state.queue || [], now, range.days, range.calendarDays);
    rangeManifest[range.id] = {
      stats: {
        videoCount: selected.length,
        songOccurrenceCount: selected.reduce((sum, item) => sum + item.songs.length, 0),
        pendingVideoCount: pending.length,
        quarantinedOccurrences: selectedInput.reduce(
          (sum, item) => sum + Number(audit.byVideo?.[item.videoId]?.quarantinedOccurrences || 0),
          0,
        ),
        deduplicatedOccurrences: selectedInput.reduce(
          (sum, item) => sum + Number(audit.byVideo?.[item.videoId]?.deduplicatedOccurrences || 0),
          0,
        ),
        artistCatalogArchivedOccurrences: selectedInput.reduce(
          (sum, item) => sum + Number(audit.byVideo?.[item.videoId]?.artistCatalogArchivedOccurrences || 0),
          0,
        ),
      },
    };
    for (const type of ["songs", "artists", "vtubers"]) {
      const records = rankRecords(type, selected);
      rangeManifest[range.id][type] = writePagedRanking(dataRoot, range.id, type, records, options.pageSize || PAGE_SIZE, now, state);
    }
  }
  const entities = writeEntities(dataRoot, videos, now);
  writeSearch(dataRoot, entities, now, options.maxShardBytes || MAX_SHARD_BYTES);
  const meta = {
    schemaVersion: 1,
    architecture: "github-actions-static-shards-v1",
    generatedAt: now.toISOString(),
    continuityStart: state.continuityStart,
    historyGaps: state.historyGaps || [HISTORY_GAP],
    historyDays: state.historyDays || null,
    historyRecovery: state.recoveryDates || {},
    legacyBaseline: state.legacyBaseline || null,
    sourceSnapshotId: state.lastSourceSnapshotId || "",
    sourceCapturedAt: state.lastSourceCapturedAt || "",
    sourceCoverage: state.sourceCoverage || {},
    pendingVideoCount: state.queue?.length || 0,
    // Videos whose zero-song verdict is waiting out a cooldown. They are not in the queue and
    // not in processedVideoIds either, so this is the only place the retry pool is visible.
    noSongRetryPoolCount: Object.keys(state.noSongAttempts || {}).length,
    processedVideoCount: state.processedVideoIds?.length || 0,
    videoCount: videos.length,
    songOccurrenceCount: videos.reduce((sum, item) => sum + item.songs.length, 0),
    quality: {
      quarantinedOccurrences: audit.quarantinedOccurrences,
      quarantinedVideos: audit.quarantinedVideos,
      normalizedArtistOccurrences: audit.normalizedArtistOccurrences,
      normalizedReleaseMetadataOccurrences: audit.normalizedReleaseMetadataOccurrences,
      repairedDateCreditOccurrences: audit.repairedDateCreditOccurrences,
      repairedStructuredCreditOccurrences: audit.repairedStructuredCreditOccurrences,
      repairedKnownSourceCreditOccurrences: audit.repairedKnownSourceCreditOccurrences,
      deduplicatedOccurrences: audit.deduplicatedOccurrences,
      artistCatalogNormalizedOccurrences: audit.artistCatalogNormalizedOccurrences,
      artistCatalogArchivedOccurrences: audit.artistCatalogArchivedOccurrences,
      artistCatalogArchivedVideos: audit.artistCatalogArchivedVideos,
      artistCatalogGate: audit.artistCatalogGate,
      repeatedDescriptionSources: audit.repeatedDescriptionSources.length,
      byReason: audit.byReason,
      reviewedDayCount: review.scannedDays.length,
      reviewOnlyCandidateCount: review.candidates.length,
      mixedStructuredSourceCount: review.mixedStructuredSetlistSources.length,
    },
    ranges: rangeManifest,
    channelSetlistImports: channelSetlistImports.map((entry) => ({ path: entry.path, ...entry.summary })),
  };
  // Root-level stamps stay live: the freshness watchdog reads meta.generatedAt to decide
  // whether collection stalled, so these few small files always refresh their timestamp.
  writeJson(path.join(dataRoot, "quality-audit.json"), { generatedAt: now.toISOString(), ...audit }, { force: true });
  writeJson(path.join(dataRoot, "quality-review.json"), review, { force: true });
  writeJson(path.join(dataRoot, "quality-artist-archive.json"), {
    ...artistArchive,
    generatedAt: now.toISOString(),
  });
  writeJson(path.join(dataRoot, "meta.json"), meta, { force: true });
  for (const name of generatedRoots) pruneUnwrittenFiles(dataRoot, name);
  return meta;
}

function loadCollectedChannels() {
  const payload = readJsonIfExists(COLLECTED_CHANNELS_PATH);
  if (!payload || !Array.isArray(payload.channels)) return [];
  return payload.channels.filter((channel) => channel && channel.collected !== false);
}

function normalizeChannelHandle(value) {
  const text = String(value || "").trim().replace(/^\/+/, "");
  return text ? (text.startsWith("@") ? text : `@${text}`) : "";
}

function hydrateCollectedChannel(video, channels) {
  const handle = normalizeChannelHandle(video.channelHandle);
  const name = normalizeKey(video.channelName);
  const match = channels.find((channel) => {
    if (video.channelId && channel.channelId && String(video.channelId) === String(channel.channelId)) return true;
    const channelHandle = normalizeChannelHandle(channel.channelHandle);
    return Boolean(handle && channelHandle && handle === channelHandle)
      || Boolean(name && [channel.channelName, ...(channel.aliases || [])].some((alias) => normalizeKey(alias) === name));
  });
  if (!match) return { ...video, collected: false };
  return {
    ...video,
    channelId: String(match.channelId || video.channelId || ""),
    channelHandle: normalizeChannelHandle(match.channelHandle || video.channelHandle),
    channelUrl: String(match.channelUrl || video.channelUrl || ""),
    collected: true,
    collectionId: String(match.collectionId || ""),
  };
}

function rankRecords(type, videos) {
  const groups = new Map();
  for (const video of videos) {
    if (type === "vtubers") {
      const name = video.channelName || video.channelHandle || video.videoId;
      for (const song of video.songs || []) {
        addGroup(groups, `${name}\u001f${video.channelId || video.channelHandle}`, name, "", video, song, video.keywords);
      }
      continue;
    }
    for (const song of video.songs) {
      const canonicalSong = canonicalizeStaticSong(song);
      if (!shouldPublishStaticSong(canonicalSong)) continue;
      if (type === "songs") addGroup(groups, `${canonicalSong.title}\u001f${canonicalSong.artist}`, canonicalSong.title, canonicalSong.artist, video, canonicalSong, video.keywords);
      if (type === "artists") {
        const artist = canonicalSong.artist || "未知歌手";
        addGroup(groups, artist, artist, "", video, canonicalSong, video.keywords);
      }
    }
  }
  return [...groups.values()]
    .map((group) => ({
      id: hashId(`${type}\u001f${group.key}`),
      name: group.name,
      secondary: group.secondary,
      channelId: group.channelId || "",
      channelHandle: group.channelHandle || "",
      channelUrl: group.channelUrl || "",
      occurrenceCount: group.occurrences.length,
      videoCount: group.videoIds.size,
      songCount: group.songKeys.size,
      keywords: [...group.keywords].sort(),
      collected: type === "vtubers" && group.collected === true,
      collectionId: type === "vtubers" ? group.collectionId || "" : "",
      sourcesPreview: sourcePreviews(group.occurrences),
      firstOccurrenceMs: group.firstOccurrenceMs,
      detailPath: `entities/${type}/${hashId(`${type}\u001f${group.key}`)}.json`,
    }))
    .sort((a, b) => b.occurrenceCount - a.occurrenceCount ||
      b.videoCount - a.videoCount ||
      a.firstOccurrenceMs - b.firstOccurrenceMs ||
      a.name.localeCompare(b.name, "ja") ||
      a.id.localeCompare(b.id))
    .map(({ firstOccurrenceMs: _firstOccurrenceMs, ...record }, index) => ({ rank: index + 1, ...record }));
}

function addGroup(groups, key, name, secondary, video, song, keywords = []) {
  const normalizedKey = normalizeKey(key);
  const group = groups.get(normalizedKey) || {
    key: normalizedKey,
    name,
    secondary,
    channelId: video.channelId || "",
    channelHandle: video.channelHandle || "",
    channelUrl: video.channelUrl || "",
    collected: video.collected === true,
    collectionId: video.collectionId || "",
    occurrences: [],
    videoIds: new Set(),
    songKeys: new Set(),
    keywords: new Set(),
    firstOccurrenceMs: Number.MAX_SAFE_INTEGER,
  };
  group.occurrences.push({
    videoId: video.videoId,
    videoTitle: video.title || "",
    channelName: video.channelName || "",
    channelId: video.channelId || "",
    channelHandle: video.channelHandle || "",
    channelUrl: video.channelUrl || "",
    publishedAt: video.publishedAt || "",
    thumbnailUrl: video.thumbnailUrl || "",
    sourcePath: `sources/${video.videoId.slice(0, 2)}/${video.videoId}.json`,
    time: song?.time || "",
    seconds: song?.seconds ?? null,
    songTitle: song?.title || "",
    artist: song?.artist || "",
  });
  group.videoIds.add(video.videoId);
  const publishedMs = Date.parse(video.publishedAt || "");
  if (Number.isFinite(publishedMs)) group.firstOccurrenceMs = Math.min(group.firstOccurrenceMs, publishedMs);
  if (video.collected === true) {
    group.collected = true;
    group.collectionId = video.collectionId || group.collectionId || "";
  }
  if (song?.title) group.songKeys.add(normalizeKey(`${song.title}\u001f${song.artist || ""}`));
  for (const keyword of keywords || []) if (keyword) group.keywords.add(keyword);
  groups.set(normalizedKey, group);
}

function sourcePreviews(occurrences) {
  const output = [];
  const seen = new Set();
  const sorted = [...(occurrences || [])].sort(
    (a, b) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")) ||
      Number(a.seconds || 0) - Number(b.seconds || 0),
  );
  for (const item of sorted) {
    if (!item.videoId || seen.has(item.videoId)) continue;
    seen.add(item.videoId);
    output.push({
      videoId: item.videoId,
      videoTitle: item.videoTitle || "",
      channelName: item.channelName || "",
      publishedAt: item.publishedAt || "",
      thumbnailUrl: item.thumbnailUrl || "",
      sourcePath: item.sourcePath || "",
      time: item.time || "",
      seconds: item.seconds ?? null,
      songTitle: item.songTitle || "",
      artist: item.artist || "",
    });
    if (output.length >= 3) break;
  }
  return output;
}

function writePagedRanking(dataRoot, range, type, records, pageSize, now, state) {
  const pages = Math.max(1, Math.ceil(records.length / pageSize));
  for (let index = 0; index < pages; index += 1) {
    const file = path.join(dataRoot, "rankings", range, type, `page-${String(index + 1).padStart(PAGE_NUMBER_WIDTH, "0")}.json`);
    writeJson(file, {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      range,
      type,
      page: index + 1,
      pageSize,
      pageCount: pages,
      totalCount: records.length,
      continuityStart: state.continuityStart,
      items: records.slice(index * pageSize, (index + 1) * pageSize),
    }, { ignoreFields: ["pageCount", "totalCount"] });
  }
  const manifest = {
    totalCount: records.length,
    pageCount: pages,
    pageSize,
    pageNumberWidth: PAGE_NUMBER_WIDTH,
    path: `rankings/${range}/${type}/page-{page:04d}.json`,
  };
  writeJson(path.join(dataRoot, "rankings", range, type, "manifest.json"), manifest);
  return manifest;
}

function writeEntities(dataRoot, videos, now) {
  const maps = { songs: new Map(), artists: new Map(), vtubers: new Map() };
  const rangeStarts = {
    today: shanghaiCalendarStart(now, 1),
    "3d": shanghaiCalendarStart(now, 3),
    "7d": shanghaiCalendarStart(now, 7),
    "30d": shanghaiCalendarStart(now, 30),
  };
  for (const video of videos) {
    writeJson(path.join(dataRoot, "sources", video.videoId.slice(0, 2), `${video.videoId}.json`), { schemaVersion: 1, generatedAt: now.toISOString(), ...video });
    const vtuberKey = normalizeKey(`${video.channelName}\u001f${video.channelId || video.channelHandle}`);
    for (const song of video.songs) {
      pushEntity(maps.vtubers, vtuberKey, video.channelName || video.channelHandle || video.videoId, "", video, song, "vtubers");
    }
    for (const song of video.songs) {
      const canonicalSong = canonicalizeStaticSong(song);
      if (!shouldPublishStaticSong(canonicalSong)) continue;
      pushEntity(maps.songs, normalizeKey(`${canonicalSong.title}\u001f${canonicalSong.artist}`), canonicalSong.title, canonicalSong.artist, video, canonicalSong, "songs");
      pushEntity(maps.artists, normalizeKey(canonicalSong.artist || "未知歌手"), canonicalSong.artist || "未知歌手", "", video, canonicalSong, "artists");
    }
  }
  const search = [];
  for (const [type, map] of Object.entries(maps)) {
    for (const entity of map.values()) {
      const id = hashId(`${type}\u001f${entity.key}`);
      const detailPath = `entities/${type}/${id}.json`;
      const occurrenceCount = entity.occurrences.length;
      const videoCount = new Set(entity.occurrences.map((item) => item.videoId)).size;
      const rangeMetrics = {};
      for (const [rangeId, start] of Object.entries(rangeStarts)) {
        const end = shanghaiCalendarStart(now, 0) - 1;
        const occurrences = entity.occurrences.filter((item) => {
          const date = Date.parse(item.publishedAt);
          return Number.isFinite(date) && date >= start && date <= end;
        });
        if (occurrences.length) {
          rangeMetrics[rangeId] = {
            occurrenceCount: occurrences.length,
            videoCount: new Set(occurrences.map((item) => item.videoId)).size,
          };
        }
      }
      const payload = {
        schemaVersion: 1,
        generatedAt: now.toISOString(),
        id,
        type,
        name: entity.name,
        secondary: entity.secondary,
        channelId: entity.channelId || "",
        channelHandle: entity.channelHandle || "",
        channelUrl: entity.channelUrl || "",
        occurrenceCount,
        videoCount,
        keywords: [...entity.keywords].sort(),
        collected: type === "vtubers" && entity.collected === true,
        collectionId: type === "vtubers" ? entity.collectionId || "" : "",
        sourcesPreview: sourcePreviews(entity.occurrences),
        occurrences: entity.occurrences,
      };
      writeJson(path.join(dataRoot, detailPath), payload);
      search.push({
        id,
        channelId: entity.channelId || "",
        channelHandle: entity.channelHandle || "",
        channelUrl: entity.channelUrl || "",
        type,
        name: entity.name,
        secondary: entity.secondary,
        occurrenceCount,
        videoCount,
        keywords: [...entity.keywords].sort(),
        collected: type === "vtubers" && entity.collected === true,
        collectionId: type === "vtubers" ? entity.collectionId || "" : "",
        detailPath,
        rangeMetrics,
        text: normalizeKey(`${entity.name} ${entity.secondary}`),
      });
    }
  }
  return search;
}

function pushEntity(map, key, name, secondary, video, song, type) {
  const entity = map.get(key) || { key, name, secondary, occurrences: [], keywords: new Set() };
  if (type === "vtubers") {
    if (!entity.channelId && video.channelId) entity.channelId = video.channelId;
    if (!entity.channelHandle && video.channelHandle) entity.channelHandle = video.channelHandle;
    if (!entity.channelUrl && video.channelUrl) entity.channelUrl = video.channelUrl;
  }
  entity.occurrences.push({
    videoId: video.videoId,
    videoTitle: video.title,
    channelName: video.channelName,
    channelId: video.channelId || "",
    channelHandle: video.channelHandle || "",
    channelUrl: video.channelUrl || "",
    publishedAt: video.publishedAt,
    thumbnailUrl: video.thumbnailUrl,
    sourcePath: `sources/${video.videoId.slice(0, 2)}/${video.videoId}.json`,
    time: song?.time || "",
    seconds: song?.seconds ?? null,
    songTitle: song?.title || "",
    artist: song?.artist || "",
  });
  for (const keyword of video.keywords || []) if (keyword) entity.keywords.add(keyword);
  if (type === "vtubers" && video.collected === true) {
    entity.collected = true;
    entity.collectionId = video.collectionId || entity.collectionId || "";
  }
  map.set(key, entity);
}

function writeSearch(dataRoot, entities, now, maxShardBytes) {
  const buckets = new Map();
  for (const entity of entities) {
    const bucket = entity.id.slice(0, 1);
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(entity);
  }
  const payload = (items) => ({ schemaVersion: 1, generatedAt: now.toISOString(), items });
  // Match the bytes produced by writeJson, including indentation and the final newline.
  const serializedBytes = (value) => Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`);
  const emptyBytes = serializedBytes(payload([]));
  const shards = [];
  const writePart = (bucket, suffix, items) => {
    const relative = `search/${bucket}${suffix}.json`;
    const value = payload(items);
    if (serializedBytes(value) > maxShardBytes) throw new Error(`search shard exceeds limit: ${relative}`);
    const file = path.join(dataRoot, relative);
    writeJson(file, value);
    const bytes = fs.statSync(file).size;
    if (bytes > maxShardBytes) throw new Error(`search shard exceeds limit: ${relative} bytes=${bytes}`);
    shards.push({ bucket, path: relative, itemCount: items.length, bytes });
  };
  for (const [bucket, items] of [...buckets.entries()].sort()) {
    if (serializedBytes(payload(items)) <= maxShardBytes) {
      writePart(bucket, "", items);
      continue;
    }
    const parts = [];
    let part = [];
    let bytes = emptyBytes;
    for (const item of items) {
      const singletonBytes = serializedBytes(payload([item]));
      if (singletonBytes > maxShardBytes) {
        throw new Error(`search entity ${item.id} exceeds shard limit: bytes=${singletonBytes} limit=${maxShardBytes}`);
      }
      // Each singleton adds four bytes of array framing. Additional entries need
      // only their encoded content and the comma/newline separator (two bytes).
      const appendedBytes = singletonBytes - emptyBytes - 2;
      if (part.length && bytes + appendedBytes > maxShardBytes) {
        parts.push(part);
        part = [];
      }
      bytes = part.length ? bytes + appendedBytes : singletonBytes;
      part.push(item);
    }
    if (part.length) parts.push(part);
    parts.forEach((part, index) => {
      writePart(bucket, `-part-${String(index + 1).padStart(4, "0")}`, part);
    });
  }
  writeJson(path.join(dataRoot, "search", "manifest.json"), { schemaVersion: 1, generatedAt: now.toISOString(), shards });
}

function readChannelSetlistImports(dataRoot = DATA_ROOT, coverageInput = null) {
  const importsRoot = path.join(dataRoot, "imports");
  if (!coverageInput && !fs.existsSync(importsRoot)) return [];
  if (!coverageInput && !fs.statSync(importsRoot).isDirectory()) throw new Error("channel setlist imports root is not a directory");
  const files = coverageInput
    ? strictInputPaths(coverageInput, importsRoot, name => name.endsWith(".json") && name !== "inspection-priority-ids.json").map(file => path.basename(file))
    : fs.readdirSync(importsRoot).filter((name) => name.endsWith(".json") && name !== "inspection-priority-ids.json").sort();
  return files.map((name) => {
    const file = path.join(importsRoot, name);
    const payload = coverageInput ? readCoverageJson(coverageInput, file) : readJson(file);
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

// Same exact global projection as runtime generation, with no writes to generated roots.
function projectStaticPublication(dataRoot, channelSetlistImports, nativeCoverage = null, coverageInput = null) {
  const curationContext = loadCurationContext();
  const baselineVideos = readDayVideos(dataRoot, channelSetlistImports, curationContext, nativeCoverage, coverageInput).filter((video) => !isStaticBlockedChannel(video));
  const additions = loadReviewedSetlistAdditions(REVIEWED_SETLIST_ADDITIONS_PATH);
  const inputVideos = additions.length ? applyReviewedSetlistAdditions(baselineVideos, additions, {
    project: (video, songs) => curatePublishedVideo({ ...video, songs }, curationContext).songs,
  }) : baselineVideos;
  const { videos: cleanedVideos, audit, artistArchive } = cleanStaticVideos(inputVideos);
  const collectedChannels = loadCollectedChannels();
  const videos = cleanedVideos.map((video) => hydrateCollectedChannel(video, collectedChannels));
  return { inputVideos, videos, audit, artistArchive };
}

// By construction the effective visible projection and raw native metadata below
// are collected from the SAME in-memory day/import input pass in this isolated run.
// If projection fails, only fallback diagnostic metadata is read: no retirement.
// Strict generation envelope for workflow-owned isolated checkout only.
function openStrictCoverage() {
  const parentHead = process.env.STATIC_COVERAGE_PARENT_HEAD;
  const receiptPath = process.env.STATIC_COVERAGE_RECEIPT;
  const expectedParentTree = process.env.STATIC_COVERAGE_PARENT_TREE;
  const expectedReceiptSha256 = process.env.STATIC_COVERAGE_PRIOR_RECEIPT_SHA256;
  if (!parentHead && !receiptPath && !expectedParentTree && !expectedReceiptSha256) return null;
  if (!parentHead || !receiptPath || !expectedParentTree) throw new Error("incomplete strict coverage environment");
  if (DATA_ROOT !== path.resolve(ROOT, "data/static/v1")) throw new Error("strict coverage requires exact isolated repo static data root");
  return openCoverageTransaction({ repo: ROOT, dataRoot: DATA_ROOT, parentHead, receiptPath, expectedParentTree, expectedReceiptSha256 });
}
function readStrictState(file, tx) {
  const state = JSON.parse(tx.readInput(file).toString("utf8"));
  if (!state || !Array.isArray(state.processedVideoIds) || !Array.isArray(state.queue) ||
      (state.noSongAttempts != null && (typeof state.noSongAttempts !== "object" || Array.isArray(state.noSongAttempts)))) {
    throw new Error("incomplete strict parent state schema");
  }
  return state;
}
function strictInputPaths(input, dir, predicate) {
  const rel = file => path.relative(dir, file).split(path.sep);
  // Match the old day-directory traversal exactly (directory name before its
  // same-day .json sibling, and then lexicographic part order). Full pathname
  // string sorting would invert those two if both historical layouts coexist.
  const compare = (left, right) => {
    const a = rel(left), b = rel(right);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return a.length - b.length;
  };
  return input.files.map(row => path.resolve(ROOT, row.path))
    .filter(file => file.startsWith(dir + path.sep) && predicate(rel(file).join("/"))).sort(compare);
}
function readCoverageJson(input, file) { return JSON.parse(input.tx.readInput(file).toString("utf8")); }
function assertProjectionCurrent(tx, expected) {
  if (tx.verify().manifestSha256 !== expected) throw new Error("coverage input generation drift");
}
function reconcileStrictCoverage(state, dataRoot, now, tx) {
  const snap = tx.verify();
  if (!Array.isArray(snap.files)) throw new Error("missing independently pinned input inventory");
  const input = { tx, files: snap.files };
  const imports = readChannelSetlistImports(dataRoot, input);
  const nativeCoverage = { ids: new Set(), positiveIds: new Set(), metadataIncomplete: [], unreadable: [] };
  // No fallback or missing-array-as-empty in strict mode. Actual raw observation and
  // global effective projection consume the same exact manifest-bound input bytes.
  const projection = projectStaticPublication(dataRoot, imports, nativeCoverage, input);
  assertProjectionCurrent(tx, snap.manifestSha256);
  const effective = {
    visibleIds: new Set(projection.videos.map(video => String(video.videoId))),
    metadataIncompleteIds: new Set(projection.videos.filter(video =>
      !String(video.title || "").trim() || !String(video.channelName || "").trim()).map(video => String(video.videoId))),
  };
  const decision = reconcileAuditedCoverage(state, imports, nativeCoverage, effective, now);
  return { imports, nativeCoverage, projection, decision, projectionManifestSha256: snap.manifestSha256 };
}
function finalizeCoverageGeneration(tx) {
  const snap = tx.verify();
  if (snap.priorStage !== "collector-staged") throw new Error("coverage finalize requires successful staged collector");
  const statePath = path.join(DATA_ROOT, "state.json");
  const state = readStrictState(statePath, tx);
  const final = reconcileStrictCoverage(state, DATA_ROOT, NOW, tx);
  state.channelSetlistImports = final.imports.map(entry => ({ path: entry.path, ...entry.summary }));
  state.updatedAt = NOW.toISOString();
  const summary = buildStaticSite(DATA_ROOT, state, NOW, {
    pageSize: PAGE_SIZE, maxShardBytes: MAX_SHARD_BYTES,
    channelSetlistImports: final.imports, publicationProjection: final.projection,
  });
  if (summary.songOccurrenceCount < 1) throw new Error("first static release has no song occurrences");
  assertProjectionCurrent(tx, final.projectionManifestSha256);
  writeJson(statePath, state, { coverageTransaction: tx });
  const sealed = tx.seal({ stage: "collector-final", projectionManifestSha256: final.projectionManifestSha256,
    retiredIds: [...final.decision.retiredVisibleIds], holdIds: [...final.decision.holdIds] });
  console.log("STATIC_COVERAGE_SEALED stage=collector-final sha256=" + sealed.receiptSha256);
  console.log("[static-coverage] final staged generation sealed; exact parent-CAS still required");
}

function reconcileChannelSetlistCoverage(state, dataRoot = DATA_ROOT, now = NOW, requireNativeCoverage = false) {
  const imports = readChannelSetlistImports(dataRoot);
  let coverage = { ids: new Set(), positiveIds: new Set(), metadataIncomplete: [], unreadable: [] };
  let effective = null;
  if (imports.length) {
    try {
      const { videos } = projectStaticPublication(dataRoot, imports, coverage);
      effective = {
        visibleIds: new Set(videos.map((video) => String(video.videoId))),
        metadataIncompleteIds: new Set(videos.filter((video) =>
          !String(video.title || "").trim() || !String(video.channelName || "").trim()
        ).map((video) => String(video.videoId))),
      };
    } catch (error) {
      // Fallback is diagnostics only; no positive or negative proof.
      coverage = collectPublishedVideoIds(dataRoot, { includePositiveIds: true });
      console.warn("[import-coverage] exact publication projection unavailable; audited ids held");
    }
  } else if (requireNativeCoverage) {
    coverage = collectPublishedVideoIds(dataRoot, { includePositiveIds: true });
  }
  const decision = reconcileAuditedCoverage(state, imports, coverage, effective, now);
  return { imports, decision, nativeCoverage: coverage };
}

function reconcileChannelSetlistImports(state, dataRoot = DATA_ROOT, now = NOW) {
  const { imports } = reconcileChannelSetlistCoverage(state, dataRoot, now);
  state.channelSetlistImports = imports.map((entry) => ({ path: entry.path, ...entry.summary }));
  return imports;
}

function indexReviewedStaticRecoveries(curationContext) {
  return new Map((curationContext.overrides?.records || [])
    .filter((record) => record.reviewedStaticPrefilterRecovery === true)
    .map((record) => [record.occurrenceId, record]));
}

function hasReviewedStaticRecovery(video, song, reviewedRecoveries) {
  if (!reviewedRecoveries?.size || !song.occurrenceId || !song.sourceId || !song.sourceHash
    || typeof song.raw !== "string" || !song.raw.trim()) return false;
  const r = reviewedRecoveries.get(song.occurrenceId);
  return Boolean(r && r.action === "replace_entry" && r.videoId === video.videoId
    && r.occurrenceId === song.occurrenceId && r.seconds === song.seconds
    && r.sourceId === song.sourceId && r.sourceHash === song.sourceHash
    && r.rawHash === hashNormalizedText(song.raw));
}

function curatePublishedVideo(video, curationContext, reviewedRecoveries) {
  const sourceContext = { channelName: video.channelName || "", title: video.title || "" };
  const songs = (video.songs || []).filter((song) => !isLikelyNonSongEntry(song, sourceContext)
    || hasReviewedStaticRecovery(video, song, reviewedRecoveries));
  const sourceId = video.selectedSourceId || video.sourceId || `legacy:${video.videoId}`;
  const sourceHash = video.selectedSourceHash || video.sourceHash ||
    hashNormalizedText(JSON.stringify((video.songs || []).map((song) => [song.seconds, song.title, song.artist, song.raw || ""])));
  const curatedSongs = songs.map((song, index) => {
    const repaired = repairPublishedSongMetadata(song);
    return {
      ...song,
      // Raw day shards are immutable, so late parser fixes have to be applied here as well.
      title: repaired.title,
      artist: repaired.artist,
      __staticOriginalIndex: index,
      sourceId: song.sourceId || sourceId,
      sourceHash: song.sourceHash || sourceHash,
      rawHash: song.rawHash || hashNormalizedText(song.raw || `${song.time || song.seconds || ""} ${song.title || ""}`),
    };
  });
  // Apply only reviewed manual source rules; heuristic classification and near-duplicate
  // cleanup remain owned by the publication quality layer.
  const curated = applyCurationToSources([{ sourceId, sourceHash, songs: curatedSongs }], curationContext, { videoId: video.videoId });
  const publishedSongs = (curated[0]?.songs || []).map((song) => {
    const original = songs[song.__staticOriginalIndex] || {};
    const published = { ...song };
    delete published.__staticOriginalIndex;
    for (const field of ["sourceId", "sourceHash", "rawHash"]) if (!(field in original)) delete published[field];
    return published;
  });
  return { ...video, songs: publishedSongs };
}

function readDayVideos(dataRoot, channelSetlistImports = readChannelSetlistImports(dataRoot), curationContext = loadCurationContext(), nativeCoverage = null, coverageInput = null) {
  const reviewedRecoveries = indexReviewedStaticRecoveries(curationContext);
  const daysRoot = path.join(dataRoot, "days");
  const files = coverageInput ? strictInputPaths(coverageInput, daysRoot, name =>
    /^\d{4}-\d{2}-\d{2}\.json$/u.test(name) || /^\d{4}-\d{2}-\d{2}\/part-\d{4}\.json$/u.test(name)) : [];
  if (!coverageInput && fs.existsSync(daysRoot)) {
    for (const name of fs.readdirSync(daysRoot).sort()) {
      const target = path.join(daysRoot, name);
      if (/^\d{4}-\d{2}-\d{2}\.json$/u.test(name) && fs.statSync(target).isFile()) files.push(target);
      if (/^\d{4}-\d{2}-\d{2}$/u.test(name) && fs.statSync(target).isDirectory()) {
        for (const part of fs.readdirSync(target).filter((item) => /^part-\d{4}\.json$/u.test(item)).sort()) files.push(path.join(target, part));
      }
    }
  }
  const byVideoId = new Map();
  for (const file of files) {
    const shard = coverageInput ? readCoverageJson(coverageInput, file) : readJson(file);
    if (coverageInput && (!shard || !Array.isArray(shard.videos) || shard.videos.some(video =>
      !video || typeof video.videoId !== "string" || !video.videoId || !Array.isArray(video.songs)))) {
      throw new Error("incomplete coverage day schema: " + path.relative(dataRoot, file));
    }
    for (const video of shard.videos || []) {
      if (nativeCoverage && video?.videoId) {
        const id = String(video.videoId);
        nativeCoverage.ids.add(id);
        if (Array.isArray(video.songs) && video.songs.length) nativeCoverage.positiveIds.add(id);
        if (!String(video.title || "").trim() || !String(video.channelName || "").trim()) nativeCoverage.metadataIncomplete.push(id);
      }
      byVideoId.set(video.videoId, curatePublishedVideo(video, curationContext, reviewedRecoveries));
    }
  }
  for (const channelImport of channelSetlistImports) {
    for (const video of channelImport.videos) {
      byVideoId.set(video.videoId, curatePublishedVideo(video, curationContext, reviewedRecoveries));
    }
  }
  return [...byVideoId.values()];
}

function shanghaiCalendarStart(now, lookbackDays = 1) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now).filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  const midnight = Date.parse(`${parts.year}-${parts.month}-${parts.day}T00:00:00+08:00`);
  return midnight - (lookbackDays - 1) * 86400000;
}

function timestampInRange(timestamp, now, days, calendarDays = null) {
  const start = calendarDays ? shanghaiCalendarStart(now, calendarDays)
    : days ? now.getTime() - days * 86400000 : Number.NEGATIVE_INFINITY;
  const end = calendarDays ? shanghaiCalendarStart(now, 0) - 1 : now.getTime() + 6 * 3600000;
  return Number.isFinite(timestamp) && timestamp >= start && timestamp <= end;
}

function filterRange(videos, now, days, calendarDays = null) {
  return videos.filter((video) => timestampInRange(Date.parse(video.publishedAt), now, days, calendarDays));
}

function filterCandidateRange(candidates, now, days, calendarDays = null) {
  if (!days && !calendarDays) return [...candidates];
  return candidates.filter((candidate) => timestampInRange(candidatePublishedTimestampMs(candidate), now, days, calendarDays));
}

function resetGeneratedRoot(dataRoot, name) {
  const target = path.resolve(dataRoot, name);
  if (path.dirname(target) !== dataRoot) throw new Error(`unsafe generated root: ${target}`);
  fs.mkdirSync(target, { recursive: true });
}

// Delete only the files this build did not emit, so unchanged shards keep their previous
// bytes (and therefore their previous blob) in git history.
function pruneUnwrittenFiles(dataRoot, name) {
  const target = path.resolve(dataRoot, name);
  if (!fs.existsSync(target)) return;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
      } else if (!generatedPaths.has(path.resolve(full))) {
        fs.rmSync(full, { force: true });
      }
    }
  };
  walk(target);
}

function assertOwnedRoot(root) {
  const normalized = path.resolve(root);
  if (normalized === path.parse(normalized).root || !normalized.replaceAll("\\", "/").endsWith("/data/static/v1")) {
    throw new Error(`refusing unsafe static data root: ${normalized}`);
  }
}

// Derived files embed build-wide metadata, so a naive rewrite makes unchanged shards differ
// on every pass. Keep old bytes when only explicitly unstable top-level fields changed;
// manifest.json remains the authoritative source for global pagination counts.
function writeJson(file, value, options = {}) {
  generatedPaths.add(path.resolve(file));
  const body = `${JSON.stringify(value, null, 2)}\n`;
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (existing === body) return false;
  if (!options.force && existing && value && typeof value === "object" && !Array.isArray(value)) {
    const ignoredFields = new Set(["generatedAt", ...(options.ignoreFields || [])]);
    const stableRest = (entry) => Object.fromEntries(
      Object.entries(entry).filter(([key]) => !ignoredFields.has(key)),
    );
    try {
      const previous = JSON.parse(existing);
      if (previous && typeof previous === "object" && !Array.isArray(previous) &&
          JSON.stringify(stableRest(previous)) === JSON.stringify(stableRest(value))) return false;
    } catch {
      // A malformed file is simply rewritten.
    }
  }
  const write = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, body, "utf8");
    fs.renameSync(temporary, file);
  };
  if (options.coverageTransaction) options.coverageTransaction.recordWrite(path.resolve(file), body, write);
  else write();
  return true;
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
function readJsonIfExists(file) { try { return readJson(file); } catch { return null; } }
function hashId(value) { return crypto.createHash("sha256").update(normalizeKey(value)).digest("hex").slice(0, 16); }
function normalizeKey(value) { return String(value || "").normalize("NFKC").toLocaleLowerCase("ja").replace(/[\s\p{P}\p{S}]+/gu, "").trim(); }
function unique(values) { return [...new Set(values.filter(Boolean))]; }
function positiveInt(value, fallback) { const parsed = Number.parseInt(value, 10); return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback; }
function isoDay(value) { return new Date(value).toISOString().slice(0, 10); }

module.exports = {
  HISTORY_GAP,
  REPAIR_SOURCE_GROUP,
  buildStaticSite,
  writeSearch,
  compactCandidate,
  canonicalizeStaticSong,
  enqueueSnapshot,
  fixtureSource,
  hashId,
  initialState,
  normalizeKey,
  persistCompleted,
  readChannelSetlistImports,
  readDayVideos,
  reconcileChannelSetlistImports,
  reconcileChannelSetlistCoverage,
  reconcileStrictCoverage,
  openStrictCoverage,
  readStrictState,
  assertProjectionCurrent,
  projectStaticPublication,
  filterRange,
  shanghaiCalendarStart,
  selectInspectionBatch,
};
function youtubeChannelHomeUrl(value) {
  let parsed;
  try { parsed = new URL(String(value || "")); } catch { return ""; }
  if (parsed.protocol !== "https:" || !/(^|\.)youtube\.com$/u.test(parsed.hostname)) return "";
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  if (!/^\/(?:channel\/UC[\w-]+|@[\w.-]+|c\/[\w.-]+|user\/[\w.-]+)$/u.test(pathname)) return "";
  return `${parsed.origin}${pathname}/streams`;
}
