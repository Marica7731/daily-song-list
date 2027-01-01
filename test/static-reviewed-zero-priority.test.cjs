const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { hashNormalizedText, loadCurationContext } = require("../scripts/curation");
const { persistCompleted, reconcileChannelSetlistImports } = require("../scripts/static/collect-and-build");
const ids = ["A7MfOICxXeM", "XnfwWrKF2Z0"];
const allRecords = loadCurationContext().overrides.records;
const fixtureRules = ids.map((id) => allRecords.find((r) =>
  r.videoId === id && r.action === "drop_entry" && r.reason === "confirmed_non_song_chapter"));
const raw = "帰宅、今回の学び(2026/11/18 20:30)";
const rows = ids.map((id, i) => ({
  videoId: id,
  title: ["東京30人弾き語り打ち上げステージ", "OHORI123 アコギ/ギター/トーク/弾き語り配信"][i],
  channelName: ["青山月見ル君想フ - MoonRomantic", "創弾き語り OHORI123（OHORI123）"][i],
  channelId: ["UCRFl2fmHm-_hnMJeuuW_mQw", "UC5kLyea2wrmLLyAZbjwUN3g"][i],
  songs: [{
    occurrenceId: `${id}:20:1230`,
    sourceId: `description:${id}:2aeeecbc200ce905`,
    sourceHash: hashNormalizedText(raw),
    seconds: 1230, raw, title: "帰宅、今回の学び(2026/11/18", artist: "",
  }],
}));
const NOW = "2027-01-01T00:00:00Z";
const ordinary = "ordinary123";
const existing = "retrypool12";
const valid = "validsong12";
const nativeRepair = (videoId) => ({videoId,sourceGroup:"static_repair",sourceGroups:["static_repair"],snapshotId:"repair-20261231T000000Z",sourceUrl:`https://www.youtube.com/watch?v=${videoId}`});
const write = (filename, data) => {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, JSON.stringify(data));
};
function run(t, {videos = rows, queue = [], priority = ids, processed = ids, noSongAttempts = {}, cap = 240, limit = 60, imports = [], badCuration = null, expectedFailure = false, staleSchema = false, malformedDay = false} = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "native-review-retry-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dataRoot = path.join(tmp, "data/static/v1");
  const rawPath = path.join(dataRoot, "days/2026-11-18.json");
  const statePath = path.join(dataRoot, "state.json");
  const priorityPath = path.join(dataRoot, "recovery/priority-ids.json");
  write(rawPath, { videos });
  if (malformedDay) write(path.join(dataRoot, "days/2026-11-19.json"), {});
  const rawBefore = fs.readFileSync(rawPath);
  write(statePath, { processedVideoIds: processed, queue, noSongAttemptsSchema: staleSchema ? 1 : 2, noSongAttempts });
  write(priorityPath, priority);
  for (let i=0;i<imports.length;i++) write(path.join(dataRoot, "imports", `test-${i}.json`), imports[i]);
  let script = path.resolve(__dirname, "../scripts/static/repair-dropped.js");
  if (badCuration !== null) {
    // Isolate the corrupt/missing config from both the actual checkout and all
    // concurrently running tests. Copy only the referenced module closure.
    const project = path.join(tmp,"isolated-project");
    for (const name of ["scripts/static/repair-dropped.js","scripts/static/no-song-retry.js","scripts/static/channel-setlist-imports.js",
      "scripts/curation.js","scripts/entry-repair.js","scripts/blocked-vtuber-utils.js",
      "assets/ranking-utils.js","assets/source-filter.js","assets/frontend-utils.js",
      "config/non-song-rules.json","config/blocked-vtuber-channels.json",
      "config/blocked-vtuber-local-channels.json","config/reviewed-static-setlist-additions.json"]) {
      const dst=path.join(project,name);fs.mkdirSync(path.dirname(dst),{recursive:true});
      fs.copyFileSync(path.resolve(__dirname,"..",name),dst);
    }
    if (badCuration !== "missing") fs.writeFileSync(path.join(project,"config/curation-overrides.json"),badCuration);
    script=path.join(project,"scripts/static/repair-dropped.js");
  }
  function pass() {
    const child = spawnSync(process.execPath, [script], {
      env: {...process.env, STATIC_DATA_ROOT:dataRoot, STATIC_NOW:NOW,
        STATIC_REPAIR_QUEUE_CAP:String(cap), STATIC_REPAIR_SEED_LIMIT:String(limit)},
      encoding:"utf8",timeout:20000,
    });
    if(expectedFailure) {
      assert.notEqual(child.status,0,"strict import validation must abort");
      assert.deepEqual(fs.readFileSync(rawPath),rawBefore);
      return {state:JSON.parse(fs.readFileSync(statePath)),priority:JSON.parse(fs.readFileSync(priorityPath)),stderr:child.stderr};
    }
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(fs.readFileSync(rawPath), rawBefore);
    return {state:JSON.parse(fs.readFileSync(statePath)), priority:JSON.parse(fs.readFileSync(priorityPath)),
      ledger:JSON.parse(fs.readFileSync(path.join(dataRoot,"recovery/dropped-videos.json")))};
  }
  return { pass, statePath, dataRoot };
}
test("exact two real reviewed chapter sources reopen once, then ordinary retry owns the queue", t => {
  rows.forEach((v,i) => {
    assert.equal(fixtureRules[i].rawHash,hashNormalizedText(raw));
    assert.equal(fixtureRules[i].sourceId,v.songs[0].sourceId);
  });
  const h=run(t); const a=h.pass();
  assert.deepEqual(a.ledger.reviewedZeroPriorityVideoIds,ids);
  assert.deepEqual(a.state.queue.map(q=>q.videoId),ids);
  assert.deepEqual(a.state.processedVideoIds,[]);
  assert.deepEqual(a.priority,[]);
  assert.deepEqual(a.state.noSongAttempts,{});
  const b=h.pass();
  assert.deepEqual(b.state.queue.map(q=>q.videoId),ids);
  assert.deepEqual(b.priority,[]);
  // Exercise actual collect-and-build persistence on a synthetic provider
  // result, then apply its normal completed-queue removal. No network call.
  const changed=structuredClone(b.state);
  persistCompleted(changed,[{candidate:changed.queue[0],result:{detail:{songs:[]},audit:{result:"no_usable_song_source"}}}],new Date(NOW),h.dataRoot);
  assert.deepEqual(changed.processedVideoIds,[]);
  assert.equal(changed.noSongAttempts[ids[0]].attempts,1);
  changed.queue=changed.queue.filter(q=>q.videoId!==ids[0]);
  write(h.statePath,changed);
  const c=h.pass();
  assert.deepEqual(c.state.noSongAttempts,changed.noSongAttempts);
  assert.deepEqual(c.state.queue.map(q=>q.videoId),[ids[1]]);
  assert.equal(c.ledger.dropped.find(r=>r.videoId===ids[0]).retryDue,false);
});
test("no explicit priority does not globally reopen reviewed zero records",t => {
  const r=run(t,{priority:[]}).pass();
  assert.deepEqual(r.state.processedVideoIds,ids);assert.equal(r.state.queue.length,0);
});
test("partial curation, valid song, changed raw selector and duplicate raw records fail closed",t=>{
  const withSong=structuredClone(rows[0]);
  withSong.songs.push({title:"valid song",seconds:2000,sourceId:"valid"});
  const changed=structuredClone(rows[1]);changed.songs[0].raw+="!";
  let r=run(t,{videos:[withSong,changed]}).pass();
  assert.deepEqual(r.state.processedVideoIds,ids);assert.equal(r.state.queue.length,0);assert.deepEqual(r.priority,ids);
  r=run(t,{videos:[rows[0],rows[0],rows[1]],priority:[ids[0]]}).pass();
  assert.equal(r.state.queue.length,0);
});
test("ordinary dropped and retry IDs maintain their existing semantics",t=>{
  const legit={videoId:valid,title:"valid",channelName:"test",songs:[{title:"real"}]};
  const retry={attempts:2,lastAttemptAt:"2026-12-29T00:00:00Z",lastResult:"no_usable_song_source"};
  const r=run(t,{videos:[...rows,legit],processed:[...ids,valid,ordinary],noSongAttempts:{[existing]:retry}}).pass();
  assert.deepEqual(r.state.processedVideoIds,[valid,ordinary]);
  assert.deepEqual(r.state.queue.slice(0,2).map(q=>q.videoId),ids);
  assert.deepEqual(new Set(r.state.queue.map(q=>q.videoId)),new Set([...ids,existing,ordinary]));
  assert.deepEqual(r.state.noSongAttempts,{[existing]:retry});
});
test("existing queue ownership adopted without duplicate; existing retry stays intact", t=>{
  const retry={attempts:3,lastAttemptAt:NOW,lastResult:"no_usable_song_source"};
  const r=run(t,{queue:[nativeRepair(ids[0])],priority:[ids[0]],noSongAttempts:{[ids[1]]:retry}}).pass();
  assert.deepEqual(r.state.queue.map(q=>q.videoId),[ids[0]]);
  assert.deepEqual(r.state.processedVideoIds,[ids[1]]);
  assert.deepEqual(r.state.noSongAttempts,{[ids[1]]:retry});
});
test("full repair queue cap and priority 500 pending gate retain request and state",t=>{
  const q={videoId:ordinary,sourceGroup:"static_repair"};
  const r=run(t,{queue:[q],cap:1}).pass();
  assert.deepEqual(r.state.queue,[q]);assert.deepEqual(r.priority,ids);
  assert.deepEqual(r.state.processedVideoIds,ids);
  const queue=Array.from({length:500},(_,i)=>({videoId:`q${String(i).padStart(10,"0")}`,sourceGroup:"mygit_today_snapshot"}));
  const s=run(t,{queue}).pass();
  assert.deepEqual(s.state.queue,queue);assert.deepEqual(s.priority,ids);assert.deepEqual(s.state.processedVideoIds,ids);
});
test("existing import audit owns an ID; reviewed-zero rule cannot bypass it",t=>{
  const r=run(t,{imports:[{schemaVersion:1,kind:"channel-setlists",summary:{candidateCount:1,inspectedCount:1,auditCount:1,setlistVideoCount:0,occurrenceCount:0,noSongCount:1,failedCount:0,allCandidatesAccounted:true},videos:[],audits:[{videoId:ids[0],result:"no_timestamp_candidates",selectedSongCount:0}]}]}).pass();
  assert.deepEqual(r.state.queue.map(q=>q.videoId),[ids[1]]);
  assert.deepEqual(r.state.processedVideoIds,[ids[0]]);
});

