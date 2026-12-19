const fs = require("node:fs");

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/u;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/u;
const CHANNEL_HANDLE = /^@[\p{L}\p{N}_.-]{3,30}$/u;

function readReviewedVideoChannelIdentities(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    throw error;
  }
  return indexReviewedVideoChannelIdentities(JSON.parse(raw));
}

function indexReviewedVideoChannelIdentities(config) {
  if (config?.schemaVersion !== 1 || !Array.isArray(config.entries)) {
    throw new Error("unsupported reviewed video channel identities");
  }
  const byVideoId = new Map();
  for (const entry of config.entries) {
    const { videoId, expectedTitle, expectedChannelName, channelId, channelHandle, evidenceUrl } = entry || {};
    if (!VIDEO_ID.test(videoId || "") || !CHANNEL_ID.test(channelId || "") ||
        typeof expectedTitle !== "string" || !expectedTitle.trim() ||
        typeof expectedChannelName !== "string" || !expectedChannelName.trim() ||
        (channelHandle !== undefined && (typeof channelHandle !== "string" || !CHANNEL_HANDLE.test(channelHandle))) ||
        typeof evidenceUrl !== "string" || !/^https:\/\/[^\s]+$/u.test(evidenceUrl)) {
      throw new Error(`invalid reviewed video channel identity: ${videoId || "(missing video ID)"}`);
    }
    if (byVideoId.has(videoId)) throw new Error(`duplicate reviewed video channel identity: ${videoId}`);
    byVideoId.set(videoId, { expectedTitle, expectedChannelName, channelId, channelHandle });
  }
  return byVideoId;
}

function applyReviewedVideoChannelIdentity(video, identities) {
  const reviewed = identities.get(video?.videoId);
  // Only fill genuinely missing identity. Never overwrite newer native metadata,
  // and never attach another replay just because its display name matches.
  if (!reviewed || video.channelId || video.channelHandle || video.channelUrl ||
      video.title !== reviewed.expectedTitle || video.channelName !== reviewed.expectedChannelName) return video;
  return {
    ...video,
    channelId: reviewed.channelId,
    ...(reviewed.channelHandle ? { channelHandle: reviewed.channelHandle } : {}),
    channelUrl: `https://www.youtube.com/channel/${reviewed.channelId}`,
    channelIdentityStatus: "known",
  };
}

module.exports = { applyReviewedVideoChannelIdentity, indexReviewedVideoChannelIdentities, readReviewedVideoChannelIdentities };
