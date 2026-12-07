const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  cleanSongTitleNoise,
  dropSameSecondTranslatedAliasSongs,
  isBlockedSongEntry,
  filterPayloadBlockedSources,
  isBlockedSource,
  isChannelScopedUnknownArtistDirtySong,
  isSingletonPseudoSongEntry,
  isSelfReferentialChannelTitle,
  matchBlockedSource,
  BLOCKLIST_HASH,
  normalizeSongEntry,
} = require("../assets/source-filter");
const { isLikelyNonSongEntry } = require("../scripts/song-utils");
const { cleanAcceptedFile } = require("../scripts/clean-channel-discovery-accepted");

test("source filter removes blocked HK/TW VTuber channels without matching ordinary song titles", () => {
  assert.equal(isBlockedSource({ channelId: "UCW8G8aeRjbIOlL-Fgms8hEQ", channelName: "Japanese Channel", title: "歌雜 / HKVtuber" }), true);
  assert.equal(isBlockedSource({ channelHandle: "@yukichanch", channelName: "Japanese Channel", title: "歌枠" }), true);
  assert.equal(isBlockedSource({ channelUrl: "https://www.youtube.com/@rhoda1126", channelName: "Japanese Channel", title: "歌枠" }), true);
  assert.equal(isBlockedSource({ channelId: "UCD1QOCJIAPsMKMvRSXjLahw", channelName: "Aruma Ch. 薬袋アルマ", title: "歌枠" }), true);
  assert.equal(isBlockedSource({ channelHandle: "@ArumaCh", channelName: "薬袋アルマ", title: "歌枠" }), true);
  assert.equal(isBlockedSource({ channelId: "UCMhjWfFiyxVjNWBJpkDotcg", channelName: "Japanese Channel", title: "歌枠" }), true);
  assert.equal(isBlockedSource({ channelUrl: "https://www.youtube.com/channel/UCMhjWfFiyxVjNWBJpkDotcg", channelName: "Japanese Channel", title: "歌枠" }), true);
  assert.equal(isBlockedSource({ channelName: "羽芝扉扉 Uchi Fifi", title: "歌枠" }), true);
  assert.equal(isBlockedSource({ channelName: "Uchi Fifi / 羽芝扉扉", title: "歌枠" }), true);
  assert.equal(isBlockedSource({ channelUrl: "https://www.youtube.com/@%E9%9F%B3%E6%88%90%E3%81%BF%E3%82%89%E3%81%AD", channelName: "Japanese Channel", title: "歌枠" }), true);
  assert.equal(isBlockedSource({ channelUrl: "https://www.youtube.com/@音成みらね", channelName: "Japanese Channel", title: "歌枠" }), true);
  assert.equal(matchBlockedSource({ channelName: "羽芝扉扉 Uchi Fifi", title: "歌枠" })?.region, "LEGACY_REVIEW");
  assert.equal(isBlockedSource({ channelName: "AZKi Channel", title: "奔跑日記！ / 米亞 MYA" }), false);
  assert.equal(isBlockedSource({ channelName: "Narrator Music", title: "HKVtuber 台湾旅行" }), false);
  assert.equal(isBlockedSongEntry({ title: "DEN Q~~~", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "DEN Q~~~", artist: "Known Artist" }), false);

  const payload = {
    source: { name: "fixture" },
    groups: {
      "72h": {
        items: [
          { ...video("blocked", "Japanese Channel", "奔跑日記！"), channelId: "UCW8G8aeRjbIOlL-Fgms8hEQ" },
          {
            ...video("kept", "AZKi Channel", "奔跑日記！ / 米亞 MYA"),
            songs: [
              { title: "奔跑日記！", artist: "米亞 MYA", seconds: 1, time: "0:00:01" },
              { title: "DQ", artist: "未記載", seconds: 2, time: "0:00:02" },
              { title: "DEN Q~~~", artist: "未記載", seconds: 3, time: "0:00:03" },
            ],
          },
        ],
      },
      "1m": {
        items: [video("kept-month", "AZKi Channel", "歌枠")],
      },
    },
  };

  const filtered = filterPayloadBlockedSources(payload);

  assert.deepEqual(
    filtered.groups["72h"].items.flatMap((item) => item.songs.map((song) => song.title)),
    ["奔跑日記！"],
  );
  assert.deepEqual(
    filtered.groups["1m"].items.map((item) => item.videoId),
    ["kept-month"],
  );
  assert.equal(filtered.source.clientFilteredBlockedSourceCount, 1);
  assert.equal(filtered.source.clientFilteredBlockedSongCount, 2);
  assert.equal(filtered.blocklistHash, BLOCKLIST_HASH);
  assert.equal(payload.groups["72h"].items.length, 2);
});

test("source filter singleton pseudo-song helper uses source-count context", () => {
  const singletonStats = new Map([["上野公園の桜", { sourceCount: 1 }]]);
  const repeatedStats = new Map([["上野公園の桜", { sourceCount: 2 }]]);

  assert.equal(
    isSingletonPseudoSongEntry(
      { title: "上野公園の桜", artist: "Cherry Blossoms at Ueno Park", raw: "0:01 上野公園の桜 / Cherry Blossoms at Ueno Park" },
      singletonStats,
    ),
    true,
  );
  assert.equal(
    isSingletonPseudoSongEntry(
      { title: "上野公園の桜", artist: "Cherry Blossoms at Ueno Park", raw: "0:01 上野公園の桜 / Cherry Blossoms at Ueno Park" },
      repeatedStats,
    ),
    false,
  );
  assert.equal(
    isSingletonPseudoSongEntry(
      { title: "ホログラム", artist: "NICO Touches the Walls", raw: "0:01 ホログラム / NICO Touches the Walls" },
      new Map([["ホログラム", { sourceCount: 1 }]]),
    ),
    false,
  );
});

