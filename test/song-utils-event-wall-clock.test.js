const test = require("node:test");
const assert = require("node:assert/strict");
const { parseTimestampSongs } = require("../scripts/song-utils");

const songs = (text) => parseTimestampSongs([{ text }]).map(({ seconds, title }) => [seconds, title]);
test("explicit planned rally wall-clock span is not an elapsed song onset", () => {
  const text = [
    "00:13:00 Just Be Friends / Dixie Flatline",
    "・開催時間:5:00〜23:00（18時間耐久）",
    "00:26:00 Just Be Friends-piano ver.- / Dixie Flatline",
    "01:27:00 1925 / T-POCKET",
  ].join("\n");
  assert.deepEqual(songs(text).map(([time]) => time), [780, 1560, 5220]);
  assert.deepEqual(songs("開催時間：05:00～23:00"), []);
  assert.deepEqual(songs("00:23:00 開催時間 / テスト"), [[1380, "開催時間"]]);
  assert.deepEqual(songs("0:15:20 SPiCa / とくP 0:19:18 燈 / 崎山蒼志"), [[920, "SPiCa"], [1158, "燈"]]);
});
