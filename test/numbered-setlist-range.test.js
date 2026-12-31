"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseTimestampSongs } = require("../scripts/song-utils");
const { applyReviewedSetlistAdditions, identity } = require("../scripts/static/reviewed-setlist-additions");

test("numbered intervals use the start and preserve song, artist and source position", () => {
  const text = "  12. 1:54:14 ~ 1:58:13\r\n【奏/スキマスイッチ】\r\n13. 2:02:20 ~ 2:07:11\r\n【時を刻む唄/Lia】";
  const songs = parseTimestampSongs([{ text, videoId: "5k2slM5Sncg", sourceId: "comment", sourceHash: "source" }]);
  assert.deepEqual(songs.map(r => [r.seconds, r.title, r.artist, r.sourceStartOffset]), [
    [6854, "奏", "スキマスイッチ", text.indexOf("1:54:14")], [7340, "時を刻む唄", "Lia", text.indexOf("2:02:20")],
  ]);
});
test("range fix keeps ordinary distinct performances and rejects unrelated numbered notes", () => {
  const parse = text => parseTimestampSongs([text]).map(({seconds,title})=>[seconds,title]);
  assert.deepEqual(parse("00:17 1925 / T-POCKET 04:15 時を刻む唄 / Lia"), [[17,"1925"],[255,"時を刻む唄"]]);
  assert.deepEqual(parse("3. 1:13 ~ 1:30\n【宣伝】"), []);
  assert.deepEqual(parse("1:13 ~ 1:30\n└ 時を刻む唄 / Lia"), [[73,"時を刻む唄"]]);
});
test("retime plus addition is atomic, bound to the baseline and leaves native rows untouched", () => {
  const videoId = "5k2slM5Sncg", channelId = "UCxxRfu50M_FiMq0WJfBW1oQ";
  const video = { videoId, channelId, songs: [
    {occurrenceId:"old-one", raw:"end 1", seconds:7631, time:"2:07:11", title:"時を刻む唄", artist:"Lia"},
    {occurrenceId:"keep", raw:"start 2", seconds:8100, time:"2:15:00", title:"別の曲", artist:"歌手"},
  ] };
  const record = {videoId,channelId,expectedSongsHash:identity(video.songs),
    retimes:[{occurrenceId:"old-one",from:7631,seconds:7340}],
    additions:[{seconds:6854,title:"忘れじの言の葉",artist:"未来古代楽団"}]};
  const run=(v,r)=>applyReviewedSetlistAdditions([v],[r],{warn:()=>{}})[0];
  const output=run(video,record);
  assert.deepEqual(output.songs.map(s=>s.seconds),[6854,7340,8100]);
  assert.equal(output.songs[1].time,"2:02:20");
  assert.equal(output.songs[1].raw,video.songs[0].raw);
  assert.equal(output.songs[2],video.songs[1]);
  assert.deepEqual(video.songs.map(s=>s.seconds),[7631,8100]);
  assert.equal(run(output,record),output);
  assert.equal(run(video,{...record,additions:[{...record.additions[0],seconds:7340}]}),video);
  assert.equal(run(video,{...record,retimes:[{...record.retimes[0],from:7340}]}),video);
});