test("the existing writer workflow serializes native updates and aborts persistent conflicts",()=>{
  const workflow = fs.readFileSync(path.resolve(__dirname,"../.github/workflows/static-repair-dropped.yml"),"utf8");
  assert.match(workflow,/concurrency:\s*group: daily-song-list-static-update\s*cancel-in-progress: false/);
  assert.match(workflow,/STATIC_REPAIR_REBASE_UNSAFE_CONFLICT/);
  assert.match(workflow,/git rebase --abort/);
  assert.match(workflow,/git push origin HEAD:main/);
});

test("existing exact repair ownership is adopted at full cap, seed=0 leaves it untouched",t=>{
  const q=nativeRepair(ids[0]);
  const a=run(t,{queue:[q],priority:ids,cap:1}).pass();
  assert.deepEqual(a.state.queue,[q]);assert.deepEqual(a.state.processedVideoIds,[ids[1]]);
  assert.deepEqual(a.priority,[ids[1]]);
  const b=run(t,{queue:[q],priority:ids,limit:0,cap:1}).pass();
  assert.deepEqual(b.state.queue,[q]);assert.deepEqual(b.state.processedVideoIds,ids);
  assert.deepEqual(b.priority,ids);
});
test("unrelated or ambiguous queue ownership does not consume the request or hoist it; spent retry stays cooling",t=>{
  const prior={videoId:ordinary,sourceGroup:"mygit_today_snapshot"};
  const unrelated={videoId:ids[0],sourceGroup:"mygit_today_snapshot"};
  const a=run(t,{queue:[prior,unrelated],priority:[ids[0]]}).pass();
  assert.deepEqual(a.state.queue,[prior,unrelated]);assert.deepEqual(a.state.processedVideoIds,ids);
  assert.deepEqual(a.priority,[ids[0]]);
  const retry={attempts:2,lastAttemptAt:NOW,lastResult:"no_usable_song_source"};
  const b=run(t,{priority:[ids[0]],noSongAttempts:{[ids[0]]:retry}}).pass();
  assert.equal(b.ledger.dropped.find(v=>v.videoId===ids[0]).retryDue,false);
  assert.deepEqual(b.state.queue,[]);assert.deepEqual(b.state.noSongAttempts,{[ids[0]]:retry});
  assert.deepEqual(b.priority,[ids[0]]);
});

