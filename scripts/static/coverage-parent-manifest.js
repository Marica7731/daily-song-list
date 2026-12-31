"use strict";
// Review-only isolated library. No network, remote operations, promotion, or raw deletion.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { TextDecoder } = require("node:util");
const DATA = "data/static/v1";
const STATE = DATA + "/state.json";
const PRIORITY = DATA + "/imports/inspection-priority-ids.json";
const RECOVERY_PRIORITY = DATA + "/recovery/priority-ids.json";
const RECOVERY = "scripts/static/recovery-sources.json";
const RECEIPT_SCHEMA = "dsl-static-coverage-transaction/v1";
const SHA256 = /^[0-9a-f]{64}$/u;
const VIDEO = /^[A-Za-z0-9_-]{11}$/u;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const sha = b => crypto.createHash("sha256").update(b).digest("hex");
function need(v, label) { if (!v) throw new Error("STATIC_COVERAGE_" + label); }
function lexical(a,b) { return a < b ? -1 : a > b ? 1 : 0; }
function validPath(p) {
  return typeof p === "string" && p.length > 0 && !p.startsWith("/") &&
    !/[\\:\x00-\x1f\x7f]/u.test(p) && p.split("/").every(s => s && s !== "." && s !== ".." && s !== ".git");
}
function kindOf(p) {
  need(validPath(p), "PATH_INVALID");
  if (p === STATE) return "state";
  if (p === PRIORITY || p === RECOVERY_PRIORITY || p === RECOVERY) return "config";
  if (/^data\/static\/v1\/days\/(?:\d{4}-\d{2}-\d{2}\.json|\d{4}-\d{2}-\d{2}\/part-\d{4}\.json)$/u.test(p)) return "day";
  if (/^data\/static\/v1\/imports\/[^/]+\.json$/u.test(p)) return "import";
  if (p.startsWith("config/") && p.endsWith(".json")) return "config";
  if (p === "config" || p === DATA + "/days" || p === DATA + "/imports" ||
      p.startsWith("config/") || p.startsWith(DATA + "/days/") || p.startsWith(DATA + "/imports/"))
    throw new Error("STATIC_COVERAGE_UNRECOGNIZED_INPUT_PATH:" + p);
  return null;
}
function exactKeys(obj, keys) {
  return obj && typeof obj === "object" && !Array.isArray(obj) &&
    Object.keys(obj).sort().join("|") === [...keys].sort().join("|");
}
function plainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function parseJson(bytes, p) {
  let v; try { v = JSON.parse(utf8.decode(bytes)); } catch { throw new Error("STATIC_COVERAGE_JSON_INVALID:" + p); }
  need(v !== null && typeof v === "object", "JSON_SHAPE:" + p);
  return v;
}
function validateBytes(bytes, p, k=kindOf(p)) {
  need(Buffer.isBuffer(bytes), "BYTES_REQUIRED");
  const v = parseJson(bytes,p);
  if (k === "day" || k === "import") {
    need(plainObject(v) && Array.isArray(v.videos), "VIDEOS_ARRAY_REQUIRED:" + p);
    const ids = new Set();
    for (const row of v.videos) {
      need(plainObject(row) && typeof row.videoId === "string" && VIDEO.test(row.videoId) && Array.isArray(row.songs), "VIDEO_SONGS_ARRAY_REQUIRED:" + p);
      need(!ids.has(row.videoId), "DUPLICATE_VIDEO_IN_FILE:" + p); ids.add(row.videoId);
      need(row.songs.every(plainObject), "SONG_OBJECT_REQUIRED:" + p);
    }
    if (k === "import") {
      need(v.schemaVersion === 1 && v.kind === "channel-setlists" && plainObject(v.summary) && Array.isArray(v.audits), "IMPORT_ARRAYS_REQUIRED:" + p);
      const auditIds = new Set();
      for (const a of v.audits) {
        need(plainObject(a) && typeof a.videoId === "string" && VIDEO.test(a.videoId) && !auditIds.has(a.videoId), "IMPORT_AUDIT_ID:" + p); auditIds.add(a.videoId);
      }
      need([...ids].every(id=>auditIds.has(id)), "IMPORT_VIDEO_WITHOUT_AUDIT:" + p);
    }
  } else if (k === "state") {
    need(plainObject(v) && Array.isArray(v.processedVideoIds) && Array.isArray(v.queue) && plainObject(v.noSongAttempts), "STATE_SCHEMA");
  } else if (p === PRIORITY || p === RECOVERY_PRIORITY) {
    need(Array.isArray(v) && v.every(id=>typeof id==="string" && VIDEO.test(id)), "PRIORITY_ARRAY");
  } else if (k === "config") {
    const req = {
      "config/blocked-vtuber-channels.json":"entries",
      "config/blocked-vtuber-local-channels.json":"entries",
      "config/collected-vtubers.json":"channels",
      "config/reviewed-static-setlist-additions.json":"videos",
      "config/song-aliases.json":"records",
      "config/yorushika-catalog.json":"titles",
    };
    if (req[p]) need(plainObject(v) && Array.isArray(v[req[p]]), "CONFIG_ARRAY_REQUIRED:" + p);
    if (p==="config/curation-overrides.json") need(Array.isArray(v) || plainObject(v) && Array.isArray(v.records), "CONFIG_RECORDS_ARRAY");
    if (p.startsWith("config/artist-catalogs/")) need(plainObject(v) && Array.isArray(v.artistAliases) && v.artistAliases.length>0 && Array.isArray(v.officialTitles) && v.officialTitles.length>0, "ARTIST_CATALOG_ARRAYS");
  }
  return v;
}
function sortedRecords(records) {
  need(Array.isArray(records), "MANIFEST_ARRAY");
  const seen = new Set();
  return records.map(r => {
    need(exactKeys(r,["path","kind","bytes","sha256"]) && validPath(r.path) &&
      kindOf(r.path)===r.kind && !seen.has(r.path) && Number.isSafeInteger(r.bytes) &&
      r.bytes>=0 && SHA256.test(r.sha256), "MANIFEST_RECORD");
    seen.add(r.path); return {...r};
  }).sort((a,b)=>lexical(a.path,b.path));
}
function fingerprint(records) {
  return sha(Buffer.from(JSON.stringify(sortedRecords(records).map(r=>[r.path,r.kind,r.bytes,r.sha256]))));
}
function record(p, bytes) { const k=kindOf(p); need(k,"INPUT_PATH");validateBytes(bytes,p,k);return {path:p,kind:k,bytes:bytes.length,sha256:sha(bytes)}; }
function same(a,b) { return JSON.stringify(a)===JSON.stringify(b); }
function safeRoot(root) {
  need(typeof root==="string" && path.isAbsolute(root),"ABSOLUTE_ROOT_REQUIRED");
  const full=path.resolve(root);need(full===fs.realpathSync(full) && fs.lstatSync(full).isDirectory(),"REAL_ROOT_REQUIRED");return full;
}
function git(repo,args,maxBuffer=32*1024*1024) {
  // Full commit ID is already validated; replacement objects must not alter object identity.
  return execFileSync("git",["--no-replace-objects","-C",repo,...args],{maxBuffer,encoding:"buffer",env:{...process.env,GIT_NO_REPLACE_OBJECTS:"1",GIT_OPTIONAL_LOCKS:"0"}});
}
function parseLsTree(raw, oidLength) {
  need(Buffer.isBuffer(raw) && [40,64].includes(oidLength),"TREE_TYPE");
  const parts=utf8.decode(raw).split("\0");need(parts.pop()==="","TREE_NUL_TERMINATOR");
  const seen=new Set(), rows=[];
  for (const entry of parts) {
    const i=entry.indexOf("\t");need(i>0,"TREE_RECORD");
    const m=/^(\d{6}) (blob|commit|tree) ([0-9a-f]+) +(-|\d+)$/u.exec(entry.slice(0,i));
    const p=entry.slice(i+1);need(m && m[3].length===oidLength && validPath(p) && !seen.has(p),"TREE_RECORD_OR_DUPLICATE");
    seen.add(p);
    const k=kindOf(p);if (!k) continue;
    need(m[1]==="100644" && m[2]==="blob" && /^\d+$/u.test(m[4]),"TREE_INPUT_REGULAR_BLOB:" + p);
    const size=Number(m[4]);need(Number.isSafeInteger(size) && size>=0,"TREE_BLOB_SIZE");
    rows.push({path:p,kind:k,oid:m[3],bytes:size});
  }
  need(rows.some(r=>r.path===STATE),"TRACKED_STATE_REQUIRED");
  return rows.sort((a,b)=>lexical(a.path,b.path));
}
function readParent({repo,parentHead,expectedParentTree}) {
  const root=safeRoot(repo);
  need(utf8.decode(git(root,["rev-parse","--show-toplevel"])).trim()===root,"REPO_ROOT_REQUIRED");
  const fmt=utf8.decode(git(root,["rev-parse","--show-object-format"])).trim();
  need(fmt==="sha1" || fmt==="sha256","GIT_OBJECT_FORMAT");
  const len=fmt==="sha1"?40:64;const oidPattern=new RegExp("^[0-9a-f]{"+len+"}$");
  need(typeof parentHead==="string" && oidPattern.test(parentHead),"EXACT_PARENT_COMMIT");
  need(utf8.decode(git(root,["cat-file","-t",parentHead])).trim()==="commit" &&
    utf8.decode(git(root,["rev-parse","--verify",parentHead+"^{commit}"])).trim()===parentHead,"COMMIT_ID_MISMATCH");
  const tree=utf8.decode(git(root,["rev-parse","--verify",parentHead+"^{tree}"])).trim();
  need(oidPattern.test(tree) && (expectedParentTree===undefined || expectedParentTree===tree),"PARENT_TREE_MISMATCH");
  const rows=parseLsTree(git(root,["ls-tree","-r","-l","-z","--full-tree",tree]),len);
  const records=[];
  for (const r of rows) {
    const b=git(root,["cat-file","blob",r.oid],Math.max(1024*1024,r.bytes+65536));
    need(b.length===r.bytes && crypto.createHash(fmt).update(Buffer.from("blob "+b.length+"\0")).update(b).digest("hex")===r.oid,"GIT_BLOB_IDENTITY");
    records.push(record(r.path,b));
  }
  return {repo:root,parentHead,parentTree:tree,records:sortedRecords(records)};
}
function absInRepo(repo,p) {need(validPath(p),"PATH_INVALID");return path.join(repo,...p.split("/"));}
function assertRegularPath(repo,p,missingOK=false) {
  let here=repo;const parts=p.split("/");
  for(let i=0;i<parts.length;i++){
    here=path.join(here,parts[i]);let st;
    try{st=fs.lstatSync(here);}catch(e){if(e.code==="ENOENT"&&missingOK)return false;throw e;}
    need(!st.isSymbolicLink() && (i===parts.length-1?st.isFile():st.isDirectory()),"NONREGULAR_INPUT_PATH:"+p);
  }
  return true;
}
function readInputBytes(repo,p,missingOK=false) {
  if(!assertRegularPath(repo,p,missingOK))return null;
  const full=absInRepo(repo,p),before=fs.lstatSync(full),b=fs.readFileSync(full),after=fs.lstatSync(full);
  need(before.dev===after.dev && before.ino===after.ino && before.size===after.size &&
    before.mtimeMs===after.mtimeMs && before.ctimeMs===after.ctimeMs && b.length===after.size && after.isFile() && !after.isSymbolicLink(),"INPUT_CHANGED_WHILE_READING:"+p);
  return b;
}
function readRecord(repo,p,missingOK=false) {
  const b=readInputBytes(repo,p,missingOK);return b===null?null:record(p,b);
}
function actualInventory(repo) {
  // Current enumeration is only a negative check against the independently Git-derived expected tree.
  const result=[];
  function walk(p) {
    const full=absInRepo(repo,p);let st;
    try{st=fs.lstatSync(full);}catch(e){if(e.code==="ENOENT")return;throw e;}
    need(st.isDirectory()&&!st.isSymbolicLink(),"INPUT_DIRECTORY_INVALID:"+p);
    for(const ent of fs.readdirSync(full,{withFileTypes:true})){
      const r=p+"/"+ent.name;need(validPath(r) && !ent.isSymbolicLink(),"INVENTORY_PATH_OR_LINK");
      if(ent.isDirectory())walk(r);else {need(ent.isFile()&&kindOf(r),"UNEXPECTED_NONREGULAR_INPUT");result.push(r);}
    }
  }
  for(const p of ["config",DATA+"/days",DATA+"/imports"])walk(p);
  if(assertRegularPath(repo,STATE,true))result.push(STATE);
  if(assertRegularPath(repo,RECOVERY,true))result.push(RECOVERY);
  if(assertRegularPath(repo,RECOVERY_PRIORITY,true))result.push(RECOVERY_PRIORITY);
  need(new Set(result).size===result.length,"DUPLICATE_INVENTORY");
  return result.sort(lexical);
}
function verifyExpected(repo, expected) {
  const rows=sortedRecords(expected);
  const paths=rows.map(r=>r.path);need(same(actualInventory(repo),paths),"EXACT_EXPECTED_INPUT_INVENTORY");
  for(const r of rows){const actual=readRecord(repo,r.path);need(same(actual,r),"INPUT_BYTES_CHANGED:"+r.path);}
  // A later CAS remains necessary; no claim this is an atomic filesystem snapshot.
  need(same(actualInventory(repo),paths),"INPUT_INVENTORY_DRIFT");
  const files=rows.filter(r=>r.kind!=="state"),state=rows.find(r=>r.path===STATE);
  need(state,"STAGED_STATE_REQUIRED");
  return {files,manifestSha256:fingerprint(files),configSha256:fingerprint(files.filter(r=>r.kind==="config")),stagedStateSha256:state.sha256};
}
function delta(parent,current) {
  const before=new Map(sortedRecords(parent).map(r=>[r.path,r])),after=new Map(sortedRecords(current).map(r=>[r.path,r]));
  return [...new Set([...before.keys(),...after.keys()])].sort(lexical).flatMap(p=>{
    const a=before.get(p)||null,b=after.get(p)||null;if(same(a,b))return [];
    return [{path:p,op:!a?"add":!b?"remove":"replace",oldBytes:a?.bytes??null,oldSha256:a?.sha256??null,newBytes:b?.bytes??null,newSha256:b?.sha256??null}];
  });
}
function applyChangeReceipt(parent,changes,{allowRemoval=false,allowPath=p=>kindOf(p)==="day"||p===STATE}={}) {
  // This function validates a receipt whose digest is independently authorized by the caller.
  // Runtime only invokes it for day/state add/replace; generic fixture tests may authorize a removal.
  const rows=new Map(sortedRecords(parent).map(r=>[r.path,r]));need(Array.isArray(changes),"CHANGES_ARRAY");
  const seen=new Set();let last=null;
  for(const c of changes){
    need(exactKeys(c,["path","op","oldBytes","oldSha256","newBytes","newSha256"])&&validPath(c.path)&&allowPath(c.path)&&!seen.has(c.path)&&(last===null||lexical(last,c.path)<0),"CHANGE_PATH_DUPLICATE_OR_NOT_AUTHORIZED");
    seen.add(c.path);last=c.path;const old=rows.get(c.path)||null;
    need(c.oldBytes===(old?.bytes??null)&&c.oldSha256===(old?.sha256??null),"CHANGE_OLD_PREIMAGE");
    if(c.op==="remove"){
      need(allowRemoval&&old&&c.path!==STATE&&c.newBytes===null&&c.newSha256===null,"REMOVE_NOT_AUTHORIZED");rows.delete(c.path);
    }else{
      need(c.op===(old?"replace":"add")&&Number.isSafeInteger(c.newBytes)&&c.newBytes>=0&&SHA256.test(c.newSha256)&&
       !(old&&old.bytes===c.newBytes&&old.sha256===c.newSha256),"CHANGE_NEW_POSTIMAGE");
      rows.set(c.path,{path:c.path,kind:kindOf(c.path),bytes:c.newBytes,sha256:c.newSha256});
    }
  }
  return sortedRecords([...rows.values()]);
}
function safeReceiptPath(repo,receiptPath) {
  need(typeof receiptPath==="string"&&path.isAbsolute(receiptPath)&&path.resolve(receiptPath)===receiptPath,"ABSOLUTE_RECEIPT_PATH");
  const rel=path.relative(repo,receiptPath);
  need(rel.startsWith(".."+path.sep)||path.isAbsolute(rel),"RECEIPT_OUTSIDE_REPO");
  need(fs.realpathSync(path.dirname(receiptPath))===path.dirname(receiptPath),"RECEIPT_PARENT_REAL");
  try{const st=fs.lstatSync(receiptPath);need(st.isFile()&&!st.isSymbolicLink(),"RECEIPT_REGULAR");}catch(e){if(e.code!=="ENOENT")throw e;}
  return receiptPath;
}
const STAGES=["collector-staged","repair-advisory","collector-final"];
function idList(v){need(Array.isArray(v)&&v.every(x=>typeof x==="string"&&VIDEO.test(x))&&new Set(v).size===v.length,"RECEIPT_ID_ARRAY");return [...v].sort(lexical);}
function receiptExpected(p,r){
  need(exactKeys(r,["schema","parentHead","parentTree","parentStateSha256","manifestSha256","configSha256","stagedStateSha256","files","changes","stage","retiredIds","holdIds","previousReceiptSha256"])&&
    r.schema===RECEIPT_SCHEMA&&r.parentHead===p.parentHead&&r.parentTree===p.parentTree&&
    r.parentStateSha256===p.records.find(x=>x.path===STATE).sha256&&STAGES.includes(r.stage)&&
    (r.previousReceiptSha256===null||SHA256.test(r.previousReceiptSha256)),"RECEIPT_SCOPE");
  const retired=idList(r.retiredIds),held=idList(r.holdIds);
  need(same(retired,r.retiredIds)&&same(held,r.holdIds)&&!retired.some(x=>held.includes(x))&&
    (r.stage==="collector-final"||retired.length===0),"RECEIPT_STAGE_IDS");
  const expected=applyChangeReceipt(p.records,r.changes);
  const files=expected.filter(x=>x.kind!=="state"),state=expected.find(x=>x.path===STATE);
  need(same(files,sortedRecords(r.files))&&same(files,r.files)&&r.manifestSha256===fingerprint(files)&&
    r.configSha256===fingerprint(files.filter(x=>x.kind==="config"))&&r.stagedStateSha256===state.sha256,"RECEIPT_MANIFEST_BINDING");
  return expected;
}
function validateEnv(repo,dataRoot) {
  need(path.resolve(dataRoot)===path.join(repo,DATA),"EXACT_DATA_ROOT");
  for(const [k,p] of Object.entries({STATIC_COLLECTED_CHANNELS:"config/collected-vtubers.json",STATIC_ARTIST_CATALOG_ROOT:"config/artist-catalogs",STATIC_YORUSHIKA_CATALOG:"config/yorushika-catalog.json"})){
    if(process.env[k])need(path.resolve(process.env[k])===path.join(repo,p),"UNPINNED_CONFIG_OVERRIDE:"+k);
  }
}
function openCoverageTransaction({repo,dataRoot,parentHead,receiptPath,expectedParentTree,expectedReceiptSha256}) {
  const p=readParent({repo,parentHead,expectedParentTree});validateEnv(p.repo,dataRoot);receiptPath=safeReceiptPath(p.repo,receiptPath);
  let expected=p.records,priorStage=null,priorSha=null;
  if(fs.existsSync(receiptPath)){
    need(typeof expectedReceiptSha256==="string"&&SHA256.test(expectedReceiptSha256),"INDEPENDENT_PRIOR_RECEIPT_SHA_REQUIRED");
    const bytes=fs.readFileSync(receiptPath);need(sha(bytes)===expectedReceiptSha256,"PRIOR_RECEIPT_DIGEST");
    const r=parseJson(bytes,"receipt");expected=receiptExpected(p,r);priorStage=r.stage;priorSha=expectedReceiptSha256;
  }else need(!expectedReceiptSha256,"EXPECTED_PRIOR_RECEIPT_MISSING");
  let sealed=false;
  function verify(){
    const v=verifyExpected(p.repo,expected);
    return {...v,parentHead:p.parentHead,parentTree:p.parentTree,parentStateSha256:p.records.find(r=>r.path===STATE).sha256,priorStage};
  }
  verify();
  function readInput(absolutePath){
    need(typeof absolutePath==="string"&&path.isAbsolute(absolutePath)&&path.resolve(absolutePath)===absolutePath,"READ_INPUT_ABSOLUTE");
    const rel=path.relative(p.repo,absolutePath).split(path.sep).join("/");
    need(validPath(rel),"READ_INPUT_PATH");const wanted=expected.find(r=>r.path===rel);
    need(wanted,"READ_INPUT_NOT_EXPECTED");const bytes=readInputBytes(p.repo,rel);
    need(same(record(rel,bytes),wanted),"READ_INPUT_POSTIMAGE_MISMATCH");return bytes;
  }
  function files(kind){
    need(kind===undefined||["day","import","config","state"].includes(kind),"FILES_KIND");
    return sortedRecords(expected.filter(r=>!kind?r.kind!=="state":r.kind===kind));
  }
  function recordWrite(absolutePath,intendedBody,writeFn){
    need(!sealed&&priorStage!=="collector-final"&&typeof absolutePath==="string"&&path.isAbsolute(absolutePath)&&path.resolve(absolutePath)===absolutePath&&typeof writeFn==="function","WRITE_SCOPE");
    const relative=path.relative(p.repo,absolutePath).split(path.sep).join("/");
    need(validPath(relative)&&(kindOf(relative)==="day"||relative===STATE),"WRITE_PATH_NOT_AUTHORIZED");
    const b=Buffer.isBuffer(intendedBody)?Buffer.from(intendedBody):typeof intendedBody==="string"?Buffer.from(intendedBody,"utf8"):null;
    need(b,"INTENDED_BODY_BYTES");const next=record(relative,b);
    const previous=expected.find(r=>r.path===relative)||null;
    need(same(readRecord(p.repo,relative,true),previous),"WRITE_OLD_PREIMAGE_DRIFT");
    const result=writeFn();need(!result||typeof result.then!=="function","ASYNC_WRITE_UNSUPPORTED");
    need(same(readRecord(p.repo,relative),next),"WRITE_POSTIMAGE_MISMATCH");
    expected=sortedRecords([...expected.filter(r=>r.path!==relative),next]);
    return result;
  }
  function seal({stage,projectionManifestSha256,retiredIds=[],holdIds=[]}){
    need(!sealed&&STAGES.includes(stage)&&priorStage!=="collector-final","SEAL_STAGE");
    need(priorStage===null?stage==="collector-staged"||stage==="repair-advisory":priorStage==="collector-staged"?stage==="repair-advisory"||stage==="collector-final":priorStage==="repair-advisory"&&stage==="collector-staged","SEAL_STAGE_SEQUENCE");
    const v=verify();need(projectionManifestSha256===v.manifestSha256,"FINAL_PROJECTION_MANIFEST_MISMATCH");
    const r={schema:RECEIPT_SCHEMA,parentHead:v.parentHead,parentTree:v.parentTree,parentStateSha256:v.parentStateSha256,manifestSha256:v.manifestSha256,configSha256:v.configSha256,stagedStateSha256:v.stagedStateSha256,files:v.files,changes:delta(p.records,expected),stage,retiredIds:idList(retiredIds),holdIds:idList(holdIds),previousReceiptSha256:priorSha};
    need(same(receiptExpected(p,r),expected),"SEALED_RECEIPT_REPLAY");
    const bytes=Buffer.from(JSON.stringify(r,null,2)+"\n");
    if(priorSha)need(fs.existsSync(receiptPath)&&sha(fs.readFileSync(receiptPath))===priorSha,"RECEIPT_CAS_DRIFT");else need(!fs.existsSync(receiptPath),"RECEIPT_UNEXPECTED_EXISTS");
    const tmp=receiptPath+".tmp-"+crypto.randomBytes(12).toString("hex");let fd;
    try{fd=fs.openSync(tmp,"wx",0o600);fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(tmp,receiptPath);}
    finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
    sealed=true;return {...r,receiptSha256:sha(bytes)};
  }
  return Object.freeze({verify,recordWrite,readInput,files,seal,priorStage});
}
function verifyFinalCoverageReceipt({repo,dataRoot,parentHead,receiptPath,expectedParentTree,expectedReceiptSha256}) {
  need(SHA256.test(expectedReceiptSha256||""),"FINAL_RECEIPT_SHA_REQUIRED");
  const t=openCoverageTransaction({repo,dataRoot,parentHead,receiptPath,expectedParentTree,expectedReceiptSha256});
  need(t.priorStage==="collector-final","FINAL_RECEIPT_STAGE_REQUIRED");
  return {...t.verify(),stage:"collector-final",receiptSha256:expectedReceiptSha256};
}
module.exports={openCoverageTransaction,verifyFinalCoverageReceipt,readParent,parseLsTree,applyChangeReceipt,verifyExpected,fingerprint,validateBytes,kindOf,sha};
