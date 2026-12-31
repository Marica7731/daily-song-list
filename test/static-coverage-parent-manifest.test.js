"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {execFileSync}=require("node:child_process");
const L=require("../scripts/static/coverage-parent-manifest");
const state="data/static/v1/state.json", day="data/static/v1/days/2026-12-30.json", shard="data/static/v1/days/2026-12-31/part-0001.json", imp="data/static/v1/imports/demo.json", cfg="config/curation-overrides.json";
const id="abcdefghijk", id2="BCDEFGHIJKL";
const json=x=>JSON.stringify(x,null,2)+"\n";
const video={videoId:id,songs:[{title:"Synthetic exercise",artist:"Fixture"}]};
const empty={videos:[]}, oldState={processedVideoIds:[],queue:[],noSongAttempts:{}};
const importData={schemaVersion:1,kind:"channel-setlists",summary:{},videos:[],audits:[{videoId:id2}]};
function fixture(t,{mutateBeforeCommit}={}){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"coverage-manifest-fixture-"));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const repo=path.join(tmp,"repo");fs.mkdirSync(repo);
  const write=(p,v)=>{const f=path.join(repo,p);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,typeof v==="string"?v:json(v));};
  const git=(...args)=>execFileSync("git",["-C",repo,...args],{encoding:"utf8"}).trim();
  git("init","-q");git("config","user.name","Synthetic fixture");git("config","user.email","fixture@example.invalid");
  write(state,oldState);write(day,{videos:[video]});write(shard,empty);write(imp,importData);
  write(cfg,{schemaVersion:1,records:[]});write("config/non-song-rules.json",{schemaVersion:1});
  write("config/blocked-vtuber-channels.json",{schemaVersion:1,entries:[]});
  write("config/artist-catalogs/synthetic.json",{schemaVersion:1,artistAliases:["Fixture"],officialTitles:["Synthetic exercise"]});
  write("data/static/v1/imports/inspection-priority-ids.json",[id2]);write("scripts/static/recovery-sources.json",{sources:[]});write("data/static/v1/meta.json",{derived:true});
  if(mutateBeforeCommit)mutateBeforeCommit({write,repo});
  git("add",".");git("commit","-qm","Synthetic Git tree");
  const parentHead=git("rev-parse","HEAD"),expectedParentTree=git("rev-parse","HEAD^{tree}"),receiptPath=path.join(tmp,"receipt.json"),dataRoot=path.join(repo,"data/static/v1");
  const opts={repo,dataRoot,parentHead,expectedParentTree,receiptPath};
  return {repo,write,git,opts,receiptPath,abs:p=>path.join(repo,p),open:extra=>L.openCoverageTransaction({...opts,...extra})};
}
const fail=(fn,pattern)=>assert.throws(fn,pattern);
test("trusted exact parent Git tree and same-body input manifest; explicit empty accepted",t=>{
  const f=fixture(t);const tx=f.open();const v=tx.verify();
  assert.equal(v.files.length,9);assert.equal(tx.files("day").length,2);assert.equal(tx.files("import").length,1);assert.equal(v.parentTree,f.opts.expectedParentTree);assert.equal(v.parentStateSha256,L.sha(Buffer.from(json(oldState))));
  assert.deepEqual(JSON.parse(tx.readInput(f.abs(shard))),empty);assert.equal(v.manifestSha256,L.fingerprint(v.files));
});
test("wrong/abbreviated parent or wrong expected tree rejected",t=>{
  const f=fixture(t);fail(()=>f.open({parentHead:f.opts.parentHead.slice(0,10)}),/EXACT_PARENT_COMMIT/);fail(()=>f.open({expectedParentTree:"0".repeat(40)}),/PARENT_TREE_MISMATCH/);
});
test("tracked day missing fails closed, cannot authorize by readdir",t=>{
  const f=fixture(t);fs.unlinkSync(f.abs(day));fail(()=>f.open(),/EXACT_EXPECTED_INPUT_INVENTORY/);
});
test("tracked shard missing fails closed, despite other day retained",t=>{
  const f=fixture(t);fs.unlinkSync(f.abs(shard));fail(()=>f.open(),/EXACT_EXPECTED_INPUT_INVENTORY/);
});
test("unexpected local day/import/config additions reject",t=>{
  for(const [p,v]of [["data/static/v1/days/2026-12-29.json",empty],["data/static/v1/imports/extra.json",importData],["config/blocked-vtuber-local-channels.json",{entries:[]}]]){
    const f=fixture(t);f.write(p,v);fail(()=>f.open(),/EXACT_EXPECTED_INPUT_INVENTORY/);
  }
});
test("tracked data changed to null or missing videos rejects even if JSON valid",t=>{
  for(const v of [{videos:null},{}, {videos:[{videoId:id,songs:null}]}]){
    const f=fixture(t,{mutateBeforeCommit:({write})=>write(day,v)});fail(()=>f.open(),/ARRAY_REQUIRED/);
  }
});
test("malformed tracked JSON, duplicate video in file, missing/null audit reject",t=>{
  for(const [p,v]of [[day,"{!"],[day,{videos:[video,video]}],[imp,{...importData,audits:null}],[imp,{...importData,audits:[{videoId:id2},{videoId:id2}]}]]){
    const f=fixture(t,{mutateBeforeCommit:({write})=>write(p,v)});fail(()=>f.open(),/JSON_INVALID|DUPLICATE_VIDEO|IMPORT_ARRAYS|IMPORT_AUDIT_ID/);
  }
});
test("tracked config null array and mutable valid config drift both reject",t=>{
  const bad=fixture(t,{mutateBeforeCommit:({write})=>write(cfg,{records:null})});fail(()=>bad.open(),/CONFIG_RECORDS_ARRAY/);
  const f=fixture(t);f.write(cfg,{records:[{action:"test"}]});fail(()=>f.open(),/INPUT_BYTES_CHANGED/);
});
test("mutable state drift rejected by exact parent, generation fingerprint excludes state",t=>{
  const f=fixture(t);const tx=f.open();const b=tx.verify();const next={...oldState,queue:[{videoId:id}]};tx.recordWrite(f.abs(state),json(next),()=>f.write(state,next));const a=tx.verify();assert.equal(a.manifestSha256,b.manifestSha256);assert.equal(a.configSha256,b.configSha256);assert.notEqual(a.stagedStateSha256,b.stagedStateSha256);
  f.write(state,oldState);fail(()=>tx.verify(),/INPUT_BYTES_CHANGED/);
});
test("regular authorized exact day addition/replace and cumulative previous receipt digest",t=>{
  const f=fixture(t);const tx=f.open();const added="data/static/v1/days/2027-01-01.json";
  tx.recordWrite(f.abs(added),json(empty),()=>f.write(added,empty));
  const next={videos:[video,{videoId:id2,songs:[]}]};tx.recordWrite(f.abs(day),json(next),()=>f.write(day,next));
  const v=tx.verify();const r=tx.seal({stage:"collector-staged",projectionManifestSha256:v.manifestSha256});
  assert.deepEqual(r.changes.map(c=>c.op).sort(),["add","replace"]);assert.equal(r.files.length,10);
  fail(()=>f.open(),/INDEPENDENT_PRIOR_RECEIPT_SHA_REQUIRED/);fail(()=>f.open({expectedReceiptSha256:"0".repeat(64)}),/PRIOR_RECEIPT_DIGEST/);
  const t2=f.open({expectedReceiptSha256:r.receiptSha256});assert.equal(t2.priorStage,"collector-staged");const c=t2.verify();
  const r2=t2.seal({stage:"repair-advisory",projectionManifestSha256:c.manifestSha256});
  fail(()=>L.verifyFinalCoverageReceipt({...f.opts,expectedReceiptSha256:r2.receiptSha256}),/FINAL_RECEIPT_STAGE_REQUIRED/);
  const intermediate=f.open({expectedReceiptSha256:r2.receiptSha256});
  fail(()=>intermediate.seal({stage:"collector-final",projectionManifestSha256:intermediate.verify().manifestSha256}),/SEAL_STAGE_SEQUENCE/);
  const r3=intermediate.seal({stage:"collector-staged",projectionManifestSha256:intermediate.verify().manifestSha256});
  const t3=f.open({expectedReceiptSha256:r3.receiptSha256});
  const nextState={...oldState,processedVideoIds:[id]};t3.recordWrite(f.abs(state),json(nextState),()=>f.write(state,nextState));
  const fin=t3.seal({stage:"collector-final",projectionManifestSha256:t3.verify().manifestSha256,retiredIds:[id]});
  const a=L.verifyFinalCoverageReceipt({...f.opts,expectedReceiptSha256:fin.receiptSha256});assert.equal(a.stage,"collector-final");assert.equal(a.manifestSha256,v.manifestSha256);
  const t4=f.open({expectedReceiptSha256:fin.receiptSha256});fail(()=>t4.recordWrite(f.abs(state),json(oldState),()=>f.write(state,oldState)),/WRITE_SCOPE/);
});
test("wrong projection, premature retire, unauthorized config/import write, exact bytes mismatch",t=>{
  const f=fixture(t);const tx=f.open();let called=false;
  fail(()=>tx.recordWrite(f.abs(cfg),json({records:[]}),()=>{called=true}),/WRITE_PATH_NOT_AUTHORIZED/);assert(!called);
  fail(()=>tx.recordWrite(f.abs(imp),json(importData),()=>{called=true}),/WRITE_PATH_NOT_AUTHORIZED/);assert(!called);
  fail(()=>tx.recordWrite(path.resolve(f.repo,"../escape.json"),json(empty),()=>{called=true}),/WRITE_PATH_NOT_AUTHORIZED/);assert(!called);
  fail(()=>tx.seal({stage:"collector-staged",projectionManifestSha256:"0".repeat(64)}),/FINAL_PROJECTION_MANIFEST_MISMATCH/);
  fail(()=>tx.seal({stage:"collector-staged",projectionManifestSha256:tx.verify().manifestSha256,retiredIds:[id]}),/RECEIPT_STAGE_IDS/);
  fail(()=>tx.recordWrite(f.abs(day),json(empty),()=>f.write(day,{videos:[video, {videoId:id2,songs:[]}]})),/WRITE_POSTIMAGE_MISMATCH/);
});
test("prior staged receipt cannot authorize arbitrary unreceipted additions after seal",t=>{
  const f=fixture(t),tx=f.open();const r=tx.seal({stage:"collector-staged",projectionManifestSha256:tx.verify().manifestSha256});
  f.write("data/static/v1/days/2027-01-01.json",empty);fail(()=>f.open({expectedReceiptSha256:r.receiptSha256}),/EXACT_EXPECTED_INPUT_INVENTORY/);
});
test("prior receipt exact sha rejects edited status or fake changes",t=>{
  const f=fixture(t),tx=f.open();const r=tx.seal({stage:"collector-staged",projectionManifestSha256:tx.verify().manifestSha256});const data=JSON.parse(fs.readFileSync(f.receiptPath));data.stage="collector-final";fs.writeFileSync(f.receiptPath,json(data));fail(()=>L.verifyFinalCoverageReceipt({...f.opts,expectedReceiptSha256:r.receiptSha256}),/PRIOR_RECEIPT_DIGEST/);
});
test("generic explicit receipt removal fixture: independently selected change, runtime rejects removals",t=>{
  const f=fixture(t),p=L.readParent(f.opts);const a=p.records.find(r=>r.path===day);
  const change={path:day,op:"remove",oldBytes:a.bytes,oldSha256:a.sha256,newBytes:null,newSha256:null};
  fail(()=>L.applyChangeReceipt(p.records,[change]),/REMOVE_NOT_AUTHORIZED/);
  const expected=L.applyChangeReceipt(p.records,[change],{allowRemoval:true,allowPath:q=>q===day});
  assert(!expected.some(r=>r.path===day));fs.unlinkSync(f.abs(day));assert.equal(L.verifyExpected(f.repo,expected).files.filter(r=>r.kind==="day").length,1);
  fail(()=>L.applyChangeReceipt(p.records,[change,change],{allowRemoval:true}),/CHANGE_PATH_DUPLICATE/);
  fail(()=>L.applyChangeReceipt(p.records,[{...change,path:"../escape"}],{allowRemoval:true}),/CHANGE_PATH_DUPLICATE/);
});
test("synthetic exact git tree duplicate and traversal path records reject",()=>{
  const h="0".repeat(40),one="100644 blob "+h+"       10\t"+state+"\0";
  fail(()=>L.parseLsTree(Buffer.from(one+one),40),/TREE_RECORD_OR_DUPLICATE/);
  fail(()=>L.parseLsTree(Buffer.from(one+"100644 blob "+h+" 1\t../escape\0"),40),/TREE_RECORD_OR_DUPLICATE/);
});
test("symlink tracked input, symlink actual input, and receipt inside repo reject",t=>{
  const a=fixture(t,{mutateBeforeCommit:({repo})=>{fs.unlinkSync(path.join(repo,day));fs.symlinkSync("../state.json",path.join(repo,day));}});fail(()=>a.open(),/TREE_INPUT_REGULAR_BLOB/);
  const f=fixture(t);fail(()=>f.open({receiptPath:f.abs("receipt.json")}),/RECEIPT_OUTSIDE_REPO/);
  fs.unlinkSync(f.abs(day));fs.symlinkSync(f.abs(state),f.abs(day));fail(()=>f.open(),/INVENTORY_PATH_OR_LINK/);
});
test("same generation checked read refuses changed bytes",t=>{
  const f=fixture(t);const tx=f.open();f.write(day,empty);fail(()=>tx.readInput(f.abs(day)),/READ_INPUT_POSTIMAGE_MISMATCH/);
});
test("unknown tracked input topology rejected rather than ignored",t=>{
  const f=fixture(t,{mutateBeforeCommit:({write})=>write("data/static/v1/days/odd.json",empty)});fail(()=>f.open(),/UNRECOGNIZED_INPUT_PATH/);
});

