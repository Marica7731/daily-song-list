const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),os=require("node:os");
const {test}=require("node:test"),{spawnSync}=require("node:child_process");
const {readChannelSetlistImports,reconcileChannelSetlistImports,persistCompleted,buildStaticSite}=require("../scripts/static/collect-and-build");
const {collectPublishedVideoIds}=require("../scripts/static/repair-dropped");
const {inspectionEligibility}=require("../scripts/static/no-song-retry");

const POS="positive001",NEG="negative001",RAW="rawday00001",NEW="newneg00001",UNBOUND="ordinary001";
const NOW="2027-01-01T00:00:00Z", PAST="2026-12-10T00:00:00Z";
const normal=(videoId)=>({videoId,title:"reviewed song archive",channelName:"test",channelId:"UCtestchannel11111111111",publishedAt:PAST,
  songs:[{index:1,title:"real song",artist:"artist",seconds:60,time:"0:01:00",raw:"1:00 real song"}]});
const positive=(videoId,count=1)=>({videoId,result:"selected",selectedSongCount:count});
const negative=(videoId)=>({videoId,result:"no_usable_song_source",selectedSongCount:0});
const fixture=(audits, videos, generatedAt=PAST)=>({schemaVersion:1,kind:"channel-setlists",generatedAt,
  summary:{candidateCount:audits.length,inspectedCount:audits.length,auditCount:audits.length,setlistVideoCount:videos.length,
    occurrenceCount:videos.reduce((n,v)=>n+v.songs.length,0),noSongCount:audits.filter(a=>!a.selectedSongCount).length,
    failedCount:0,allCandidatesAccounted:true},audits,videos});
