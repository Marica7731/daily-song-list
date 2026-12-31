"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path"),os=require("node:os"),crypto=require("node:crypto");
const {importLegacyDocument,rejectIncompleteSource,migrateRecoveryState,snapshotCoverage,purgeIncompleteSourceVideos}=require("../scripts/static/recover-history");
const [A,B,C]=["AAAAAAAAAAA","BBBBBBBBBBB","CCCCCCCCCCC"];
const generatedAt="2026-08-22T17:52:03.305Z",source={commit:"synthetic-fixture",generatedAt},now=new Date("2026-12-31T00:00:00Z");
const body=x=>JSON.stringify(x,null,2)+"\n", sha=b=>crypto.createHash("sha256").update(b).digest("hex");
function setup(t){
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"dsl-recovery-raw-preservation-"));t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 const root=path.join(tmp,"data/static/v1");fs.mkdirSync(path.join(root,"days"),{recursive:true});
 function write(rel,x){const f=path.join(root,rel);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,body(x));return f;}
 const state={processedVideoIds:[A],queue:[],noSongAttempts:{}};migrateRecoveryState(state);
 return {root,state,write};
}
function legacyRow(id,day){return {videoId:id,title:"Synthetic Stream",channelName:"Synthetic Channel",channelId:"UCsynthetic",publishedTimestamp:Date.parse(day+"T01:00:00Z"),songs:[{occurrenceId:id+":1",seconds:1,time:"0:00:01",title:"Synthetic Song "+id,artist:"Synthetic Artist",sourceHash:"a".repeat(64),raw:"fixture",sourceId:"fixture"}]};}
const raw=id=>({videoId:id,title:"Synthetic Stream",channelName:"Synthetic Channel",publishedAt:"2026-01-03T01:00:00Z",sourceSnapshotId:"existing-source",songs:[{occurrenceId:id+":old",seconds:2,title:"Existing Synthetic",artist:"Synthetic Artist",sourceHash:"b".repeat(64),raw:"fixture"}]});
const doc=(...items)=>({id:"all",retentionPolicy:"permanent",generatedAt,items});
const incomplete=snapshotCoverage({groups:{today:{sources:[{keyword:"fixture",reachedBottom:false,truncatedByLimit:true}]}}});
test("same-day split overlap [existing A, legacy A+B] refuses entire import before any writes",t=>{
 const f=setup(t),old=f.write("days/2026-01-03/part-0001.json",{videos:[raw(A)]}),before=sha(fs.readFileSync(old)),state=structuredClone(f.state);
 assert.throws(()=>importLegacyDocument(f.root,f.state,doc(legacyRow(A,"2026-01-03"),legacyRow(B,"2026-01-03")),source,now,100000),/STATIC_RECOVERY_LEGACY_DAY_OVERLAP_HOLD:2026-01-03/u);
 assert.equal(sha(fs.readFileSync(old)),before);assert.deepEqual(f.state,state);assert.deepEqual(fs.readdirSync(path.dirname(old)),["part-0001.json"]);
});
test("same-day single-file and earlier nonoverlap date preflight: no partial new files",t=>{
 const f=setup(t),old=f.write("days/2026-01-03.json",{videos:[raw(A)]}),before=fs.readFileSync(old),state=structuredClone(f.state);
 assert.throws(()=>importLegacyDocument(f.root,f.state,doc(legacyRow(B,"2026-01-02"),legacyRow(C,"2026-01-03")),source,now,100000),/STATIC_RECOVERY_LEGACY_DAY_OVERLAP_HOLD/u);
 assert.deepEqual(fs.readFileSync(old),before);assert.equal(fs.existsSync(path.join(f.root,"days/2026-01-02")),false);assert.deepEqual(f.state,state);
});
test("nonoverlap legitimate legacy import exclusive-adds only new date, preserves existing raw bytes; idempotent",t=>{
 const f=setup(t),old=f.write("days/2026-01-03/part-0001.json",{videos:[raw(A)]}),before=fs.readFileSync(old);
 const input=doc(legacyRow(A,"2026-01-03"),legacyRow(B,"2026-01-02"));
 const result=importLegacyDocument(f.root,f.state,input,source,now,100000);
 const fresh=path.join(f.root,"days/2026-01-02/part-0001.json");
 assert.equal(result.dayCount,1);assert.equal(result.shardCount,1);assert.deepEqual(f.state.processedVideoIds,[A,B]);
 assert.deepEqual(fs.readFileSync(old),before);assert.equal(JSON.parse(fs.readFileSync(fresh)).videos[0].videoId,B);
 const freshBefore=fs.readFileSync(fresh);assert.equal(importLegacyDocument(f.root,f.state,input,source,now,100000).dayCount,0);
 assert.deepEqual(fs.readFileSync(fresh),freshBefore);assert.deepEqual(fs.readFileSync(old),before);
});
test("preflight max-size overflow or malformed existing day holds before creating any new day",t=>{
 const f=setup(t);
 const state=structuredClone(f.state);assert.throws(()=>importLegacyDocument(f.root,f.state,doc(legacyRow(B,"2026-01-02")),source,now,1),/legacy day shard exceeds limit/u);
 assert.deepEqual(fs.readdirSync(path.join(f.root,"days")),[]);assert.deepEqual(f.state,state);
 const old=f.write("days/2026-01-03.json",{videos:null}),before=fs.readFileSync(old);
 assert.throws(()=>importLegacyDocument(f.root,f.state,doc(legacyRow(B,"2026-01-02")),source,now,100000),/STATIC_RECOVERY_LEGACY_DAY_SCHEMA_HOLD/u);
 assert.deepEqual(fs.readFileSync(old),before);assert.deepEqual(f.state,state);
});
test("incomplete-source prior exact matching writes require separately receipted deletion; no mutation",t=>{
 const f=setup(t),first=f.write("days/2026-01-03.json",{videos:[raw(A),{...raw(B),sourceSnapshotId:"unrelated"}]}),second=f.write("days/2026-01-04/part-0001.json",{videos:[raw(C)]});
 const a=fs.readFileSync(first),b=fs.readFileSync(second),state=structuredClone(f.state),progress={attempts:2};
 assert.throws(()=>rejectIncompleteSource(f.state,"2026-08-23",progress,{snapshotId:"existing-source",videoCount:4},"fixture",{sha256:"fixture"},incomplete,now,f.root),/STATIC_RECOVERY_INCOMPLETE_SOURCE_PURGE_REQUIRES_IMMUTABLE_REMOVAL_RECEIPT.*videos=2 occurrences=2 files=2/u);
 assert.deepEqual(progress,{attempts:2});assert.deepEqual(f.state,state);assert.deepEqual(fs.readFileSync(first),a);assert.deepEqual(fs.readFileSync(second),b);
});
test("incomplete-source with no matching prior raw retains unrelated bytes, empty directories and records MISSING",t=>{
 const f=setup(t),old=f.write("days/2026-01-03.json",{videos:[raw(A)]}),before=fs.readFileSync(old),empty=path.join(f.root,"days/2026-01-04");fs.mkdirSync(empty);
 const result=rejectIncompleteSource(f.state,"2026-08-23",{attempts:0},{snapshotId:"absent",videoCount:4},"fixture",{sha256:"fixture"},incomplete,now,f.root);
 assert.equal(result.status,"MISSING");assert.equal(result.purgedVideos,0);assert.deepEqual(f.state.processedVideoIds,[A]);
 assert.deepEqual(fs.readFileSync(old),before);assert.ok(fs.existsSync(empty));
});
