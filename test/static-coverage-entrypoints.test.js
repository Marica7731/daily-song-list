"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),os=require("node:os"),crypto=require("node:crypto"),cp=require("node:child_process");
const source=path.resolve(__dirname,".."),sha=b=>crypto.createHash("sha256").update(b).digest("hex");
const [A,B,C,D,E]=["AAAAAAAAAAA","BBBBBBBBBBB","CCCCCCCCCCC","DDDDDDDDDDD","EEEEEEEEEEE"];
const json=x=>JSON.stringify(x,null,2)+"\n";
const prior={attempts:2,lastAttemptAt:"2026-12-01T00:00:00Z",firstSeenAt:"2026-11-30T00:00:00Z",lastResult:"no_usable_song_source"};
function song(title,artist,i=1){return {index:i,time:"0:01:02",seconds:62+i,title,artist,raw:"fixture "+title+" / "+artist,sourceId:"fixture-comment",sourceHash:sha(title)};}
function vid(videoId,title,artist){return {videoId,title:"Synthetic karaoke",channelName:"Synthetic Test Channel",channelId:"UCsynthetic",publishedAt:"2026-12-20T12:00:00.000Z",songs:[song(title,artist)]};}
function setup(t){
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"dsl-strict-entry-"));
 t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 const repo=path.join(tmp,"repo");fs.mkdirSync(repo);
 for(const d of ["scripts","assets"])fs.cpSync(path.join(source,d),path.join(repo,d),{recursive:true});
 // Never copy real project data/config. Every fixture configuration is invented.
 const write=(name,x)=>{const f=path.join(repo,name);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,json(x));return f;};
 write("config/blocked-vtuber-channels.json",{schemaVersion:1,entries:[]});
 write("config/curation-overrides.json",{schemaVersion:1,records:[]});
 write("config/artist-catalogs/synthetic.json",{schemaVersion:1,artistId:"synthetic-only",officialName:"Synthetic Catalog Artist",catalogSource:"synthetic",catalogRetrievedAt:"2026-12-31T00:00:00Z",maxUniqueTitles:1,artistAliases:["Synthetic Catalog Artist"],officialTitles:["Synthetic Catalog Accepted"]});
 // One raw native match plus clean unique synthetic ballast to preserve the actual guard.
 const ballast=Array.from({length:20},(_,i)=>vid("X"+String(i).padStart(10,"0"),"Synthetic Ballast "+i,"Synthetic Artist "+i));
 const day=write("data/static/v1/days/2026-12-20.json",{schemaVersion:1,day:"2026-12-20",videos:[vid(A,"Synthetic Native","Synthetic Artist Native"),...ballast]});
 const imp=write("data/static/v1/imports/synthetic.json",{schemaVersion:1,kind:"channel-setlists",summary:{candidateCount:4,inspectedCount:4,auditCount:4,setlistVideoCount:2,occurrenceCount:2,noSongCount:2,failedCount:0,allCandidatesAccounted:true},videos:[vid(B,"Synthetic Outside Catalog","Synthetic Catalog Artist"),vid(C,"Synthetic Imported","Synthetic Import Artist")],audits:[{videoId:A,result:"no_timestamp_candidates",selectedSongCount:0},{videoId:B,result:"selected",selectedSongCount:1},{videoId:C,result:"selected",selectedSongCount:1},{videoId:D,result:"no_timestamp_candidates",selectedSongCount:0}]});
 const detail=(id,songs)=>({videoId:id,title:"Synthetic stream",channelName:"Synthetic Artist Channel",publishedTimestamp:"2026-12-30T00:00:00Z",songs});
 const queue=[A,B,C,D,E].map(videoId=>({videoId,sourceGroup:"mygit_today_snapshot",publishedTimestamp:"2026-12-30T00:00:00Z",snapshotCapturedAt:"2026-12-31T08:00:00Z",fixtureDetail:detail(videoId,videoId===D?[]:[song("Synthetic New "+videoId,"Synthetic Fresh Artist")])}));
 const initial={schemaVersion:1,continuityStart:"2026-12-20T00:00:00Z",processedVideoIds:[A,B,D],queue,noSongAttemptsSchema:2,noSongAttempts:{[A]:prior,[B]:prior,[C]:prior,[D]:prior}};
 const state=write("data/static/v1/state.json",initial);
 const priority=write("data/static/v1/recovery/priority-ids.json",[A,D]);
 const fixture=path.join(tmp,"source.json");fs.writeFileSync(fixture,json({complete:true,snapshotId:"synthetic-run",capturedAt:"2026-12-31T08:00:00Z",items:[{videoId:E,fixtureDetail:queue[4].fixtureDetail}]}));
 const git=(...args)=>cp.execFileSync("git",["-C",repo,...args],{encoding:"utf8"}).trim();
 git("init","-q");git("config","user.name","Synthetic fixture");git("config","user.email","synthetic@example.invalid");git("add",".");git("commit","-qm","Exact synthetic parent");
 const head=git("rev-parse","HEAD"),tree=git("rev-parse","HEAD^{tree}"),receipt=path.join(tmp,"receipt.json");
 const read=p=>JSON.parse(fs.readFileSync(p));
 const env={...process.env,STATIC_DATA_ROOT:path.join(repo,"data/static/v1"),STATIC_COVERAGE_PARENT_HEAD:head,STATIC_COVERAGE_PARENT_TREE:tree,STATIC_COVERAGE_RECEIPT:receipt,STATIC_SOURCE_FIXTURE:fixture,STATIC_NOW:"2026-12-31T08:30:00Z",STATIC_VIDEO_LIMIT:"8",STATIC_REPAIR_SEED_LIMIT:"8"};
 for(const key of ["STATIC_COVERAGE_PRIOR_RECEIPT_SHA256","STATIC_COVERAGE_FINALIZE_ONLY","STATIC_COVERAGE_REPAIR_DIAGNOSTIC_ONLY","STATIC_COLLECTED_CHANNELS","STATIC_ARTIST_CATALOG_ROOT","STATIC_YORUSHIKA_CATALOG","STATIC_PRIORITY_VIDEO_IDS","STATIC_REPAIR_MODE"])delete env[key];
 let pin=null;
 function run(file,extra={},expectedStage=null,expectFail=false){
   const e={...env,...(pin?{STATIC_COVERAGE_PRIOR_RECEIPT_SHA256:pin}:{}),...extra};
   const r=cp.spawnSync(process.execPath,[file],{cwd:repo,env:e,encoding:"utf8",timeout:15000});
   if(expectFail){assert.notEqual(r.status,0,r.stdout+r.stderr);return r;}
   assert.equal(r.status,0,r.stdout+r.stderr);
   if(expectedStage){
     const matches=[...r.stdout.matchAll(/^STATIC_COVERAGE_SEALED stage=([a-z-]+) sha256=([0-9a-f]{64})$/gm)];
     assert.equal(matches.length,1,r.stdout);assert.equal(matches[0][1],expectedStage);
     pin=matches[0][2];assert.equal(pin,sha(fs.readFileSync(receipt)));
     assert.equal(read(receipt).stage,expectedStage);
   } else assert.equal(/STATIC_COVERAGE_SEALED/.test(r.stdout),false);
   return r;
 }
 return {repo,day,imp,state,priority,initial,receipt,read,run,git,parentHead:head,tree,pin:()=>pin,env};
}
const COLLECT="scripts/static/collect-and-build.js",REPAIR="scripts/static/repair-dropped.js";
function assertStaged(f){
 const s=f.read(f.state),r=f.read(f.receipt);
 assert.equal(r.stage,"collector-staged");assert.deepEqual(r.retiredIds,[]);
 for(const id of [A,B,C]){assert.deepEqual(s.noSongAttempts[id],prior);assert.ok(s.queue.some(x=>x.videoId===id));}
 assert.ok(s.processedVideoIds.includes(E));assert.equal(s.noSongAttempts[D].attempts,3);
}
function assertFinal(f){
 const r=f.read(f.receipt),s=f.read(f.state);
 assert.equal(r.stage,"collector-final");assert.deepEqual(r.retiredIds,[A,C]);assert.deepEqual(r.holdIds,[B]);
 assert.equal(s.noSongAttempts[A],undefined);assert.equal(s.noSongAttempts[C],undefined);
 assert.deepEqual(s.noSongAttempts[B],prior);assert.ok(s.queue.some(x=>x.videoId===B));
 assert.equal(s.noSongAttempts[D].attempts,3);assert.ok(s.processedVideoIds.includes(E));
 assert.ok(!s.queue.some(x=>[A,C,D,E].includes(x.videoId)));
 assert.ok(!s.processedVideoIds.includes(D));
 assert.equal(r.stagedStateSha256,sha(fs.readFileSync(f.state)));
}
test("ordinary strict update: staged no retirement; final exact projection retires only proved scope",t=>{
 const f=setup(t),original=[sha(fs.readFileSync(f.day)),sha(fs.readFileSync(f.imp)),sha(fs.readFileSync(f.priority))];
 f.run(COLLECT,{},"collector-staged");assertStaged(f);
 f.run(COLLECT,{STATIC_COVERAGE_FINALIZE_ONLY:"1"},"collector-final");assertFinal(f);
 assert.deepEqual([sha(fs.readFileSync(f.day)),sha(fs.readFileSync(f.imp)),sha(fs.readFileSync(f.priority))],original);
 assert.equal(f.git("rev-parse","HEAD"),f.parentHead);
});
test("repair sequence: advisory seeds, strict staged, diagnostic immutable, final, terminal rejects writes",t=>{
 const f=setup(t);
 f.run(REPAIR,{},"repair-advisory");
 assert.deepEqual(f.read(f.state).noSongAttempts,f.initial.noSongAttempts);
 const beforeBad=sha(fs.readFileSync(f.state));
 f.run(REPAIR,{},null,true);assert.equal(sha(fs.readFileSync(f.state)),beforeBad);
 f.run(COLLECT,{STATIC_COVERAGE_FINALIZE_ONLY:"1"},null,true);assert.equal(sha(fs.readFileSync(f.state)),beforeBad);
 f.run(COLLECT,{},"collector-staged");assertStaged(f);
 const stagedState=sha(fs.readFileSync(f.state)), stagedReceipt=f.pin();
 f.run(COLLECT,{},null,true);assert.equal(sha(fs.readFileSync(f.state)),stagedState);
 f.run(REPAIR,{STATIC_COVERAGE_REPAIR_DIAGNOSTIC_ONLY:"1"});
 assert.equal(sha(fs.readFileSync(f.state)),stagedState);assert.equal(sha(fs.readFileSync(f.receipt)),stagedReceipt);
 f.run(COLLECT,{STATIC_COVERAGE_FINALIZE_ONLY:"1"},"collector-final");assertFinal(f);
 const finalState=sha(fs.readFileSync(f.state)),finalReceipt=f.pin();
 f.run(REPAIR,{},null,true);f.run(COLLECT,{STATIC_COVERAGE_FINALIZE_ONLY:"1"},null,true);
 assert.equal(sha(fs.readFileSync(f.state)),finalState);assert.equal(sha(fs.readFileSync(f.receipt)),finalReceipt);
});
test("post-stage day drift and parent-state drift refuse final; no new receipt",t=>{
 const f=setup(t);f.run(COLLECT,{},"collector-staged");const saved=f.pin(),input=fs.readFileSync(f.day),state=fs.readFileSync(f.state);
 fs.writeFileSync(f.day,json({videos:[]}));f.run(COLLECT,{STATIC_COVERAGE_FINALIZE_ONLY:"1"},null,true);
 assert.equal(sha(fs.readFileSync(f.receipt)),saved);assert.equal(sha(fs.readFileSync(f.state)),sha(state));
 fs.writeFileSync(f.day,input);const next={...JSON.parse(state),queue:[]};fs.writeFileSync(f.state,json(next));
 f.run(COLLECT,{STATIC_COVERAGE_FINALIZE_ONLY:"1"},null,true);
 assert.equal(sha(fs.readFileSync(f.receipt)),saved);
});

test("initial direct final and diagnostic or missing envelope refuse without state mutation",t=>{
 const f=setup(t),state=sha(fs.readFileSync(f.state));
 f.run(COLLECT,{STATIC_COVERAGE_FINALIZE_ONLY:"1"},null,true);
 f.run(REPAIR,{STATIC_COVERAGE_REPAIR_DIAGNOSTIC_ONLY:"1"},null,true);
 f.run(COLLECT,{STATIC_COVERAGE_PARENT_TREE:""},null,true);
 f.run(COLLECT,{STATIC_COVERAGE_PARENT_HEAD:"",STATIC_COVERAGE_PARENT_TREE:"",STATIC_COVERAGE_RECEIPT:""},null,true);
 assert.equal(sha(fs.readFileSync(f.state)),state);assert.equal(fs.existsSync(f.receipt),false);
});