test("repair advisory permits next collector-staged then terminal; recovery config bytes bound",t=>{
  const f=fixture(t);let tx=f.open();const r=tx.seal({stage:"repair-advisory",projectionManifestSha256:tx.verify().manifestSha256});
  tx=f.open({expectedReceiptSha256:r.receiptSha256});const second=tx.seal({stage:"collector-staged",projectionManifestSha256:tx.verify().manifestSha256});
  tx=f.open({expectedReceiptSha256:second.receiptSha256});const final=tx.seal({stage:"collector-final",projectionManifestSha256:tx.verify().manifestSha256});
  assert.equal(L.verifyFinalCoverageReceipt({...f.opts,expectedReceiptSha256:final.receiptSha256}).stage,"collector-final");
  f.write("scripts/static/recovery-sources.json",{sources:[{}]});fail(()=>L.verifyFinalCoverageReceipt({...f.opts,expectedReceiptSha256:final.receiptSha256}),/INPUT_BYTES_CHANGED/);
});

test("exact finite stage sequence rejects initial final and repeated advisory or staged",t=>{
  const f=fixture(t);let tx=f.open();fail(()=>tx.seal({stage:"collector-final",projectionManifestSha256:tx.verify().manifestSha256}),/SEAL_STAGE_SEQUENCE/);
  let r=tx.seal({stage:"repair-advisory",projectionManifestSha256:tx.verify().manifestSha256});
  tx=f.open({expectedReceiptSha256:r.receiptSha256});
  for(const stage of ["repair-advisory","collector-final"])fail(()=>tx.seal({stage,projectionManifestSha256:tx.verify().manifestSha256}),/SEAL_STAGE_SEQUENCE/);
  r=tx.seal({stage:"collector-staged",projectionManifestSha256:tx.verify().manifestSha256});tx=f.open({expectedReceiptSha256:r.receiptSha256});
  fail(()=>tx.seal({stage:"collector-staged",projectionManifestSha256:tx.verify().manifestSha256}),/SEAL_STAGE_SEQUENCE/);
  r=tx.seal({stage:"collector-final",projectionManifestSha256:tx.verify().manifestSha256});tx=f.open({expectedReceiptSha256:r.receiptSha256});
  for(const stage of ["repair-advisory","collector-staged","collector-final"])fail(()=>tx.seal({stage,projectionManifestSha256:tx.verify().manifestSha256}),/SEAL_STAGE/);
});

test("actual repair recovery priority-ids tracked exact distinct from inspection priority; missing, drift, null, and unexpected addition reject",t=>{
  const recoveryPriority="data/static/v1/recovery/priority-ids.json";
  const f=fixture(t,{mutateBeforeCommit:({write})=>write(recoveryPriority,[id2])});
  const tx=f.open();assert(tx.files("config").some(r=>r.path===recoveryPriority));
  assert.deepEqual(JSON.parse(tx.readInput(f.abs(recoveryPriority))),[id2]);
  f.write(recoveryPriority,[id]);fail(()=>tx.verify(),/INPUT_BYTES_CHANGED/);
  fs.unlinkSync(f.abs(recoveryPriority));fail(()=>tx.verify(),/EXACT_EXPECTED_INPUT_INVENTORY/);
  const bad=fixture(t,{mutateBeforeCommit:({write})=>write(recoveryPriority,null)});fail(()=>bad.open(),/JSON_SHAPE|PRIORITY_ARRAY/);
  const missing=fixture(t);missing.write(recoveryPriority,[]);fail(()=>missing.open(),/EXACT_EXPECTED_INPUT_INVENTORY/);
});
