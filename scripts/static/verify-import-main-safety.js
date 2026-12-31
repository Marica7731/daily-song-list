#!/usr/bin/env node
'use strict';
// Independent pre-copy gate for the legacy broad archive import. No remote calls.
// The actual parent commit and archive source commit have already been captured.
const fs=require('node:fs'), path=require('node:path'), cp=require('node:child_process'), crypto=require('node:crypto'), util=require('node:util');
const STATE='data/static/v1/state.json', APPROVAL='config/static-import-state-additions.json', DAYS_APPROVAL='config/static-import-day-additions.json', DAYS='data/static/v1/days/';
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const CODE_PREFIX=['.github/workflows/','scripts/static/','test/static-exact-parent-publication','test/static-import-coverage','test/static-coverage-','test/verify-import-main-safety'];
const CODE_EXACT=new Set(['.github/dirty-heartbeat.trigger','scripts/apply-curation-patch.js','scripts/update-songlist.js','scripts/song-utils.js','scripts/curation.js','scripts/blocked-vtuber-utils.js','scripts/build-runtime-data.js','scripts/entry-repair.js','scripts/range-config.js','scripts/song-aliases.js','scripts/song-search-index.js','scripts/video-catalog.js','scripts/channel-metadata-cache.js','scripts/recent-all-continuity.js','scripts/vsinger-http/runtime-importer.js','scripts/vsinger-http/model.js','scripts/vsinger-http/html-utils.js','assets/frontend-utils.js','assets/ranking-utils.js','assets/source-filter.js','assets/static-search-utils.js','package.json','package-lock.json','test/static-recovery-preservation.test.js','test/static-github-pipeline.test.mjs']);
const REVIEW_PREFIX=['data/static/v1/imports/','data/static/v1/recovery/','data/review/heartbeat-','config/artist-catalogs/'];
const REVIEW_EXACT=new Set(['data/static/v1/state.json','config/curation-overrides.json','config/collected-vtubers.json','config/non-song-rules.json',APPROVAL,DAYS_APPROVAL]);
const KEPT_WORKFLOWS=new Set(['check-code.yml','static-update.yml','static-repair-dropped.yml','static-freshness-watchdog.yml','static-recover-history.yml','heartbeat-dirty-data.yml','deploy-pages.yml'].map(s=>'.github/workflows/'+s));
function need(v,m){if(!v)throw Error(m)}
function oid(v){need(typeof v==='string'&&/^[0-9a-f]{40}$/.test(v),'INVALID_OID');return v}
function git(repo,args){const r=cp.spawnSync('git',args,{cwd:repo,encoding:'utf8',maxBuffer:64*1024*1024});if(r.error)throw r.error;need(r.status===0,'GIT_'+args[0]+'_FAILED');return r.stdout}
function gitBytes(repo,args){const r=cp.spawnSync('git',args,{cwd:repo,encoding:null,maxBuffer:64*1024*1024});if(r.error)throw r.error;need(r.status===0,'GIT_'+args[0]+'_FAILED');return r.stdout}
function head(repo){return oid(git(repo,['rev-parse','HEAD']).trim())}
function protectedPath(f){return CODE_EXACT.has(f)||REVIEW_EXACT.has(f)||CODE_PREFIX.some(p=>f.startsWith(p))||REVIEW_PREFIX.some(p=>f.startsWith(p))}
function safePath(p){need(p&&!path.isAbsolute(p)&&!p.includes('\\')&&!p.split('/').some(c=>!c||c==='.'||c==='..')&&!/[\x00\r\n]/.test(p),'UNSAFE_TREE_PATH');return p}
function tree(repo,commit){const m=new Map();const rows=git(repo,['ls-tree','-r','-z',oid(commit)]).split('\0');need(rows.pop()==='','TREE_NOT_NUL');for(const row of rows){const a=/^(\d+) (blob|commit) ([0-9a-f]{40})\t([\s\S]+)$/.exec(row);need(a,'TREE_RECORD_INVALID');const f=safePath(a[4]);need(!m.has(f),'DUPLICATE_TREE_PATH');m.set(f,{mode:a[1],type:a[2],oid:a[3]})}return m}
function presentFile(root,f){
 // A symlink or regular-file ancestor could replace a whole protected subtree during rsync.
 let dest=root;
 const parts=safePath(f).split('/');
 for(let i=0;i<parts.length;i++){
  dest=path.join(dest,parts[i]);let st;
  try{st=fs.lstatSync(dest)}catch(e){if(e.code==='ENOENT')return null;throw e}
  need(!st.isSymbolicLink(),'SOURCE_SYMLINK_PROTECTED_PATH '+f);
  if(i<parts.length-1) need(st.isDirectory(),'SOURCE_NON_DIRECTORY_PROTECTED_ANCESTOR '+f);
  else {need(st.isFile(),'SOURCE_NON_REGULAR_PROTECTED_PATH '+f);return {dest,mode:(st.mode&0o111)?'100755':'100644'}}
 }
 return null;
}
function allowedFilteredDeletion(f){
 // Matches existing source-only .github cleanup. No edits/deletions elsewhere.
 if(f.startsWith('.github/workflows/'))return !KEPT_WORKFLOWS.has(f);
 return f.startsWith('.github/')&&f!=='.github/dirty-heartbeat.trigger';
}
function verifySourceCheckout(root){
 const raw=git(root,['status','--porcelain=v1','--untracked-files=all','--no-renames','-z']).split('\0');
 need(raw.pop()==='','SOURCE_STATUS_NOT_NUL');
 for(const row of raw){need(row.startsWith(' D ')&&allowedFilteredDeletion(safePath(row.slice(3))),'SOURCE_UNEXPECTED_WORKTREE_CHANGE '+row.slice(3))}
 const ignored=git(root,['ls-files','--others','--ignored','--exclude-standard','-z']).split('\0');need(ignored.pop()===''&&!ignored.length,'SOURCE_UNTRACKED_IGNORED_CONTENT');
}
// Reject duplicate JSON keys before comparing typed records. Native JSON.parse validates syntax;
 // the independent scanner prevents last-key-wins ambiguity on differing state.