const write=(p,d)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(d));};
function setup(t,{imports=[],raw=[],state={},cap=240,seed=60}={}) {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"native-import-consistency-"));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,"data/static/v1"),day=path.join(root,"days/2026-12-10.json");
  const statePath=path.join(root,"state.json");
  write(day,{videos:raw});
  imports.forEach((d,i)=>write(path.join(root,"imports",`channel-${i}.json`),d));
  fs.mkdirSync(path.join(root,"recovery"),{recursive:true});
  write(statePath,{processedVideoIds:[],queue:[],noSongAttempts:{},noSongAttemptsSchema:2,...state});
  write(path.join(root,"recovery/priority-ids.json"),[]);
  const readState=()=>JSON.parse(fs.readFileSync(statePath));
  function repair({success=true,at=NOW}={}) {
    const child=spawnSync(process.execPath,[path.resolve(__dirname,"../scripts/static/repair-dropped.js")],
      {env:{...process.env,STATIC_DATA_ROOT:root,STATIC_NOW:at,STATIC_REPAIR_QUEUE_CAP:String(cap),STATIC_REPAIR_SEED_LIMIT:String(seed)},encoding:"utf8",timeout:20000});
    if(!success){assert.notEqual(child.status,0);return child.stderr;}
    assert.equal(child.status,0,child.stderr);
    return {state:readState(),ledger:JSON.parse(fs.readFileSync(path.join(root,"recovery/dropped-videos.json")))};
  }
  const reconcile=()=>{const s=readState();reconcileChannelSetlistImports(s,root);write(statePath,s);return s};
  return {root,day,statePath,readState,repair,reconcile};
}
test("positive import identified as published and suppresses stale no-song retry, negative remains repairable",t=>{
  const p=fixture([positive(POS),negative(NEG)],[normal(POS)]);
  const h=setup(t,{imports:[p],state:{processedVideoIds:[POS,NEG,UNBOUND],queue:[],noSongAttempts:{[POS]:{attempts:2}}}});
  const index=collectPublishedVideoIds(h.root);
  assert.deepEqual([...index.ids],[POS]);assert.equal(index.importPositiveIds.size,1);
  const first=h.repair();
  assert.deepEqual(new Set(first.state.queue.map(q=>q.videoId)),new Set([NEG,UNBOUND]));
  assert.equal(first.ledger.dropped.some(q=>q.videoId===POS),false);
  const reconciled=h.reconcile();
  assert.deepEqual(reconciled.processedVideoIds,[UNBOUND,POS,NEG].sort());
  assert.deepEqual(reconciled.queue,first.state.queue);assert.equal(reconciled.noSongAttempts[POS],undefined);
});
test("legacy negative stays historical; unprocessed new negative remains eligible without fake attempt or forced queue mass",t=>{
  const p=fixture([negative(NEG),negative(NEW)],[]);
  const h=setup(t,{imports:[p],state:{processedVideoIds:[NEG],queue:[]},seed:1});
  const a=h.reconcile();assert.deepEqual(a.queue,[]);assert.deepEqual(a.processedVideoIds,[NEG]);
  assert.deepEqual(a.noSongAttempts,{});
  const b=h.reconcile();assert.deepEqual(a,b,"an immutable old import must never reset attempts or mark new negatives processed");
  const r=h.repair();assert.equal(r.state.queue.length,1);
  assert.deepEqual(new Set(r.ledger.dropped.map(v=>v.videoId)),new Set([NEG,NEW]));
  assert.deepEqual(r.state.processedVideoIds,[NEG]);assert.equal(r.ledger.importedNegativeAbsentRawVideoCount,2);
});
test("queued negative/retry remains byte-equivalent; native zero-result increments only its own retry, next pass honors cooldown",t=>{
  const queue=[{videoId:NEG,sourceGroup:"static_repair"}], spent={attempts:3,lastAttemptAt:NOW,lastResult:"no_timestamp_candidates"};
  const h=setup(t,{imports:[fixture([negative(NEG)],[])],state:{processedVideoIds:[NEG],queue,noSongAttempts:{[NEG]:spent}}});
  const a=h.reconcile();assert.deepEqual(a.processedVideoIds,[NEG]);assert.deepEqual(a.queue,queue);
  assert.deepEqual(a.noSongAttempts[NEG],spent);
  persistCompleted(a,[{candidate:queue[0],result:{detail:{songs:[]},audit:{result:"no_usable_song_source"}}}],new Date(NOW),h.root);
  a.queue=[];write(h.statePath,a);
  const b=h.reconcile();assert.equal(b.noSongAttempts[NEG].attempts,4);
  assert.equal(inspectionEligibility(b,Date.parse(NOW)).unqueuedDue,0);
  assert.equal(h.repair().ledger.dropped.find(v=>v.videoId===NEG).retryDue,false);
  assert.deepEqual(h.repair().state.queue,[]);
});
test("positive wins over duplicate negative import, valid raw day protects processed negative marker and data",t=>{
  const p=fixture([negative(POS),negative(RAW)],[]), q=fixture([positive(POS,2)],[normal(POS)]);
  const h=setup(t,{imports:[p,q],raw:[normal(RAW)],state:{processedVideoIds:[RAW],queue:[{videoId:POS}],noSongAttempts:{[POS]:{attempts:1}}}});
  const before=fs.readFileSync(h.day),s=h.reconcile();
  assert.deepEqual(s.processedVideoIds,[POS,RAW].sort());assert.deepEqual(s.noSongAttempts,{});assert.deepEqual(s.queue,[]);
  const r=h.repair();assert.equal(r.ledger.publishedVideoCount,2);assert.equal(r.ledger.unpublishedVideoCount,0);
  assert.deepEqual(fs.readFileSync(h.day),before);
});
test("verified imported positive suppresses incomplete raw metadata requeue, unrelated raw incomplete/ordinary dropped remains",t=>{
  const incomplete="missingmeta1";
  const raw=[{...normal(POS),title:""},{...normal(incomplete),title:""}];
  const h=setup(t,{imports:[fixture([positive(POS)],[normal(POS)])],raw,state:{processedVideoIds:[POS,incomplete,UNBOUND]}});
  const a=h.repair();assert.deepEqual(a.ledger.metadataIncompleteVideoIds,[incomplete]);
  assert.deepEqual(new Set(a.state.queue.map(v=>v.videoId)),new Set([incomplete,UNBOUND]));
});
test("malformed, failed, duplicate audit or contradicting per-ID ownership fails closed before state changes",t=>{
  const good=fixture([positive(POS)],[normal(POS)]);
  const fail=structuredClone(good);fail.audits[0].result="fetch_error";fail.summary.failedCount=1;
  const duplicate=fixture([negative(NEG),negative(NEG)],[]);
  const mismatch=fixture([positive(POS),negative(NEG)],[normal(NEG)]);
  const selectedZero=fixture([{videoId:NEG,result:"selected",selectedSongCount:0}],[]);
  const nullZero=fixture([{videoId:NEG,result:"no_timestamp_candidates",selectedSongCount:null}],[]);
  const unknownZero=fixture([{videoId:NEG,result:"unverified",selectedSongCount:0}],[]);
  for(const bad of [{schemaVersion:1},fail,duplicate,mismatch,selectedZero,nullZero,unknownZero]) {
    const h=setup(t,{imports:[bad],state:{processedVideoIds:[POS],noSongAttemptsSchema:1,
      noSongAttempts:{[POS]:{attempts:7}},queue:[{videoId:NEG}]}});
    const before=fs.readFileSync(h.statePath);
    assert.throws(()=>reconcileChannelSetlistImports(h.readState(),h.root));
    assert.match(h.repair({success:false}),/channel setlist import|channel setlist audit|unsupported channel setlist|incomplete channel setlist/);
    assert.deepEqual(fs.readFileSync(h.statePath),before);
  }
});
test("unreadable day shard defers negative-only marker transition; exact existing queue/retries preserved",t=>{
  const h=setup(t,{imports:[fixture([negative(NEG)],[])],state:{processedVideoIds:[NEG]}});
  fs.writeFileSync(h.day,"{");
  const s=h.reconcile();assert.deepEqual(s.processedVideoIds,[NEG]);assert.deepEqual(s.noSongAttempts,{});
});
test("verified channel exclusion never manufactures a negative retry",t=>{
  const p=fixture([negative(NEG)],[]);
  p.channel={id:"UCMhjWfFiyxVnWBJpkDotcg",handle:"@uchififi"}; // legacy exclusion doesn't automatically equal Taiwan
  // Use the exact configured Taiwan channel instead.
  p.channel={id:"UCwzpXmWAFEVKH3VzwvSlY_w",handle:"@earendel"};
  const h=setup(t,{imports:[p],state:{processedVideoIds:[NEG]}});
  const s=h.reconcile();assert.deepEqual(s.processedVideoIds,[NEG]);assert.deepEqual(s.noSongAttempts,{});
});
test("full cap continues to gate native repair (negative audit creates no queue entries)",t=>{
  const q=[{videoId:UNBOUND,sourceGroup:"static_repair"}];
  const h=setup(t,{imports:[fixture([negative(NEG),negative(NEW)],[])],state:{processedVideoIds:[NEG,NEW],queue:q},cap:1});
  const a=h.reconcile();assert.deepEqual(a.queue,q);assert.equal(Object.keys(a.noSongAttempts).length,0);assert.deepEqual(a.processedVideoIds,[NEG,NEW].sort());
  assert.deepEqual(h.repair().state.queue,q);
});
test("stale imported positive seed window no longer repeats: negative queue survives reconciliation",t=>{
  const positives=Array.from({length:42},(_,i)=>"p"+String(i).padStart(10,"0"));
  const negatives=Array.from({length:18},(_,i)=>"n"+String(i).padStart(10,"0"));
  const existing=Array.from({length:438},(_,i)=>({videoId:"q"+String(i).padStart(10,"0"),sourceGroup:"mygit_today_snapshot"}));
  const p=fixture([...positives.map(id=>positive(id)),...negatives.map(negative)],positives.map(normal));
  const legacyQueue=[...existing,...positives.concat(negatives).map(videoId=>({videoId,sourceGroup:"static_repair"}))];
  const h=setup(t,{imports:[p],state:{processedVideoIds:positives.concat(negatives),queue:legacyQueue}});
  const s=h.reconcile();
  assert.deepEqual(s.queue.map(q=>q.videoId),[...existing.map(q=>q.videoId),...negatives]);
  assert.deepEqual(s.processedVideoIds,[...positives,...negatives].sort());assert.equal(Object.keys(s.noSongAttempts).length,0);
  const next=h.repair();
  assert.equal(next.state.queue.length,456);assert.equal(next.ledger.importedPositiveVideoCount,42);
  assert.equal(next.state.queue.some(q=>positives.includes(q.videoId)),false);
  assert.equal(next.state.queue.filter(q=>negatives.includes(q.videoId)).length,18);
  assert.equal(h.reconcile().queue.length,456);
});