test("missing, malformed and incomplete curation config preserve pending exact requests, no ordinary repair loss",t=>{
  for(const badCuration of ["missing","{",'{"schemaVersion":1}','{"schemaVersion":1,"records":[]}']){
    const a=run(t,{processed:[...ids,ordinary],badCuration}).pass();
    assert.deepEqual(a.state.processedVideoIds,[...ids,ordinary]);
    assert.deepEqual(a.state.queue.map(q=>q.videoId),[ordinary]);
    assert.deepEqual(a.priority,ids);
  }
});

// Integration-specific ownership conflicts. The old chapter-drop source must
// never outrank a validated imported positive setlist, even with a stale queue.
const exactImport = (id, positive) => ({schemaVersion:1,kind:"channel-setlists",
  summary:{candidateCount:1,inspectedCount:1,auditCount:1,setlistVideoCount:positive?1:0,occurrenceCount:positive?1:0,
    noSongCount:positive?0:1,failedCount:0,allCandidatesAccounted:true},
  videos:positive?[{videoId:id,title:"verified real archive",channelId:"UCtestchannel11111111111",
    channelName:"validated",songs:[{index:1,seconds:60,title:"real song",raw:"1:00 real song"}]}]:[],
  audits:[{videoId:id,result:positive?"selected":"no_timestamp_candidates",selectedSongCount:positive?1:0}]});