function strictJSON(raw){
 const s=new TextDecoder('utf-8',{fatal:true}).decode(raw);const parsed=JSON.parse(s);let i=0;
 const ws=()=>{while(/\s/u.test(s[i]||'')&&i<s.length)i++};
 function string(){need(s[i]==='"','STATE_JSON_KEY_EXPECTED');let j=i++;while(i<s.length){if(s[i]==='\\'){i+=2;continue}if(s[i++]==='"')return JSON.parse(s.slice(j,i));}throw Error('STATE_JSON_STRING_UNCLOSED')}
 function step(depth=0){need(depth<128,'STATE_JSON_DEPTH');ws();const c=s[i];if(c==='{'){i++;ws();const keys=new Set();if(s[i]==='}'){i++;return}for(;;){ws();const k=string();need(!keys.has(k),'STATE_JSON_DUPLICATE_KEY '+k);keys.add(k);ws();need(s[i++]===':','STATE_JSON_COLON');step(depth+1);ws();if(s[i]==='}'){i++;return}need(s[i++]===',','STATE_JSON_OBJECT_SEPARATOR')}}if(c==='['){i++;ws();if(s[i]===']'){i++;return}for(;;){step(depth+1);ws();if(s[i]===']'){i++;return}need(s[i++]===',','STATE_JSON_ARRAY_SEPARATOR')}}if(c==='"'){string();return}const m=/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(s.slice(i));need(m,'STATE_JSON_VALUE');i+=m[0].length}
 step();ws();need(i===s.length,'STATE_JSON_TRAILING');function finite(v){if(typeof v==='number')need(Number.isFinite(v),'JSON_NONFINITE');else if(v&&typeof v==='object')Object.values(v).forEach(finite)}finite(parsed);return parsed;
}
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v), eq=util.isDeepStrictEqual;
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{11}$/.test(v);
const iso=v=>typeof v==='string'&&v.length>0&&Number.isFinite(Date.parse(v));
function state(raw){
 const z=strictJSON(raw);need(obj(z)&&z.schemaVersion===1&&z.noSongAttemptsSchema===2&&iso(z.continuityStart)&&iso(z.updatedAt)&&Array.isArray(z.historyGaps)&&Array.isArray(z.sourceSnapshots)&&Array.isArray(z.processedVideoIds)&&Array.isArray(z.queue)&&obj(z.noSongAttempts),'IMPORT_STATE_INCOMPLETE_SCHEMA');
 need(z.processedVideoIds.every(id)&&new Set(z.processedVideoIds).size===z.processedVideoIds.length,'IMPORT_PROCESSED_INVALID');
 const queueKeys=new Set(),strings=['title','channelName','channelId','channelHandle','keyword','sourceGroup','sourceUrl','publishedText','durationText','thumbnailUrl','snapshotId'];
 for(const q of z.queue){need(obj(q)&&id(q.videoId)&&!queueKeys.has(q.videoId)&&strings.every(k=>typeof q[k]==='string')&&q.snapshotId&&q.sourceGroup&&iso(q.snapshotCapturedAt)&&['keywords','sourceGroups','sourceUrls'].every(k=>Array.isArray(q[k])&&q[k].every(x=>typeof x==='string'))&&(q.publishedTimestamp===null||typeof q.publishedTimestamp==='number'&&Number.isFinite(q.publishedTimestamp)||typeof q.publishedTimestamp==='string'&&q.publishedTimestamp.length>0)&&!('fixtureDetail' in q),'IMPORT_QUEUE_RECORD_INVALID');queueKeys.add(q.videoId)}
 for(const [key,r] of Object.entries(z.noSongAttempts)){need(id(key)&&obj(r)&&Number.isSafeInteger(r.attempts)&&r.attempts>=0&&iso(r.firstSeenAt)&&iso(r.lastAttemptAt)&&Date.parse(r.lastAttemptAt)>=Date.parse(r.firstSeenAt)&&typeof r.lastResult==='string'&&r.lastResult.length>0,'IMPORT_RETRY_RECORD_INVALID '+key)}
 return z;
}
function stateTransition(repo,parent,src,sourceHead,parentRaw,sourceRaw){
 if(parentRaw.equals(sourceRaw))return {mode:'byte-identical',approvalSha256:null};
 const a=state(parentRaw),b=state(sourceRaw),special=new Set(['queue','processedVideoIds','noSongAttempts']);
 const aa=Object.fromEntries(Object.entries(a).filter(([k])=>!special.has(k)));
 const bb=Object.fromEntries(Object.entries(b).filter(([k])=>!special.has(k)));
 need(eq(aa,bb),'IMPORT_STATE_NON_ADDITIVE_TOP_LEVEL_DRIFT');
 need(b.queue.length>=a.queue.length&&eq(a.queue,b.queue.slice(0,a.queue.length)),'IMPORT_STATE_QUEUE_REMOVAL_REORDER_OR_REPLACEMENT');
 const oldProcessed=new Set(a.processedVideoIds);
 need(eq(a.processedVideoIds,b.processedVideoIds.filter(k=>oldProcessed.has(k))),'IMPORT_STATE_PROCESSED_REMOVAL_OR_REORDER');
 for(const [k,v] of Object.entries(a.noSongAttempts))need(Object.prototype.hasOwnProperty.call(b.noSongAttempts,k)&&eq(v,b.noSongAttempts[k]),'IMPORT_STATE_RETRY_REMOVAL_OR_FIELD_DRIFT '+k);
 const add={queue:b.queue.slice(a.queue.length).map(q=>q.videoId).sort(),processedVideoIds:b.processedVideoIds.filter(k=>!oldProcessed.has(k)).sort(),noSongAttempts:Object.keys(b.noSongAttempts).filter(k=>!Object.prototype.hasOwnProperty.call(a.noSongAttempts,k)).sort()};
 const qb=new Set(b.queue.map(q=>q.videoId)),rb=new Set(Object.keys(b.noSongAttempts)),pb=new Set(b.processedVideoIds);
 for(const k of add.processedVideoIds)need(!qb.has(k)&&!rb.has(k),'IMPORT_NEW_PROCESSED_RETIRES_QUEUE_OR_RETRY '+k);
 for(const k of [...add.queue,...add.noSongAttempts])need(!pb.has(k),'IMPORT_NEW_QUEUE_OR_RETRY_ALREADY_PROCESSED '+k);
 need(Object.values(add).some(x=>x.length),'IMPORT_DIFFERENT_STATE_NO_ADDITIONS');
 // No self-issued source receipt: explicit reviewed approval must already be committed in the actual parent.
 const approved=gitBytes(repo,['show',parent+':'+APPROVAL]);const manifest=strictJSON(approved);
 const sourceTree=oid(git(src,['rev-parse',sourceHead+'^{tree}']).trim());
 need(obj(manifest)&&eq(Object.keys(manifest).sort(),['schema','approvalScope','sourceHead','sourceTree','parentStateSha256','sourceStateSha256','approvedAdditions'].sort())&&manifest.schema==='dsl-reviewed-import-state-additions/v1'&&manifest.approvalScope==='source-only-additive-no-retirement'&&manifest.sourceHead===sourceHead&&manifest.sourceTree===sourceTree&&manifest.parentStateSha256===sha(parentRaw)&&manifest.sourceStateSha256===sha(sourceRaw)&&eq(manifest.approvedAdditions,add),'IMPORT_STATE_APPROVED_ADDITIONS_MANIFEST_MISMATCH');
 return {mode:'explicit-approved-additions-only',approvalSha256:sha(approved),addedCounts:Object.fromEntries(Object.entries(add).map(([k,v])=>[k,v.length]))};
}
function canonical(v){if(v===null||typeof v!=='object')return JSON.stringify(v);if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';}
function dayOf(f){const m=/^data\/static\/v1\/days\/(\d{4}-\d{2}-\d{2})(?:\.json|\/part-\d{4}\.json)$/.exec(f);need(m&&iso(m[1]+'T00:00:00Z')&&new Date(m[1]+'T00:00:00Z').toISOString().slice(0,10)===m[1],'INVALID_DAY_SHARD_PATH '+f);return m[1]}
function dayPaths(m){const r=new Map();for(const [f,x] of m)if(f.startsWith(DAYS)){dayOf(f);need(x.type==='blob'&&['100644','100755'].includes(x.mode),'DAY_NOT_REGULAR '+f);r.set(f,x)}return r}
function inv(m){return [...m].sort(([a],[b])=>a.localeCompare(b)).map(([path,x])=>({path,mode:x.mode,gitBlob:x.oid}))}
function inventorySha(m){return sha(Buffer.from(canonical(inv(m)),'utf8'))}
function rawDayTransition(repo,parent,src,sourceHead,pm,sm,cm,whole){
 const old=dayPaths(pm),incoming=dayPaths(sm),final=whole?new Map():new Map(old);
 for(const [f,x] of incoming){
  const file=presentFile(src,f);need(file,'IMPORT_SOURCE_DAY_SHARD_MISSING '+f);
  need(file.mode===x.mode&&oid(git(src,['hash-object','--no-filters','--',file.dest]).trim())===x.oid,'IMPORT_SOURCE_DAY_SHARD_DRIFT '+f);final.set(f,x);
 }
 if(!whole)for(const [f] of old)if(!incoming.has(f))need(!presentFile(src,f),'IMPORT_SOURCE_UNTRACKED_DAY_OVERWRITE '+f);
 if(cm)need(eq(inv(final),inv(dayPaths(cm))),'IMPORT_COMMITTED_DAY_INVENTORY_DRIFT');
 const parentDaysSha256=inventorySha(old),finalDaysSha256=inventorySha(final);
 if(parentDaysSha256===finalDaysSha256)return {mode:'byte-identical-day-inventory',parentDaysSha256,finalDaysSha256,approvalSha256:null};
 // Different raw shard layout/content requires separate explicit approval in parent; never self-approve from archive.
 const approved=gitBytes(repo,['show',parent+':'+DAYS_APPROVAL]);const manifest=strictJSON(approved);
 const sourceTree=oid(git(src,['rev-parse',sourceHead+'^{tree}']).trim());
 need(obj(manifest)&&eq(Object.keys(manifest).sort(),['schema','approvalScope','sourceHead','sourceTree','parentDaysSha256','finalDaysSha256','approvedAddedVideos'].sort())&&manifest.schema==='dsl-reviewed-import-day-additions/v1'&&manifest.approvalScope==='raw-day-no-loss-additive-or-repartition'&&manifest.sourceHead===sourceHead&&manifest.sourceTree===sourceTree&&manifest.parentDaysSha256===parentDaysSha256&&manifest.finalDaysSha256===finalDaysSha256&&Array.isArray(manifest.approvedAddedVideos),'IMPORT_DAY_APPROVAL_MANIFEST_MISMATCH');
 const oldRecords=new Map(),oldVideos=new Set(),oldOccurrences=new Set(),added=[],newVideos=new Set(),newOccurrences=new Set();
 function rows(mapping,finalPass){
  for(const [f] of mapping){
   const day=dayOf(f),isSource=finalPass&&incoming.has(f);
   const raw=isSource?gitBytes(src,['show',sourceHead+':'+f]):gitBytes(repo,['show',parent+':'+f]);
   const z=strictJSON(raw);need(obj(z)&&z.schemaVersion===1&&z.day===day&&Array.isArray(z.videos),'IMPORT_DAY_SCHEMA_INVALID '+f);
   for(const v of z.videos){
    need(obj(v)&&id(v.videoId)&&Array.isArray(v.songs),'IMPORT_RAW_VIDEO_SCHEMA_INVALID '+f);
    const hash=sha(Buffer.from(canonical(v),'utf8')),key=day+':'+v.videoId+':'+hash;
    if(!finalPass){oldRecords.set(key,(oldRecords.get(key)||0)+1);oldVideos.add(v.videoId);for(const s of v.songs)if(obj(s)&&typeof s.occurrenceId==='string'&&s.occurrenceId)oldOccurrences.add(s.occurrenceId);continue}
    const count=oldRecords.get(key)||0;
    if(count){oldRecords.set(key,count-1);continue}
    need(!oldVideos.has(v.videoId)&&!newVideos.has(v.videoId),'IMPORT_RAW_VIDEO_DUPLICATE_OR_REPLACED '+v.videoId);
    need(v.songs.length>0,'IMPORT_NEW_VIDEO_WITHOUT_SONGS '+v.videoId);
    newVideos.add(v.videoId);
    for(const s of v.songs){
     need(obj(s)&&typeof s.occurrenceId==='string'&&s.occurrenceId&&typeof s.sourceId==='string'&&s.sourceId&&typeof s.sourceHash==='string'&&/^[0-9a-f]{64}$/.test(s.sourceHash)&&typeof s.raw==='string'&&s.raw.trim()&&typeof s.seconds==='number'&&Number.isFinite(s.seconds)&&s.seconds>=0,'IMPORT_NEW_OCCURRENCE_SOURCE_IDENTITY_INVALID '+v.videoId);
     need(!oldOccurrences.has(s.occurrenceId)&&!newOccurrences.has(s.occurrenceId),'IMPORT_RAW_OCCURRENCE_DUPLICATE '+s.occurrenceId);newOccurrences.add(s.occurrenceId);
    }
    added.push({day,videoId:v.videoId,recordSha256:hash});
   }
  }
 }
 rows(old,false);rows(final,true);need([...oldRecords.values()].every(n=>n===0),'IMPORT_PARENT_RAW_VIDEO_OR_OCCURRENCE_LOSS');
 added.sort((a,b)=>a.day.localeCompare(b.day)||a.videoId.localeCompare(b.videoId)||a.recordSha256.localeCompare(b.recordSha256));
 need(eq(manifest.approvedAddedVideos,added),'IMPORT_DAY_APPROVED_ADDITIONS_MISMATCH');
 return {mode:'explicit-approved-raw-no-loss',parentDaysSha256,finalDaysSha256,approvalSha256:sha(approved),parentRawRecordKinds:oldRecords.size,addedVideos:added.length,addedOccurrences:newOccurrences.size};
}
function verify(repo,parent,sourceHead,sourceRoot,committedCandidate=null){
 need(path.isAbsolute(sourceRoot),'SOURCE_ROOT_NOT_ABSOLUTE');
 const src=fs.realpathSync(sourceRoot),dst=fs.realpathSync(repo);
 need(src===path.resolve(sourceRoot)&&src!==dst&&!src.startsWith(dst+path.sep)&&!dst.startsWith(src+path.sep),'SOURCE_ROOT_ALIAS_OR_OVERLAP');
 need(head(repo)===oid(committedCandidate||parent),'PARENT_HEAD_DRIFT');oid(parent);need(head(src)===oid(sourceHead),'SOURCE_HEAD_DRIFT');
 if(committedCandidate)need(git(repo,['rev-list','--parents','-n','1',committedCandidate]).trim()===committedCandidate+' '+parent,'IMPORT_CANDIDATE_NOT_PARENT_CHILD');
 verifySourceCheckout(src);
 const pm=tree(repo,parent),sm=tree(src,sourceHead),cm=committedCandidate?tree(repo,committedCandidate):null,union=new Set([...pm.keys(),...sm.keys(),...(cm?cm.keys():[])].filter(protectedPath));
 let compared=0,preservedAbsent=0,transition=null;
 for(const f of [...union].sort()){
  const old=pm.get(f),source=sm.get(f),file=presentFile(src,f);
  if(cm&&f!==STATE)need(eq(old,cm.get(f)),'IMPORT_COMMITTED_PROTECTED_PATH_DRIFT '+f);
  if(!file){need(f!==STATE,'IMPORT_SOURCE_STATE_MISSING');if(old)preservedAbsent++;continue}
  need(old,'SOURCE_ADDS_PROTECTED_PATH '+f);
  need(source&&source.type==='blob'&&old.type==='blob'&&['100644','100755'].includes(old.mode),'PROTECTED_PATH_NOT_TRACKED_REGULAR '+f);
  // compare immutable parent blob and mode to actual source bytes, not a mutable destination file.
  const actual=oid(git(src,['hash-object','--no-filters','--',file.dest]).trim());
  need(actual===source.oid&&file.mode===source.mode,'SOURCE_PROTECTED_BLOB_DRIFT '+f);
  if(f===STATE){need(file.mode===old.mode,'IMPORT_STATE_MODE_DRIFT');const parentRaw=gitBytes(repo,['show',parent+':'+STATE]),sourceRaw=fs.readFileSync(file.dest);transition=stateTransition(repo,parent,src,sourceHead,parentRaw,sourceRaw);if(cm)need(eq(cm.get(f),source),'IMPORT_COMMITTED_STATE_NOT_EXACT_SOURCE');}
  else need(actual===old.oid&&file.mode===old.mode,'SOURCE_PROTECTED_PARENT_INCOMPATIBLE '+f);
  compared++;
 }
 need(transition,'IMPORT_STATE_REQUIRED');const dayTransition=rawDayTransition(repo,parent,src,sourceHead,pm,sm,cm,false);need(head(repo)===(committedCandidate||parent)&&head(src)===sourceHead,'PARENT_OR_SOURCE_MOVED_DURING_CHECK');
 return {parent,sourceHead,protectedCompared:compared,parentProtectedAbsentSourcePreservedByNoDelete:preservedAbsent,stateTransition:transition,dayTransition};
}
if(require.main===module){
 try{need(process.argv.length===5,'USAGE_PARENT_SOURCEHEAD_ROOT');console.log('STATIC_IMPORT_MAIN_SAFETY_OK '+JSON.stringify(verify(process.cwd(),...process.argv.slice(2))))}
 catch(e){console.error('STATIC_IMPORT_MAIN_SAFETY_HOLD '+e.message);process.exitCode=75}
}
function verifyCommitted(repo,parent,candidate,sourceHead,sourceRoot){return verify(repo,parent,sourceHead,sourceRoot,candidate)}
function verifyImportState(repo,parent,sourceHead,sourceRoot,committedCandidate=null){
 // Data-only import uses whole replacement, so parent reviewed data files may not be absent from source.
 need(path.isAbsolute(sourceRoot),'SOURCE_ROOT_NOT_ABSOLUTE');
 const src=fs.realpathSync(sourceRoot),dst=fs.realpathSync(repo);
 need(src===path.resolve(sourceRoot)&&src!==dst&&!src.startsWith(dst+path.sep)&&!dst.startsWith(src+path.sep),'SOURCE_ROOT_ALIAS_OR_OVERLAP');
 need(head(repo)===oid(committedCandidate||parent),'PARENT_HEAD_DRIFT');oid(parent);
 need(head(src)===oid(sourceHead),'SOURCE_HEAD_DRIFT');verifySourceCheckout(src);
 if(committedCandidate)need(git(repo,['rev-list','--parents','-n','1',committedCandidate]).trim()===committedCandidate+' '+parent,'IMPORT_CANDIDATE_NOT_PARENT_CHILD');
 const pm=tree(repo,parent),sm=tree(src,sourceHead),cm=committedCandidate?tree(repo,committedCandidate):null;
 const dataProtected=f=>f===STATE||f.startsWith('data/static/v1/imports/')||f.startsWith('data/static/v1/recovery/');
 const union=new Set([...pm.keys(),...sm.keys(),...(cm?cm.keys():[])].filter(dataProtected));
 let transition=null,compared=0;
 for(const f of [...union].sort()){
  const old=pm.get(f),source=sm.get(f),file=presentFile(src,f);
  need(old&&source&&file,'WHOLE_IMPORT_PROTECTED_SOURCE_PATH_MISSING_OR_NEW '+f);
  need(old.type==='blob'&&source.type==='blob'&&['100644','100755'].includes(old.mode),'PROTECTED_PATH_NOT_TRACKED_REGULAR '+f);
  const actual=oid(git(src,['hash-object','--no-filters','--',file.dest]).trim());
  need(actual===source.oid&&file.mode===source.mode,'SOURCE_PROTECTED_BLOB_DRIFT '+f);
  if(f===STATE){need(file.mode===old.mode,'IMPORT_STATE_MODE_DRIFT');transition=stateTransition(repo,parent,src,sourceHead,gitBytes(repo,['show',parent+':'+STATE]),fs.readFileSync(file.dest));if(cm)need(eq(cm.get(f),source),'IMPORT_COMMITTED_STATE_NOT_EXACT_SOURCE');}
  else {need(actual===old.oid&&file.mode===old.mode,'SOURCE_PROTECTED_PARENT_INCOMPATIBLE '+f);if(cm)need(eq(cm.get(f),old),'IMPORT_COMMITTED_PROTECTED_PATH_DRIFT '+f);}
  compared++;
 }
 need(transition,'IMPORT_STATE_REQUIRED');const dayTransition=rawDayTransition(repo,parent,src,sourceHead,pm,sm,cm,true);need(head(repo)===(committedCandidate||parent)&&head(src)===sourceHead,'PARENT_OR_SOURCE_MOVED_DURING_CHECK');
 return {parent,sourceHead,protectedCompared:compared,stateTransition:transition,dayTransition};
}
module.exports={verify,verifyCommitted,verifyImportState,protectedPath,allowedFilteredDeletion,stateTransition};