test("source filter singleton pseudo-song helper uses title text for daily chatter", () => {
  const singletonStats = new Map([
    ["たすかる", { sourceCount: 1 }],
    ["はのぴょ〜ん", { sourceCount: 1 }],
    ["閉会式開始", { sourceCount: 1 }],
    ["大阪の話3海遊館", { sourceCount: 1 }],
    ["campusmode歌みたのこだわりポイント", { sourceCount: 1 }],
  ]);

  assert.equal(isSingletonPseudoSongEntry({ title: "たすかる", artist: "未記載", raw: "2:14:48 たすかる" }, singletonStats), true);
  assert.equal(isSingletonPseudoSongEntry({ title: "はのぴょ〜ん！", artist: "未記載", raw: "0:02:23 はのぴょ〜ん！" }, singletonStats), true);
  assert.equal(isSingletonPseudoSongEntry({ title: "閉会式開始", artist: "未記載", raw: "0:31:45 0:32:43 閉会式開始" }, singletonStats), true);
  assert.equal(isSingletonPseudoSongEntry({ title: "大阪の話③:海遊館", artist: "未記載", raw: "0:58:44 大阪の話③:海遊館" }, singletonStats), true);
  assert.equal(
    isSingletonPseudoSongEntry(
      { title: "Campus mode!!歌みたのこだわりポイント", artist: "未記載", raw: "1:32:15 Campus mode!!歌みたのこだわりポイント" },
      singletonStats,
    ),
    true,
  );
});

test("source filter drops same-second translated aliases only for bilingual source lists", () => {
  const songs = [
    { title: "ピースサイン", artist: "米津玄師", seconds: 741 },
    { title: "Peace Sign", artist: "Kenshi Yonezu", seconds: 741 },
    { title: "マリーゴールド", artist: "あいみょん", seconds: 1392 },
    { title: "Marigold", artist: "Aimyon", seconds: 1392 },
    { title: "Hello", artist: "Adele", seconds: 2000 },
  ];

  assert.deepEqual(
    dropSameSecondTranslatedAliasSongs(songs).map((song) => song.title),
    ["ピースサイン", "マリーゴールド", "Hello"],
  );
  assert.deepEqual(
    dropSameSecondTranslatedAliasSongs([
      { title: "オレンジ", artist: "7!!", seconds: 3043 },
      { title: "Orange", artist: "7!!", seconds: 3043 },
      { title: "Hello", artist: "Adele", seconds: 3300 },
    ]).map((song) => song.title),
    ["オレンジ", "Orange", "Hello"],
  );
});

test("accepted channel-discovery cleaner applies source-aware Noa rules", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accepted-clean-source-"));
  const filePath = path.join(dir, "accepted.json");
  fs.writeFileSync(
    filePath,
    `${JSON.stringify(
      {
        videos: [
          {
            videoId: "NOAPOLARIS1",
            title: "Noa Karaoke",
            channelName: "ノア・ポラリス -Noa Polaris-",
            channelHandle: "/@noa_polaris",
            songs: [
              { title: "自己紹介", artist: "Aimer", seconds: 1, time: "0:01" },
              { title: "Brave Shine", artist: "Aimer Start", seconds: 2, time: "0:02" },
              { title: "曲名教えてください", artist: "未記載", seconds: 3, time: "0:03", raw: "0:03 曲名教えてください" },
            ],
          },
        ],
      },
      null,
      2,
    )}\n`,
  );

  const result = cleanAcceptedFile(filePath, { write: true });
  const cleaned = JSON.parse(fs.readFileSync(filePath, "utf8"));
  assert.equal(result.songsBefore, 3);
  assert.equal(result.songsAfter, 1);
  assert.deepEqual(cleaned.videos[0].songs.map((song) => `${song.title} / ${song.artist}`), ["Brave Shine / Aimer"]);
});

test("source filter reads nested source context from import and cleaner callers", () => {
  assert.equal(
    isBlockedSongEntry(
      { title: "なれたん", artist: "未記載" },
      { candidate: { channelName: "なれたん Naraetan Ch.", channelHandle: "/@naraetanV" } },
    ),
    true,
  );
  assert.equal(
    isBlockedSongEntry(
      { title: "Song Title", artist: "未記載" },
      { sourceRecord: { channelName: "Riona Ch. 響咲リオナ - FLOW GLOW", channelHandle: "/@IsakiRiona" } },
    ),
    true,
  );
  assert.equal(
    isBlockedSongEntry(
      { title: "Song Title", artist: "Known Artist" },
      { sourceRecord: { channelName: "Riona Ch. 響咲リオナ - FLOW GLOW", channelHandle: "/@IsakiRiona" } },
    ),
    false,
  );
});