test("explicit reviewed-zero raw target with imported positive: positive wins, no stale requeue and no processed removal",t=>{
  const id=ids[0],q=nativeRepair(id),retry={attempts:2,lastAttemptAt:NOW,lastResult:"no_usable_song_source"};
  const h=run(t,{priority:[id],queue:[q],noSongAttempts:{[id]:retry},imports:[exactImport(id,true)]});
  const a=h.pass();
  assert.deepEqual(a.state.processedVideoIds,ids);assert.deepEqual(a.state.queue,[q]);
  assert.deepEqual(a.state.noSongAttempts,{[id]:retry},"repair audit cannot erase state before native reconciliation");
  assert.deepEqual(a.priority,[]);assert.deepEqual(a.ledger.reviewedZeroPriorityVideoIds,[]);
  assert.equal(a.ledger.dropped.some(x=>x.videoId===id),false);
  reconcileChannelSetlistImports(a.state,h.dataRoot);
  assert.deepEqual(a.state.queue,[]);assert.deepEqual(a.state.noSongAttempts,{});
  assert.deepEqual(a.state.processedVideoIds,ids.slice().sort());
});
test("exact reviewed-zero plus negative import with raw ownership remains a scoped hold; negative-only without raw uses ordinary bounded retry",t=>{
  const id=ids[0],other=ids[1];
  const r=run(t,{priority:[id,other],videos:[rows[0]],imports:[exactImport(id,false),exactImport(other,false)]}).pass();
  assert.deepEqual(r.state.queue.map(q=>q.videoId),[other]);
  assert.deepEqual(r.state.processedVideoIds,ids);
  assert.deepEqual(r.ledger.reviewedZeroPriorityVideoIds,[]);
  assert.ok(r.priority.includes(id),"retain exact request without broadening");
});
test("conflicting raw metadata and malformed shard shape prevent exact reviewed-zero transition",t=>{
  const id=ids[0],conflict={...structuredClone(rows[0]),title:"different current title",channelId:"UCdifferentcurrentidentity"};
  const a=run(t,{priority:[id],videos:[rows[0],conflict,rows[1]]}).pass();
  assert.deepEqual(a.state.processedVideoIds,ids);assert.deepEqual(a.state.queue,[]);assert.deepEqual(a.priority,[id]);
  const b=run(t,{priority:[id],malformedDay:true}).pass();
  assert.deepEqual(b.state.processedVideoIds,ids);assert.deepEqual(b.state.queue,[]);assert.deepEqual(b.priority,[id]);
  assert.equal(b.ledger.unreadableShardCount,1);
});
test("invalid imported ownership fails before schema reset/state/priority changes, even with exact reviewed target",t=>{
  const id=ids[0],invalid=exactImport(id,false);invalid.audits[0].selectedSongCount=null;
  const retry={attempts:7,lastAttemptAt:NOW,lastResult:"no_usable_song_source"};
  const h=run(t,{priority:[id],staleSchema:true,noSongAttempts:{[id]:retry},imports:[invalid],expectedFailure:true});
  const a=h.pass();
  assert.match(a.stderr,/channel setlist audit binding mismatch/u);
  assert.deepEqual(a.state.processedVideoIds,ids);assert.deepEqual(a.state.noSongAttempts,{[id]:retry});
  assert.equal(a.state.noSongAttemptsSchema,1);assert.deepEqual(a.state.queue,[]);assert.deepEqual(a.priority,[id]);
});