test("V3 new negative: failure retains queue, native zero stays unprocessed with cooldown, real native success prevents re-seed",t=>{
  const h=setup(t,{imports:[fixture([negative(NEW)],[])],state:{processedVideoIds:[],queue:[]},seed:1});
  const a=h.reconcile();assert.deepEqual(a.processedVideoIds,[]);assert.deepEqual(a.noSongAttempts,{});
  const first=h.repair();assert.deepEqual(first.state.processedVideoIds,[]);assert.equal(first.state.queue.length,1);
  const candidate=first.state.queue[0];assert.equal(candidate.videoId,NEW);
  // Actual native failure uses no completed results. Queue remains retryable.
  persistCompleted(first.state,[],new Date(NOW),h.root);write(h.statePath,first.state);
  const failed=h.repair();assert.deepEqual(failed.state.queue,[candidate]);assert.deepEqual(failed.state.noSongAttempts,{});
  persistCompleted(failed.state,[{candidate,result:{detail:{songs:[]},audit:{result:"no_usable_song_source"}}}],new Date(NOW),h.root);
  failed.state.queue=[];write(h.statePath,failed.state);
  const cooled=h.reconcile();assert.deepEqual(cooled.processedVideoIds,[]);
  assert.equal(cooled.noSongAttempts[NEW].attempts,1);
  const cooling=h.repair();assert.equal(cooling.state.queue.length,0);
  assert.equal(cooling.ledger.dropped.find(v=>v.videoId===NEW).retryDue,false);
  const later=h.repair({at:"2027-01-01T02:00:00Z"});assert.equal(later.state.queue.length,1);
  persistCompleted(later.state,[{candidate:later.state.queue[0],result:{
    detail:{...normal(NEW),publishedTimestamp:PAST},audit:{result:"selected"}}}],new Date("2027-01-01T02:00:00Z"),h.root);
  later.state.queue=[];write(h.statePath,later.state);
  const after=h.reconcile();assert.deepEqual(after.processedVideoIds,[NEW]);assert.deepEqual(after.noSongAttempts,{});
  const dayAfter=fs.readFileSync(h.day);
  const done=h.repair({at:"2027-01-01T03:00:00Z"});assert.deepEqual(done.state.queue,[]);
  assert.equal(done.ledger.importedNegativeAbsentRawVideoCount,0);
  assert.equal(done.ledger.dropped.some(x=>x.videoId===NEW),false);assert.deepEqual(fs.readFileSync(h.day),dayAfter);
});
test("V3 raw-present negative is not newly eligible; genuine existing native retry is still independently due",t=>{
  const p=fixture([negative(RAW)],[]);
  const h=setup(t,{imports:[p],raw:[normal(RAW)],state:{processedVideoIds:[]}});
  assert.deepEqual(h.reconcile().processedVideoIds,[]);
  const a=h.repair();assert.equal(a.ledger.importedNegativeAbsentRawVideoCount,0);assert.deepEqual(a.state.queue,[]);
  const retry={attempts:1,lastAttemptAt:PAST,lastResult:"no_usable_song_source"};
  const g=setup(t,{imports:[p],raw:[normal(RAW)],state:{noSongAttempts:{[RAW]:retry}}});
  const b=g.repair();assert.equal(b.ledger.importedNegativeAbsentRawVideoCount,0);
  assert.equal(b.ledger.dropped.find(x=>x.videoId===RAW).retryDue,true);
  assert.deepEqual(b.state.queue.map(v=>v.videoId),[RAW]);assert.deepEqual(b.state.noSongAttempts,{[RAW]:retry});
});
test("V3 incomplete raw-day scan must not add unseen import-negative; ordinary legacy backlog remains",t=>{
  const h=setup(t,{imports:[fixture([negative(NEW)],[])],state:{processedVideoIds:[UNBOUND]}});
  fs.writeFileSync(h.day,"{}");
  const a=h.reconcile();assert.deepEqual(a.processedVideoIds,[UNBOUND]);
  const r=h.repair();assert.deepEqual(r.state.queue.map(q=>q.videoId),[UNBOUND]);
  assert.equal(r.ledger.importedNegativeAbsentRawVideoCount,0);assert.equal(r.ledger.unreadableShardCount,1);
  assert.equal(r.ledger.dropped.some(x=>x.videoId===NEW),false);
});
test("V3 newly imported negative with exact configured blocked identity is not newly queued or processed",t=>{
  const p=fixture([negative(NEW)],[]);p.channel={id:"UCwzpXmWAFEVKH3VzwvSlY_w",handle:"@earendel"};
  const h=setup(t,{imports:[p]});assert.deepEqual(h.reconcile().processedVideoIds,[]);
  const r=h.repair();assert.deepEqual(r.state.queue,[]);assert.equal(r.ledger.importedNegativeAbsentRawVideoCount,0);
});

test("V3 absent day directory or missing raw video identity is not complete negative-absence evidence",t=>{
  const p=fixture([negative(NEW)],[]);
  const h=setup(t,{imports:[p],state:{processedVideoIds:[UNBOUND]}});
  fs.unlinkSync(h.day);fs.rmdirSync(path.dirname(h.day));
  const a=h.repair();assert.deepEqual(a.state.queue.map(q=>q.videoId),[UNBOUND]);
  assert.equal(a.ledger.importedNegativeAbsentRawVideoCount,0);
  const g=setup(t,{imports:[p],raw:[{title:"unknown raw identity"}],state:{processedVideoIds:[UNBOUND]}});
  const b=g.repair();assert.deepEqual(b.state.queue.map(q=>q.videoId),[UNBOUND]);
  assert.equal(b.ledger.importedNegativeAbsentRawVideoCount,0);
});