test("source filter removes section markers and cleans ordinal song prefixes", () => {
  assert.equal(isBlockedSongEntry({ title: "この曲について", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "待機", artist: "待补歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "歌い終えて", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "1個目！", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "曲終わり", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "Ending", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "结束", artist: "待补歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "結束", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "全曲结束", artist: "待補歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "opening", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "END", artist: "エンドカード" }), true);
  assert.equal(isBlockedSongEntry({ title: "オープニング", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "エンディング", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "歌唱開始時間", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "セットリスト", artist: "歌唱開始時間" }), true);
  assert.equal(isBlockedSongEntry({ title: "セトリ", artist: "Set List♬" }), true);
  assert.equal(isBlockedSongEntry({ title: "ED", artist: "お遊戯あり" }), true);
  assert.equal(isBlockedSongEntry({ title: "ED", artist: "うっかり" }), true);
  assert.equal(isBlockedSongEntry({ title: "ED", artist: "ちょっと待てぃ" }), true);
  assert.equal(isBlockedSongEntry({ title: "END", artist: "Cパート / 5月生写真チラ見せ" }), true);
  assert.equal(isBlockedSongEntry({ title: "くしゃみ", artist: "Sneeze" }), true);
  assert.equal(isBlockedSongEntry({ title: "助かる", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "ガチ恋距離助かる", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "くしゃみ助かる", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "くしゃみたすかるんだワ", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "圧助かる", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "ちゅたすかる", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "わたしの一番かわいいところ", artist: "未記載" }), false);
  assert.equal(isBlockedSongEntry({ title: "可愛いあの子が気にゐらない", artist: "未記載" }), false);
  assert.equal(isBlockedSongEntry({ title: "そして花になる ここすき", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "1on1&同期は", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "本日のサムネ", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "チューニング", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "NEW!", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "曲導入", artist: "コメント平和だね" }), true);
  assert.equal(isBlockedSongEntry({ title: "最近暑いね", artist: "曲導入" }), true);
  assert.equal(isBlockedSongEntry({ title: "提供", artist: "待補歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "おつウタノン", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "おつぜふぁ～ bye bye～", artist: "待补歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "せーの！おつひなーぽぽんぽんぽん", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "こんひなー", artist: "待補歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "おつはのちゅっちゅる〜！", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "次のバトンは香鳴ハノンちゃん", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "次はウタノンの嫁ハノンちゃん", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "雑談タイム", artist: "unknown" }), true);
  assert.equal(isBlockedSongEntry({ title: "TunamiPON", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "Tunami(PON)", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "再開", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "後半再開！", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "換気タイム", artist: "待补歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "_UTANO012; オケが止まった", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "100人達成！", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "222人に目標変更", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "A LELELELE", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "KP", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "ft", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "天Q", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "天Q天Q~~WO~~~", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "HI 天Q~", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "HAWAWA", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "BUAAAA", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "HE HE", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "E HO E HO", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "Set List", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "曲名", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "コメ「なれたんかわいい」", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "アンケート結果", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "喉が痛い", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "配信について", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "リクエストください", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "コメント欄", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "なれコールアンケート", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "歌詞考察", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "なれたん自己紹介", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "喉が痛い", artist: "配信について" }), true);
  assert.equal(isBlockedSongEntry({ title: "曲のリクエスト", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "曲のリクエスト", artist: "かくれんぼ" }), true);
  assert.equal(isBlockedSongEntry({ title: "「楓」という曲の歌い方について", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "KICKBACKという曲の歌い方について", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "新しい衣装について", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "劇場版コナンについて", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "パレプロについて", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "パレプロについて", artist: "てんりちゃん初めまして" }), true);
  assert.equal(isBlockedSongEntry({ title: "今日のリレーメンバーについて", artist: "前半" }), true);
  assert.equal(isBlockedSongEntry({ title: "白玖ウタノさんについてお話し", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "のあち枠配信画面/モールスについて", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "実は Part1 がありました", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "お知らせその1", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "お知らせその2", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "嬉しいお知らせがあることのお知らせ", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "嬉しいお知らせ", artist: "Good news" }), true);
  assert.equal(isBlockedSongEntry({ title: "悲しいお知らせ", artist: "Sad News" }), true);
  assert.equal(isBlockedSongEntry({ title: "本編終了！", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "同接100人達成🎉", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "同接150人突破", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "同接250人達成おめでとう!", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "∟1:56:11 同接200人達成！", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "BGM切り忘れにやっときづいたわたし", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "a.m. Jazz BGM【気分が整う朝ジャズ】", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "新しいBGM", artist: "New Background Music" }), true);
  assert.equal(isBlockedSongEntry({ title: "BGM変更", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "お知らせタイム", artist: "Announcement time" }), true);
  assert.equal(isBlockedSongEntry({ title: "明日の配信のお知らせ", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "縦型配信の機能", artist: "Vertical streaming features" }), true);
  assert.equal(isBlockedSongEntry({ title: "配信前のアクシデント", artist: "Pre-stream accident" }), true);
  assert.equal(isBlockedSongEntry({ title: "配信前のアクシデントの原因", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "配信前のアクシデントの原因", artist: "Cause pre-stream accident" }), true);
  assert.equal(isBlockedSongEntry({ title: "ハノメシ、Hanon Ch.コミュニティは帰るべき場所", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "明日夢かなえ入場", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "曲入り前の解説", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "チューニング入ります", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "居酒屋で聞いて知った曲", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "なれコール Part4", artist: "Narae-Encore Part 4" }), true);
  assert.equal(isBlockedSongEntry({ title: "なれコール", artist: "Narae Encore" }, { channelName: "なれたん Naraetan Ch.", channelHandle: "/@naraetanV" }), true);
  assert.equal(isBlockedSongEntry({ title: "ダブルなれコール", artist: "Double Nara encore" }, { channelName: "なれたん Naraetan Ch.", channelHandle: "/@naraetanV" }), true);
  assert.equal(isBlockedSongEntry({ title: "アルコール", artist: "なれコール" }, { channelName: "なれたん Naraetan Ch.", channelHandle: "/@naraetanV" }), true);
  assert.equal(isBlockedSongEntry({ title: "無料で聞けるなれコールPart2", artist: "Free NaraEncore Part 2" }), true);
  assert.equal(isBlockedSongEntry({ title: "なれコールで10曲歌ったら面白いよね", artist: "It would be funny to sing 10 songs just from Narae Encore, right?" }), true);
  assert.equal(isBlockedSongEntry({ title: "なれコールはパスでもいいよ", artist: "Should I don’t nara-encore?" }), true);
  assert.equal(isBlockedSongEntry({ title: "【チームみらい第一回党大会】記者会見ライブ配信┃ 2026年7月18日", artist: "土" }), true);
  assert.equal(isBlockedSongEntry({ title: "EndingPart", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "本日の目標", artist: "24694人スタート" }), true);
  assert.equal(isBlockedSongEntry({ title: "Live2D新衣装お披露目 サムネ公開", artist: "※新衣装成分2%含む" }), true);
  assert.equal(isBlockedSongEntry({ title: "OPトーク", artist: "背景/星空" }), true);
  assert.equal(isBlockedSongEntry({ title: "待機OPstart", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "雑談 / 気温の変化と家の間取りの話", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "ラモンちゃんのスーパーチャット", artist: "Lamon-chan's superchat" }), true);
  assert.equal(isBlockedSongEntry({ title: "スーパーチャットは腐る", artist: "Super Chats can expire" }), true);
  assert.equal(isBlockedSongEntry({ title: "Superchat", artist: "Membership readings and chatting Start□" }), true);
  assert.equal(isBlockedSongEntry({ title: "read super chat", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "(Purple Superchat!)", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "(Comments Ranking!)", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: 'comment "Lamonchan also sing this song in encore today too."', artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "despite not understanding most of it was adorable! Also huge props to the one who actually translated my comment for her at", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "Right before signing off, a 'roadside station' comment leaves Sora", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "i come back to this sometimes and i fall in love again every time, it's so soothing and beautiful, you will always be my oshi kanae", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "Ending", artist: "Known Artist" }), false);
  assert.equal(isBlockedSongEntry({ title: "Opening", artist: "Known Artist" }), false);
  assert.equal(isBlockedSongEntry({ title: "Open Your Eyes", artist: "Guano Apes" }), false);
  assert.equal(isBlockedSongEntry({ title: "ENDLESS STORY", artist: "REIRA starring YUNA ITO" }), false);
  assert.equal(isBlockedSongEntry({ title: "Never Ending Story", artist: "Limahl" }), false);
  assert.equal(isBlockedSongEntry({ title: "START:DASH!!", artist: "μ's" }), false);
  assert.equal(isBlockedSongEntry({ title: "おつかれさまの国", artist: "斉藤和義" }), false);
  assert.equal(isBlockedSongEntry({ title: "星座になれたら", artist: "結束バンド" }), false);
  assert.equal(isBlockedSongEntry({ title: "START", artist: "レフティーモンスターP feat. Lily" }), false);
  assert.equal(isBlockedSongEntry({ title: "StaRt", artist: "Mrs. GREEN APPLE" }), false);
  assert.equal(isBlockedSongEntry({ title: "START!! True dreams", artist: "Liella!" }), false);
  assert.equal(isBlockedSongEntry({ title: "Feeling Heart(ワンコーラス)", artist: "中司雅美" }), false);
  assert.equal(isBlockedSongEntry({ title: "プレイバック Part2", artist: "山口百恵" }), false);
  assert.equal(isBlockedSongEntry({ title: "新時代 (ウタ from ONE PIECE FILM RED)", artist: "Ado" }), false);
  assert.equal(isBlockedSongEntry({ title: "Happiness on the Table", artist: "Hanon" }), false);
  assert.equal(isBlockedSongEntry({ title: "M@STERPIECE", artist: "765PRO ALLSTARS" }), false);
  assert.equal(isBlockedSongEntry({ title: "ダイアモンド クレバス", artist: "シェリル・ノーム starring May'n" }), false);
  assert.equal(isBlockedSongEntry({ title: "Comment te dire adieu", artist: "Françoise Hardy" }), false);
  assert.equal(isBlockedSongEntry({ title: "天Q", artist: "Known Artist" }), false);
  assert.equal(isBlockedSongEntry({ title: "はじまりはいつも雨", artist: "未記載" }), false);
  assert.equal(isBlockedSongEntry({ title: "コメ「残り96曲ですね?」", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "アンケート (なれたんを家族に例えると)", artist: "Poll: If Narae-tan was family" }), true);
  assert.equal(isBlockedSongEntry({ title: "（去年のなれたん）譲り合い精神がないの？", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "なれたんに褒められたいハネダン達", artist: "Hanedans Who Want Praise from Naretan" }), true);
  assert.equal(isBlockedSongEntry({ title: "なれたんの身長が低いって言いたいの?", artist: "Are you trying to say Narae-tan is short?" }), true);
  assert.equal(isBlockedSongEntry({ title: "楽しみにしてろよ!", artist: "練習後のなれたんを" }), true);
  assert.equal(isBlockedSongEntry({ title: "【さぁ】「さぁだけにSURFACE」", artist: "なれたんギャグ" }), true);
  assert.equal(isBlockedSongEntry({ title: "【雑談】リクエスト確認", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "（去年のなれたん）譲り合い精神がないの？", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "初めて日本の病院に行ってきました", artist: "I Went to a Japanese Hospital for the First Time" }), true);
  assert.equal(isBlockedSongEntry({ title: "韓国のちゃんぽん", artist: "Korean Jjamppong" }), true);
  assert.equal(isBlockedSongEntry({ title: "音楽停止（クリックミス）", artist: "Music stops (accidental click)" }), true);
  assert.equal(isBlockedSongEntry({ title: "FとPの発音", artist: "Pronunciation of F and P" }), true);
  assert.equal(isBlockedSongEntry({ title: "食あたり", artist: "Food Poisoning" }), true);
  assert.equal(isBlockedSongEntry({ title: "お茶を飲みながら逆立ち", artist: "Handstand While Drinking Tea" }), true);
  assert.equal(isBlockedSongEntry({ title: "おすすめの曲紹介", artist: "Song Recommendations" }), true);
  assert.equal(isBlockedSongEntry({ title: "上野公園の桜", artist: "Cherry Blossoms at Ueno Park", raw: "00:12:15 上野公園の桜 / Cherry Blossoms at Ueno Park" }), true);
  assert.equal(isBlockedSongEntry({ title: "食べ放題", artist: "All-You-Can-Eat", raw: "01:37:53 食べ放題 / All-You-Can-Eat" }), true);
  assert.equal(isBlockedSongEntry({ title: "歯磨き後のうがい", artist: "Rinsing After Brushing My Teeth", raw: "01:28:49 歯磨き後のうがい / Rinsing After Brushing My Teeth" }), true);
  assert.equal(isBlockedSongEntry({ title: "テーピングと湿布", artist: "Taping and Pain Relief Patches", raw: "00:17:36 テーピングと湿布 / Taping and Pain Relief Patches" }), true);
  assert.equal(isBlockedSongEntry({ title: "一応謝ろう", artist: "Let Me Apologize Just in Case", raw: "02:06:42 一応謝ろう / Let Me Apologize Just in Case" }), true);
  assert.equal(isBlockedSongEntry({ title: "今日の衣装と髪型", artist: "Today’s Outfit and Hairstyle", raw: "00:35:35 今日の衣装と髪型 / Today’s Outfit and Hairstyle" }), true);
  assert.equal(isBlockedSongEntry({ title: "クイズタイム（スイスのモルモット）", artist: "Quiz Time (Swiss Guinea Pigs)", raw: "00:57:05 クイズタイム（スイスのモルモット） / Quiz Time (Swiss Guinea Pigs)" }), true);
  assert.equal(isBlockedSongEntry({ title: "韓国の職場の雰囲気", artist: "Workplace Atmosphere in Korea", raw: "00:26:16 韓国の職場の雰囲気 / Workplace Atmosphere in Korea" }), true);
  assert.equal(isBlockedSongEntry({ title: "ようこそボロアパート", artist: "Welcome to My Run-Down Apartment", raw: "02:26:30 ようこそボロアパート / Welcome to My Run-Down Apartment" }), true);
  assert.equal(isBlockedSongEntry({ title: "巻き舌と若本規夫さん", artist: "Rolled R’s and Norio Wakamoto", raw: "03:31:04 巻き舌と若本規夫さん / Rolled R’s and Norio Wakamoto" }), true);
  assert.equal(isBlockedSongEntry({ title: "恋ダンスをするネンドウ君", artist: "Nendou Doing the “Koi Dance”", raw: "03:47:46 恋ダンスをするネンドウ君 / Nendou Doing the “Koi Dance”" }), true);
  assert.equal(isBlockedSongEntry({ title: "集中してない人を麻痺させる", artist: "Paralyze People Who Aren’t Paying Attention", raw: "00:50:35 集中してない人を麻痺させる / Paralyze People Who Aren’t Paying Attention" }), true);
  assert.equal(isBlockedSongEntry({ title: "缶をマイクに", artist: "Using a Can as a Microphone", raw: "00:22:13 缶をマイクに / Using a Can as a Microphone" }), true);
  assert.equal(isBlockedSongEntry({ title: "チィポ（カワハギの干物）", artist: "Chi-po (Dried Filefish)", raw: "00:28:18 チィポ（カワハギの干物） / Chi-po (Dried Filefish)" }), true);
  assert.equal(isBlockedSongEntry({ title: "あなたのお金を数えましょう", artist: "Let’s Count Your Money", raw: "01:01:09 あなたのお金を数えましょう / Let’s Count Your Money" }), true);
  assert.equal(isBlockedSongEntry({ title: "お前は人の心ってもんがないのか", artist: "Don’t You Have a Heart?", raw: "01:08:39 お前は人の心ってもんがないのか / Don’t You Have a Heart?" }), true);
  assert.equal(isBlockedSongEntry({ title: "体がバグる", artist: "My Body Is Bugging Out", raw: "01:18:47 体がバグる / My Body Is Bugging Out" }), true);
  assert.equal(isBlockedSongEntry({ title: "著作権の問題でミュートされています", artist: "Muted Due to Copyright Issues", raw: "01:40:09 著作権の問題でミュートされています / Muted Due to Copyright Issues" }), true);
  assert.equal(isBlockedSongEntry({ title: "みんな恋愛運が必要だ", artist: "Everyone Needs Good Luck in Love", raw: "02:11:27 みんな恋愛運が必要だ / Everyone Needs Good Luck in Love" }), true);
  assert.equal(isBlockedSongEntry({ title: "料理開始", artist: "Cooking starts", raw: "00:12:10 料理開始 / Cooking starts" }), true);
  assert.equal(isBlockedSongEntry({ title: "JOYSOUND", artist: "未記載", raw: "00:01:00 JOYSOUND" }), true);
  assert.equal(isBlockedSongEntry({ title: "AFK (away from keyboard)", artist: "未記載", raw: "03:36:05 03:38:51 AFK (away from keyboard)" }), true);
  assert.equal(isBlockedSongEntry({ title: "ペットショップ", artist: "Pet Shop", raw: "01:58:12 ペットショップ / Pet Shop" }), true);
  assert.equal(isBlockedSongEntry({ title: "ドンキホーテのラー油", artist: "Donki Hote’s Chili Oil", raw: "01:47:22 ドンキホーテのラー油 / Donki Hote’s Chili Oil" }), true);
  assert.equal(isBlockedSongEntry({ title: "ケンタッキーとバーガーキング", artist: "KFC and Burger King", raw: "01:06:15 ケンタッキーとバーガーキング / KFC and Burger King" }), true);
  assert.equal(isBlockedSongEntry({ title: "切り抜き酒のラベル", artist: "Clip-Style Sake Label", raw: "02:07:56 切り抜き酒のラベル / Clip-Style Sake Label" }), true);
  assert.equal(isBlockedSongEntry({ title: "春が嫌いな人", artist: "People Who Hate Spring", raw: "00:18:38 春が嫌いな人 / People Who Hate Spring" }), true);
  assert.equal(isBlockedSongEntry({ title: "カンニング（新しく覚えてきた曲を再確認）", artist: "Cheating (Rechecking a Newly Learned Song)", raw: "00:42:54 カンニング（新しく覚えてきた曲を再確認） / Cheating (Rechecking a Newly Learned Song)" }), true);
  assert.equal(isBlockedSongEntry({ title: "セトリは概要欄です", artist: "Setlist is in the description", raw: "01. セトリは概要欄です / Setlist is in the description" }), true);
  assert.equal(isBlockedSongEntry({ title: "初見さんいらっしゃい", artist: "Welcome first-time viewers", raw: "00:12:00 初見さんいらっしゃい / Welcome first-time viewers" }), true);
  assert.equal(isBlockedSongEntry({ title: "次の曲はまだ決まってない", artist: "The next song has not been decided", raw: "00:13:00 次の曲はまだ決まってない / The next song has not been decided" }), true);
  assert.equal(isBlockedSongEntry({ title: "曲名教えてください", artist: "未記載", raw: "00:14:00 曲名教えてください" }), true);
  assert.equal(isBlockedSongEntry({ title: "雑談タイム!", artist: "未記載", raw: "01:00:00 雑談タイム!" }), true);
  assert.equal(isBlockedSongEntry({ title: "新しいOP画面", artist: "未記載", raw: "00:02:10 新しいOP画面" }), true);
  assert.equal(isBlockedSongEntry({ title: "EDトーク", artist: "未記載", raw: "02:00:00 EDトーク" }), true);
  assert.equal(isBlockedSongEntry({ title: "休憩&雑談タイム", artist: "未記載", raw: "01:20:00 休憩&雑談タイム" }), true);
  assert.equal(isBlockedSongEntry({ title: "カンニングタイムPart2", artist: "未記載", raw: "00:40:00 カンニングタイムPart2" }), true);
  assert.equal(isBlockedSongEntry({ title: "END", artist: "Cパート", raw: "0:31:24 END / Cパート" }), true);
  assert.equal(isBlockedSongEntry({ title: "エンドカード", artist: "Cパート", raw: "2:24:02 エンドカード(Cパート" }), true);
  assert.equal(isBlockedSongEntry({ title: "Baby Noa Polaris)", artist: "未記載" }, { channelName: "ノア・ポラリス -Noa Polaris-", channelHandle: "/@noa_polaris" }), true);
  assert.equal(
    isBlockedSongEntry({ title: "Noah’s Ark デジタルフラワースタンドのお礼", artist: "未記載" }, { channelName: "Noa Polaris", channelHandle: "/@noa_polaris" }),
    true,
  );
  assert.equal(isBlockedSongEntry({ title: "トークパート①", artist: "自己紹介" }, { channelName: "Noa Polaris" }), true);
  assert.equal(isBlockedSongEntry({ title: "自己紹介", artist: "トークパート①" }, { channelHandle: "/@noa_polaris" }), true);
  assert.equal(isBlockedSongEntry({ title: "自己紹介", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "自己紹介", artist: "Known Artist" }), false);
  assert.equal(isBlockedSongEntry({ title: "星座になれたら", artist: "結束バンド" }), false);
  assert.equal(isBlockedSongEntry({ title: "晩餐歌", artist: "tuki.", raw: "1:04:22 晩餐歌 / Bansanka (tuki.)" }), false);
  assert.equal(isBlockedSongEntry({ title: "花になって", artist: "緑黄色社会" }), false);
  assert.equal(isBlockedSongEntry({ title: "晴る", artist: "ヨルシカ" }), false);

  assert.equal(cleanSongTitleNoise("01| ハートアンドハート"), "ハートアンドハート");
  assert.equal(cleanSongTitleNoise("8.32"), "8.32");
  assert.equal(cleanSongTitleNoise("2.500♪"), "2.500♪");
  assert.equal(cleanSongTitleNoise("02.441"), "441");
  assert.equal(cleanSongTitleNoise("01.1時間"), "1時間");
  assert.equal(cleanSongTitleNoise("07.3月9日"), "3月9日");
  assert.equal(cleanSongTitleNoise("13.05410-(ん)"), "05410-(ん)");
  assert.equal(cleanSongTitleNoise("28.366日"), "366日");
  assert.equal(cleanSongTitleNoise("01. Song"), "Song");
  assert.equal(cleanSongTitleNoise("No01. Honey♥Come!!"), "Honey♥Come!!");
  assert.equal(cleanSongTitleNoise("27;0:11:02 エマ"), "エマ");
  assert.equal(cleanSongTitleNoise("01≫アンノウン・マザーグース"), "アンノウン・マザーグース");
  assert.equal(cleanSongTitleNoise("02≫テオ"), "テオ");
  assert.equal(cleanSongTitleNoise("꒱‬ 01. 初恋サイダー"), "初恋サイダー");
  assert.equal(cleanSongTitleNoise("꒱‬ 03. ブルーハワイレモン"), "ブルーハワイレモン");
  assert.equal(cleanSongTitleNoise("②どんな色が好き"), "どんな色が好き");
  assert.equal(cleanSongTitleNoise("③クリープ"), "クリープ");
  assert.equal(cleanSongTitleNoise("10曲目   Brave Shine"), "Brave Shine");
  assert.equal(cleanSongTitleNoise("3 01. 初恋サイダー"), "初恋サイダー");
  assert.equal(cleanSongTitleNoise("No Logic"), "No Logic");
  assert.equal(cleanSongTitleNoise("NO, Thank You!"), "NO, Thank You!");
  assert.equal(cleanSongTitleNoise("No.1"), "No.1");
  assert.equal(cleanSongTitleNoise("Re;fract"), "Re;fract");
  assert.deepEqual(normalizeSongEntry({ title: "02| キュートなキューたい", artist: "CUTIE STREET" }), {
    title: "キュートなキューたい",
    artist: "CUTIE STREET",
  });
  assert.deepEqual(normalizeSongEntry({ title: "01≫アンノウン・マザーグース", artist: "wowaka" }), {
    title: "アンノウン・マザーグース",
    artist: "wowaka",
  });

  assert.equal(isBlockedSongEntry({ title: "閉会式", artist: "待补歌手" }), true);

  assert.equal(isLikelyNonSongEntry({ title: "END", artist: "unknown" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "Opening Talk", artist: "未記載" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "Ending Talk", artist: "unknown" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "本編終了", artist: "未記載" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "结束", artist: "待补歌手" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "結束", artist: "未記載" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "ENDLESS STORY", artist: "REIRA starring YUNA ITO" }), false);
  assert.equal(isLikelyNonSongEntry({ title: "Pretender", artist: "Official髭男dism" }), false);
  assert.equal(isLikelyNonSongEntry({ title: "spending", artist: "Known Artist" }), false);
  assert.equal(isLikelyNonSongEntry({ title: "Ending", artist: "Known Artist" }), false);
  assert.equal(isLikelyNonSongEntry({ title: "セトリは概要欄です", artist: "Setlist is in the description", raw: "01. セトリは概要欄です / Setlist is in the description" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "新しいBGM", artist: "New Background Music", raw: "01:00 新しいBGM / New Background Music" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "お知らせタイム", artist: "Announcement time", raw: "01:00 お知らせタイム / Announcement time" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "ハノメシ、Hanon Ch.コミュニティは帰るべき場所", artist: "未記載" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "トークパート①", artist: "自己紹介" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "自己紹介", artist: "未記載" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "自己紹介", artist: "Known Artist" }), false);
  assert.equal(isLikelyNonSongEntry({ title: "自己紹介", artist: "Aimer" }, { channelName: "Noa Polaris" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "OPトーク", artist: "背景/星空" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "待機OPstart", artist: "未記載" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "雑談 / 買ったお米に虫が湧いた話", artist: "未記載" }), true);
  assert.equal(isLikelyNonSongEntry({ title: "START", artist: "愛内里菜", raw: "0:11 START / 愛内里菜" }), false);
  assert.equal(isLikelyNonSongEntry({ title: "Opening", artist: "Known Artist", raw: "0:12 Opening / Known Artist" }), false);
  assert.equal(isBlockedSongEntry({ title: "閉会式も見てください", artist: "待补歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "1を手で表現した", artist: "待补歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "2周年記念お写真公開！", artist: "待补歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "〜3Dライブ開催決定!!!!", artist: "待补歌手" }), true);
  assert.equal(isBlockedSongEntry({ title: "3Dお披露目でスタンドマイク回したかった", artist: "永ちゃんやりたい" }), true);
  assert.equal(isBlockedSongEntry({ title: "8", artist: "29(土) ワンマンライブ開催！＆クラファン開催中！(追加ゴール)" }), true);
  assert.equal(isBlockedSongEntry({ title: "7", artist: "13（月）ニコニコ生放送デビュー配信" }), true);
  assert.equal(isBlockedSongEntry({ title: "1", artist: "3の純情な感情", raw: "0:01 1/3の純情な感情" }), true);
  assert.equal(isBlockedSongEntry({ title: "01", artist: "ハートアンドハート(Heart and Heart) | 苺咲べりぃ(Maisaki Berry)" }), true);
  assert.equal(isBlockedSongEntry({ title: "27", artist: "SUPER BEAVER（💡）" }), false);
  assert.equal(isBlockedSongEntry({ title: "8.32", artist: "*Luna" }), false);
  assert.equal(isBlockedSongEntry({ title: "1.0", artist: "amazarashi" }), false);

  const payload = {
    source: { name: "fixture" },
    groups: {
      "72h": {
        items: [
          {
            ...video("dirty", "音ノ乃のの / NononoNono", "歌枠"),
            songs: [
              { title: "この曲について", artist: "未記載", seconds: 721, time: "0:12:01" },
              { title: "1個目！", artist: "未記載", seconds: 3824, time: "1:03:44" },
              { title: "最近暑いね", artist: "曲導入", seconds: 834, time: "0:13:54" },
              { title: "おつウタノン", artist: "未記載", seconds: 7967, time: "2:12:47" },
              { title: "Tunami(PON)", artist: "未記載", seconds: 1739, time: "0:28:59" },
              { title: "再開", artist: "待补歌手", seconds: 1975, time: "0:32:55" },
              { title: "8", artist: "29(土) ワンマンライブ開催！＆クラファン開催中！(追加ゴール)", seconds: 2000, time: "0:33:20" },
              { title: "コメ「喉が痛い」", artist: "未記載", seconds: 2100, time: "0:35:00" },
              { title: "リクエスト受付中", artist: "未記載", seconds: 2110, time: "0:35:10" },
              { title: "なれコールアンケート", artist: "未記載", seconds: 2115, time: "0:35:15" },
              { title: "02| キュートなキューたい", artist: "CUTIE STREET", seconds: 1361, time: "0:22:41" },
              { title: "Opening", artist: "Known Artist", seconds: 2120, time: "0:35:20" },
            ],
          },
        ],
      },
    },
  };

  const filtered = filterPayloadBlockedSources(payload);

  assert.deepEqual(filtered.groups["72h"].items[0].songs, [
    { title: "キュートなキューたい", artist: "CUTIE STREET", seconds: 1361, time: "0:22:41" },
    { title: "Opening", artist: "Known Artist", seconds: 2120, time: "0:35:20" },
  ]);
  assert.equal(filtered.source.clientFilteredBlockedSongCount, 10);
  assert.equal(filtered.source.clientNormalizedSongCount, 1);
});

test("source filter keeps title-only songs in artist-rich lists while removing explicit noise", () => {
  const artistRows = Array.from({ length: 8 }, (_, index) => ({
    title: `Song ${index + 1}`,
    artist: `Artist ${index + 1}`,
    seconds: index + 1,
    time: `0:00:0${index + 1}`,
  }));
  const titleOnlyRows = [
    { title: "夜に駆ける", artist: "未記載", seconds: 226, time: "0:03:46" },
    { title: "群青", artist: "未記載", seconds: 492, time: "0:08:12" },
  ];
  const mixedSongs = [
    ...titleOnlyRows,
    { title: "222人に目標変更", artist: "未記載", seconds: 12671, time: "3:31:11" },
    ...artistRows,
  ];

  const payload = {
    source: { name: "fixture" },
    groups: {
      "72h": {
        items: [
          { videoId: "AAAAAAAAAAA", title: "mixed", channelName: "A", songs: mixedSongs },
          {
            videoId: "BBBBBBBBBBB",
            title: "title only",
            channelName: "B",
            songs: [
              { title: "タッチ", artist: "未記載", seconds: 1, time: "0:00:01" },
              { title: "ラムのラブソング", artist: "未記載", seconds: 2, time: "0:00:02" },
              { title: "ジェミニ", artist: "未記載", seconds: 3, time: "0:00:03" },
            ],
          },
        ],
      },
    },
  };

  const filtered = filterPayloadBlockedSources(payload);
  assert.deepEqual(
    filtered.groups["72h"].items[0].songs.map((song) => song.title),
    [...titleOnlyRows, ...artistRows].map((song) => song.title),
  );
  assert.deepEqual(
    filtered.groups["72h"].items[1].songs.map((song) => song.title),
    ["タッチ", "ラムのラブソング", "ジェミニ"],
  );
  assert.equal(filtered.source.clientFilteredBlockedSongCount, 1);
});

test("source filter drops only unknown-artist rows from Riona channel", () => {
  const rionaSource = {
    videoId: "ZEAgcWCnkwQ",
    channelName: "Riona Ch. 響咲リオナ - FLOW GLOW",
    channelUrl: "https://www.youtube.com/@IsakiRiona",
  };
  assert.equal(isChannelScopedUnknownArtistDirtySong({ title: "花に亡霊", artist: "未記載" }, rionaSource), true);
  assert.equal(isChannelScopedUnknownArtistDirtySong({ title: "花に亡霊", artist: "ヨルシカ" }, rionaSource), false);
  assert.equal(isChannelScopedUnknownArtistDirtySong({ title: "花に亡霊", artist: "未記載" }, { channelName: "Other Channel" }), false);

  const payload = {
    source: { name: "fixture" },
    groups: {
      "72h": {
        items: [
          {
            ...rionaSource,
            title: "Riona karaoke",
            songs: [
              { title: "花に亡霊", artist: "未記載", seconds: 145, time: "0:02:25" },
              { title: "自己肯定感がドンドン上がってる", artist: "未記載", seconds: 3362, time: "0:56:02" },
              { title: "花に亡霊", artist: "ヨルシカ", seconds: 4000, time: "1:06:40" },
            ],
          },
          {
            videoId: "SAFE0000001",
            channelName: "Other Channel",
            title: "Other karaoke",
            songs: [{ title: "花に亡霊", artist: "未記載", seconds: 145, time: "0:02:25" }],
          },
        ],
      },
    },
  };

  const filtered = filterPayloadBlockedSources(payload);
  assert.deepEqual(
    filtered.groups["72h"].items.flatMap((item) => item.songs.map((song) => `${item.videoId}:${song.title} / ${song.artist}`)),
    ["ZEAgcWCnkwQ:花に亡霊 / ヨルシカ", "SAFE0000001:花に亡霊 / 未記載"],
  );
  assert.equal(filtered.source.clientFilteredBlockedSongCount, 2);
});

test("source filter drops unknown-artist self references without blocking real songs", () => {
  const source = {
    videoId: "SELFREF0001",
    channelName: "Naretan Ch. なれたん",
    channelHandle: "@naretan",
  };

  assert.equal(isSelfReferentialChannelTitle("なれたん", source), true);
  assert.equal(isSelfReferentialChannelTitle("Naretan", source), true);
  assert.equal(isBlockedSongEntry({ title: "なれたん", artist: "未記載" }, source), true);
  assert.equal(isBlockedSongEntry({ title: "Naretan", artist: "未記載" }, source), true);
  assert.equal(isBlockedSongEntry({ title: "Naretan", artist: "Known Artist" }, source), false);
  assert.equal(isBlockedSongEntry({ title: "START", artist: "愛内里菜" }, source), false);
});

test("source filter applies import noise rules without blocking similar real songs", () => {
  const kisakiSource = {
    videoId: "KISAKI00001",
    channelName: "妃玖 - kisaki",
    channelHandle: "/@%E5%A6%83%E7%8E%96-kisaki",
    channelUrl: "https://www.youtube.com/@%E5%A6%83%E7%8E%96-kisaki",
  };

  assert.equal(isBlockedSongEntry({ title: "あなたへ贈る歌", artist: "erica" }, kisakiSource), true);
  assert.equal(
    isBlockedSongEntry(
      {
        title: "ちるえも、こそこそ話",
        artist: "就寝させない爆音EDテーマ",
        raw: "0:32 ちるえも、こそこそ話 / 就寝させない爆音EDテーマ",
      },
      kisakiSource,
    ),
    true,
  );
  assert.equal(
    isBlockedSongEntry(
      {
        title: "メンシが取れてる、、、悲しい",
        artist: "の事情",
        raw: "0:33 メンシが取れてる、、、悲しい / の事情",
      },
      kisakiSource,
    ),
    true,
  );
  assert.equal(isBlockedSongEntry({ title: "あなたへ贈る歌", artist: "erica" }, { channelName: "Other Channel" }), false);
  assert.equal(isBlockedSongEntry({ title: "piano streaming", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "ピアノ演奏", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "クラリネット", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "フルート", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "生演奏", artist: "未記載" }), true);
  assert.equal(isBlockedSongEntry({ title: "Piano Man", artist: "Billy Joel" }), false);
  assert.equal(isBlockedSongEntry({ title: "ピアノ", artist: "Known Artist" }), false);
  assert.equal(isBlockedSongEntry({ title: "START", artist: "愛内里菜" }), false);
});

function video(videoId, channelName, title) {
  return {
    videoId,
    channelName,
    title,
    songs: [{ title, artist: "未記載", seconds: 1, time: "0:00:01" }],
  };
}

test("keeps the documented LENA PARK rendition without admitting English glosses", () => {
  const raw = "11:45 祈り〜You Raise Me Up〜";
  for (const title of ["祈り〜You Raise Me Up〜", "祈り～You Raise Me Up", "祈り~You Raise Me Up"]) {
    const song = { title, artist: "LENA PARK", raw };
    assert.equal(isBlockedSongEntry(song), false);
    assert.equal(isLikelyNonSongEntry(song), false);
  }
  assert.equal(isBlockedSongEntry({ title: "祈り〜You Raise Me Up〜", artist: "Amusement Park", raw }), true);
  assert.equal(isLikelyNonSongEntry({ title: "告知", artist: "LENA PARK", raw: "11:44 告知" }), true);
});
