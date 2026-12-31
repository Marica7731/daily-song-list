#!/usr/bin/env node
'use strict';
// One exact-parent publication; staging must be complete and independently validated first.
const fs=require('node:fs'); const path=require('node:path');
const crypto=require('node:crypto'); const {spawnSync}=require('node:child_process');
const REF='refs/heads/main', PREFIX='data/static/v1/', STATE=PREFIX+'state.json';
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function need(v,m){if(!v)throw new Error(m)}
function oid(v){need(typeof v==='string'&&/^[0-9a-f]{40}$/.test(v),'INVALID_GIT_OID');return v}
function digest(v){need(typeof v==='string'&&/^[0-9a-f]{64}$/.test(v),'INVALID_SHA256');return v}
function git(repo,args,{text=true,acceptFail=false}={}){
 const r=spawnSync('git',['--no-replace-objects',...args],{cwd:repo,encoding:text?'utf8':null,maxBuffer:128*1024*1024,env:{...process.env,GIT_NO_REPLACE_OBJECTS:'1'}});
 if(r.error)throw r.error;
 if(!acceptFail)need(r.status===0,`GIT_FAILED ${args[0]} (${r.status}) ${String(r.stderr).trim()}`);
 return r;
}
const gt=(repo,args)=>git(repo,args).stdout.trim();
const blob=(repo,ref,file)=>git(repo,['cat-file','blob',`${oid(ref)}:${file}`],{text:false}).stdout;
function remoteHead(repo){
 const out=gt(repo,['ls-remote','--exit-code','--refs','origin',REF]);
 const m=/^([0-9a-f]{40})\trefs\/heads\/main$/.exec(out);
 need(m,'REMOTE_MAIN_NOT_EXACT');return m[1];
}
function changedPaths(repo){
 const raw=git(repo,['status','--porcelain=v1','-z','--untracked-files=all','--no-renames'],{text:false}).stdout;
 const fields=raw.toString('utf8').split('\0');need(fields.pop()==='','PORCELAIN_NOT_NUL');
 return fields.map(x=>{need(x.length>=4&&x[2]===' ','PORCELAIN_BAD_RECORD');return x.slice(3)});
}
const HEARTBEAT_PATHS=new Set(['config/curation-overrides.json','data/review/heartbeat-state.json','data/review/heartbeat-summary.json']);
const DERIVED=/^data\/static\/v1\/(?:entities\/|rankings\/|search\/|sources\/|meta\.json$|quality-audit\.json$|quality-review\.json$)/;
const SAFETY_WORKFLOWS=new Set(['static-update.yml','static-repair-dropped.yml','static-recover-history.yml','import-static.yml','discover-vtuber-streams.yml','heartbeat-dirty-data.yml','import-main-no-history.yml','check-code.yml','deploy-pages.yml','static-freshness-watchdog.yml'].map(n=>'.github/workflows/'+n));
function protectedPath(f){return f==='test/static-recovery-preservation.test.js'||f==='test/static-github-pipeline.test.mjs'||SAFETY_WORKFLOWS.has(f)||f.startsWith('scripts/static/')||f.startsWith('test/static-exact-parent-publication')||f.startsWith('test/static-import-coverage')||f.startsWith('test/static-coverage-');}
function pathOK(f){return typeof f==='string'&&f.length>0&&!f.startsWith('/')&&!/[\\:\x00-\x1f\x7f]/.test(f)&&f.split('/').every(x=>x&&x!=='.'&&x!=='..'&&x!=='.git');}
function exactPathList(paths,opts={}){need(paths.length===new Set(paths).size,'DUPLICATE_CHANGED_PATH');for(const f of paths){let ok=false;if(opts.mode==='discover'){need(/^[a-z0-9][a-z0-9-]{0,62}$/.test(opts.slug||''),'EXACT_CHANNEL_SLUG_REQUIRED');ok=f===PREFIX+'imports/'+opts.slug+'.json';}else if(opts.mode==='heartbeat')ok=HEARTBEAT_PATHS.has(f);else if(opts.mode==='import-main')ok=!protectedPath(f);else ok=f.startsWith(PREFIX)&&f.length>PREFIX.length;need(pathOK(f)&&ok,'UNEXPECTED_CHANGED_PATH '+f);}return paths;}
function assertCleanForMode(repo,opts={}){const dirty=changedPaths(repo);need(dirty.every(f=>opts.mode==='heartbeat'&&pathOK(f)&&DERIVED.test(f)),'CANDIDATE_WORKTREE_DIRTY');}
function assertStaticImportTree(repo,pin,candidate,opts){
 const source=opts.sourceRoot;need(typeof source==='string'&&path.isAbsolute(source)&&fs.realpathSync(source)===source&&source!==repo&&!source.startsWith(repo+path.sep),'EXACT_EXTERNAL_IMPORT_SOURCE_REQUIRED');
 const sourceHead=oid(opts.sourceHead);need(gt(source,['rev-parse','HEAD'])===sourceHead,'IMPORT_SOURCE_HEAD_DRIFT');
 const a=oid(gt(source,['rev-parse',sourceHead+':data/static/v1']));const b=oid(gt(repo,['rev-parse',candidate+':data/static/v1']));need(a===b,'IMPORT_SOURCE_TREE_MISMATCH');
 const v=require('./verify-import-main-safety').verifyImportState(repo,pin.parentHead,sourceHead,source,candidate===pin.parentHead?null:candidate);assertImportProof(v,pin.parentHead,sourceHead);
}
function assertImportProof(v,parent,sourceHead){
 need(v&&v.parent===parent&&v.sourceHead===sourceHead&&Number.isSafeInteger(v.protectedCompared)&&v.protectedCompared>0&&v.stateTransition&&(['byte-identical','explicit-approved-additions-only'].includes(v.stateTransition.mode))&&(v.stateTransition.mode==='byte-identical'?v.stateTransition.approvalSha256===null:/^[0-9a-f]{64}$/.test(v.stateTransition.approvalSha256||'')),'IMPORT_STATE_OR_SOURCE_PROOF_INVALID');
 const d=v.dayTransition;need(d&&/^[0-9a-f]{64}$/.test(d.parentDaysSha256||'')&&/^[0-9a-f]{64}$/.test(d.finalDaysSha256||'')&&((d.mode==='byte-identical-day-inventory'&&d.parentDaysSha256===d.finalDaysSha256&&d.approvalSha256===null)||(d.mode==='explicit-approved-raw-no-loss'&&/^[0-9a-f]{64}$/.test(d.approvalSha256||'')&&Number.isSafeInteger(d.parentRawRecordKinds)&&d.parentRawRecordKinds>=0&&Number.isSafeInteger(d.addedVideos)&&d.addedVideos>=0&&Number.isSafeInteger(d.addedOccurrences)&&d.addedOccurrences>=0)),'IMPORT_RAW_DAY_NO_LOSS_PROOF_INVALID');
}
function assertLegacySource(repo,pin,candidate,opts){
 const source=opts.sourceRoot;need(typeof source==='string'&&path.isAbsolute(source)&&fs.realpathSync(source)===source&&source!==repo&&!source.startsWith(repo+path.sep),'EXACT_EXTERNAL_IMPORT_SOURCE_REQUIRED');
 const sourceHead=oid(opts.sourceHead);need(gt(source,['rev-parse','HEAD'])===sourceHead,'IMPORT_SOURCE_HEAD_DRIFT');
 const parentProtected=git(repo,['ls-tree','-r','--name-only','-z',pin.parentHead],{text:false}).stdout.toString('utf8').split('\0').filter(Boolean).filter(protectedPath);
 const sourceTracked=new Set(git(source,['ls-tree','-r','--name-only','-z',sourceHead],{text:false}).stdout.toString('utf8').split('\0').filter(Boolean));
 for(const f of parentProtected){need(sha(blob(repo,candidate,f))===sha(blob(repo,pin.parentHead,f)),'IMPORT_SAFETY_PATH_CHANGED '+f);if(sourceTracked.has(f)&&fs.existsSync(path.join(source,f)))need(sha(blob(source,sourceHead,f))===sha(blob(repo,pin.parentHead,f)),'IMPORT_SOURCE_SAFETY_INCOMPATIBLE '+f);}
 need(sha(blob(repo,candidate,STATE))===sha(blob(source,sourceHead,STATE)),'IMPORT_SOURCE_STATE_MISMATCH');
 const v=require('./verify-import-main-safety').verifyCommitted(repo,pin.parentHead,candidate,sourceHead,source);assertImportProof(v,pin.parentHead,sourceHead);
}
function stagedSnapshots(repo,paths){return paths.map(f=>{const full=path.join(repo,f);if(!fs.existsSync(full))return {path:f,deleted:true};const st=fs.lstatSync(full);need(st.isFile()&&!st.isSymbolicLink(),'STAGED_NONREGULAR '+f);const b=fs.readFileSync(full);return {path:f,bytes:b.length,sha256:sha(b)};});}
function verifyCommittedSnapshots(repo,candidate,paths,snapshots){need(JSON.stringify([...paths].sort())===JSON.stringify(snapshots.map(x=>x.path).sort()),'COMMITTED_PATH_SET_DRIFT');for(const x of snapshots){const r=git(repo,['cat-file','-e',candidate+':'+x.path],{acceptFail:true});if(x.deleted)need(r.status!==0,'COMMITTED_DELETION_DRIFT '+x.path);else{need(r.status===0,'COMMITTED_FILE_MISSING '+x.path);const b=blob(repo,candidate,x.path);need(b.length===x.bytes&&sha(b)===x.sha256,'COMMITTED_STAGE_BYTES_DRIFT '+x.path);}}}

function commitScope(repo,parent,candidate,opts={}){
 const heads=gt(repo,['rev-list','--parents','-n','1',oid(candidate)]).split(' ');
 need(heads.length===2&&heads[0]===candidate&&heads[1]===parent,'CANDIDATE_NOT_EXACT_DIRECT_CHILD');
 const paths=git(repo,['diff','--name-only','--no-renames','-z',parent,candidate,'--'],{text:false}).stdout.toString('utf8').split('\0');need(paths.pop()==='','DIFF_NOT_NUL');return exactPathList(paths,opts);
}
function parseState(data){let s;try{s=JSON.parse(data.toString('utf8'))}catch{throw new Error('STATE_JSON_INVALID')};need(s&&typeof s==='object'&&!Array.isArray(s),'STATE_SCHEMA_INVALID');return s;}
function capture(repo){
 need(changedPaths(repo).length===0,'PARENT_WORKTREE_DIRTY');const parent=oid(gt(repo,['rev-parse','HEAD']));const tree=oid(gt(repo,['rev-parse',`${parent}^{tree}`]));
 need(remoteHead(repo)===parent,'PARENT_REMOTE_DRIFT');const parentBytes=blob(repo,parent,STATE);parseState(parentBytes);const stateSha=sha(parentBytes);
 need(sha(fs.readFileSync(path.join(repo,STATE)))===stateSha,'PARENT_STATE_WORKTREE_DRIFT');return {parentHead:parent,parentTree:tree,parentStateSha256:stateSha};
}
function assertParent(repo,pin){
 need(pin&&oid(pin.parentHead)===gt(repo,['rev-parse','HEAD']),'PARENT_HEAD_DRIFT');need(oid(pin.parentTree)===gt(repo,['rev-parse',`${pin.parentHead}^{tree}`]),'PARENT_TREE_DRIFT');
 need(digest(pin.parentStateSha256)===sha(blob(repo,pin.parentHead,STATE)),'PARENT_STATE_DIGEST_DRIFT');return pin;
}
function validateCandidate(repo,pin,candidate,finalStateSha,opts={}){
 const paths=commitScope(repo,oid(pin.parentHead),oid(candidate),opts);need(paths.length>0,'CANDIDATE_EMPTY');
 need(oid(pin.parentTree)===gt(repo,['rev-parse',`${pin.parentHead}^{tree}`])&&digest(pin.parentStateSha256)===sha(blob(repo,pin.parentHead,STATE)),'CANDIDATE_PARENT_METADATA_DRIFT');
 need(sha(blob(repo,candidate,STATE))===digest(finalStateSha),'CANDIDATE_FINAL_STATE_DRIFT');assertCleanForMode(repo,opts);if(opts.snapshots)verifyCommittedSnapshots(repo,candidate,paths,opts.snapshots);if(opts.receiptProof){need(typeof opts.readCommitManifest==='function','COMMITTED_MANIFEST_READER_REQUIRED');const v=opts.readCommitManifest({repo,parentHead:candidate,expectedParentTree:oid(gt(repo,['rev-parse',candidate+'^{tree}']))});need(v&&Array.isArray(v.records),'COMMITTED_MANIFEST_REQUIRED');const state=v.records.find(x=>x.path===STATE);need(state&&state.sha256===opts.receiptProof.stagedStateSha256&&JSON.stringify(v.records.filter(x=>x.kind!=='state'))===JSON.stringify(opts.receiptProof.files),'COMMITTED_GENERATION_RECEIPT_DRIFT');}if(opts.mode==='import-main')assertLegacySource(repo,pin,candidate,opts);if(opts.mode==='import')assertStaticImportTree(repo,pin,candidate,opts);return paths;
}
function pushCandidate(repo,pin,candidate,finalStateSha,opts={}){
 const paths=validateCandidate(repo,pin,candidate,finalStateSha,opts);
 // Pre-read is diagnostic; explicit ref lease is the atomic compare-and-swap, including rollback races.
 need(remoteHead(repo)===pin.parentHead,'PARENT_REMOTE_DRIFT_BEFORE_PUSH');
 const r=git(repo,['push','--porcelain',`--force-with-lease=${REF}:${pin.parentHead}`,'origin',`${candidate}:${REF}`],{acceptFail:true});
 need(r.status===0,'PARENT_CAS_PUSH_REJECTED '+String(r.stderr).trim());
 const lines=r.stdout.split('\n').filter(x=>x.startsWith(' \t')||x.startsWith('+\t')||x.startsWith('=\t')||x.startsWith('*\t')||x.startsWith('!\t'));
 // Exact direct child is a normal fast-forward. Do not claim update on up-to-date or forced result.
 need(lines.length===1&&lines[0].startsWith(' \t')&&lines[0].split('\t')[1].endsWith(':'+REF),'PARENT_CAS_NOT_OBSERVED_FAST_FORWARD');
 need(remoteHead(repo)===candidate,'PUSH_RESULT_REMOTE_NOT_EXACT_CANDIDATE_NO_RETRY');
 return {updated:true,candidate,paths,daysChanged:paths.some(f=>f.startsWith(PREFIX+'days/'))};
}
function envPin(env){return {parentHead:oid(env.STATIC_COVERAGE_PARENT_HEAD),parentTree:oid(env.STATIC_COVERAGE_PARENT_TREE),parentStateSha256:digest(env.STATIC_COVERAGE_PARENT_STATE_SHA256)}}
function bindFinalState(repo,pin,opts){
 const raw=fs.readFileSync(path.join(repo,STATE));parseState(raw);const stagedStateSha=sha(raw);
 if(opts.mode==='update'||opts.mode==='repair'){
  need(typeof opts.receipt==='string'&&path.isAbsolute(opts.receipt),'FINAL_RECEIPT_PATH_REQUIRED');
  const rr=fs.lstatSync(opts.receipt);need(rr.isFile()&&!rr.isSymbolicLink(),'FINAL_RECEIPT_NOT_REGULAR');
  const bytes=fs.readFileSync(opts.receipt);need(sha(bytes)===digest(opts.receiptSha),'FINAL_RECEIPT_DIGEST_DRIFT');
  const z=JSON.parse(bytes);need(z.schema==='dsl-static-coverage-transaction/v1'&&z.stage==='collector-final'&&z.parentHead===pin.parentHead&&z.parentTree===pin.parentTree&&z.parentStateSha256===pin.parentStateSha256&&z.stagedStateSha256===stagedStateSha,'FINAL_RECEIPT_NOT_EXACT_COLLECTOR_STAGE');
  // Independent transaction verifier is mandatory; do not silently substitute a raw receipt check.
  need(typeof opts.verifyFinal==='function','FINAL_TRANSACTION_VERIFIER_REQUIRED');
  const v=opts.verifyFinal({repo,dataRoot:path.join(repo,'data/static/v1'),parentHead:pin.parentHead,receiptPath:opts.receipt,expectedParentTree:pin.parentTree,expectedReceiptSha256:opts.receiptSha});need(v&&v.stage==='collector-final'&&v.priorStage==='collector-final'&&v.receiptSha256===opts.receiptSha&&v.parentHead===pin.parentHead&&v.parentTree===pin.parentTree&&v.parentStateSha256===pin.parentStateSha256&&v.stagedStateSha256===stagedStateSha&&v.manifestSha256===z.manifestSha256&&v.configSha256===z.configSha256&&Array.isArray(v.files)&&JSON.stringify(v.files)===JSON.stringify(z.files),'FINAL_TRANSACTION_VERIFICATION_FAILED');return {stagedStateSha,receiptProof:v};
 }else need(['recover','import'].includes(opts.mode),'INVALID_WRITER_MODE');
 return {stagedStateSha,receiptProof:null};
}
function promote(repo,pin,opts){
 assertParent(repo,pin);const paths=exactPathList(changedPaths(repo));const snapshots=stagedSnapshots(repo,paths);const {stagedStateSha,receiptProof}=bindFinalState(repo,pin,opts);
 if(paths.length===0){if(opts.mode==='import')assertStaticImportTree(repo,pin,pin.parentHead,opts);need(remoteHead(repo)===pin.parentHead,'PARENT_REMOTE_DRIFT_NOOP');return {updated:false,daysChanged:false}}
 need(typeof opts.message==='string'&&opts.message.trim().length>0,'COMMIT_MESSAGE_REQUIRED');
 git(repo,['config','user.name','github-actions[bot]']);git(repo,['config','user.email','41898282+github-actions[bot]@users.noreply.github.com']);
 git(repo,['add','-A','--',PREFIX]);git(repo,['commit','-m',opts.message]);const candidate=oid(gt(repo,['rev-parse','HEAD']));
 return pushCandidate(repo,pin,candidate,stagedStateSha,{...opts,snapshots,receiptProof});
}
function main(){
 const repo=gt(process.cwd(),['rev-parse','--show-toplevel']);const mode=process.argv[2];
 if(mode==='capture'){
  const p=capture(repo);const out=process.env.GITHUB_ENV;need(out,'GITHUB_ENV_REQUIRED');
  const receipt=path.join(process.env.RUNNER_TEMP||'',`dsl-static-coverage-receipt-${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}.json`);need(path.isAbsolute(receipt)&&!fs.existsSync(receipt),'CLEAN_EXTERNAL_RECEIPT_REQUIRED');
  fs.appendFileSync(out,`STATIC_COVERAGE_PARENT_HEAD=${p.parentHead}\nSTATIC_COVERAGE_PARENT_TREE=${p.parentTree}\nSTATIC_COVERAGE_PARENT_STATE_SHA256=${p.parentStateSha256}\nSTATIC_COVERAGE_RECEIPT=${receipt}\n`);console.log('STATIC_PARENT_CAPTURED '+JSON.stringify(p));return;
 }
 need(['promote','publish-committed','assert-noop'].includes(mode),'INVALID_COMMAND');const writer=process.argv[3];const message=process.argv[4];const p=envPin(process.env);let q;
 if(mode==='assert-noop'){assertParent(repo,p);need(!writer||['discover','heartbeat','import-main'].includes(writer),'INVALID_NOOP_WRITER_MODE');assertCleanForMode(repo,{mode:writer});need(remoteHead(repo)===p.parentHead,'PARENT_REMOTE_DRIFT_NOOP');q={updated:false,daysChanged:false};}
 else if(mode==='publish-committed'){
  need(process.env.GITHUB_OUTPUT,'GITHUB_OUTPUT_REQUIRED');need(['discover','heartbeat','import-main'].includes(writer),'EXACT_COMMITTED_WRITER_MODE');const candidate=oid(gt(repo,['rev-parse','HEAD']));const opt={mode:writer,slug:process.env.CHANNEL_SLUG,sourceHead:process.env.STATIC_IMPORT_SOURCE_HEAD,sourceRoot:process.env.STATIC_IMPORT_SOURCE_ROOT};const stateSha=writer==='import-main'?sha(blob(repo,candidate,STATE)):p.parentStateSha256;q=pushCandidate(repo,p,candidate,stateSha,opt);
 }else{
  need(process.env.GITHUB_OUTPUT,'GITHUB_OUTPUT_REQUIRED');let verifyFinal,readCommitManifest;
  if(writer==='update'||writer==='repair'){const v=require('./coverage-parent-manifest');verifyFinal=v.verifyFinalCoverageReceipt;readCommitManifest=v.readParent;}
  q=promote(repo,p,{mode:writer,message,sourceHead:process.env.STATIC_IMPORT_SOURCE_HEAD,sourceRoot:process.env.STATIC_IMPORT_SOURCE_ROOT,receipt:process.env.STATIC_COVERAGE_RECEIPT,receiptSha:process.env.STATIC_COVERAGE_PRIOR_RECEIPT_SHA256,verifyFinal,readCommitManifest});
 }
 if(process.env.GITHUB_OUTPUT)fs.appendFileSync(process.env.GITHUB_OUTPUT,`updated=${q.updated}\ndays_changed=${q.daysChanged}\n${q.candidate?'commit='+q.candidate+'\n':''}`);console.log('STATIC_PARENT_CAS_'+(q.updated?'PUSHED':'NO_CHANGES')+' '+JSON.stringify(q));
}
if(require.main===module){try{main()}catch(e){console.error('STATIC_PARENT_CAS_HOLD '+e.message);process.exitCode=75;}}
module.exports={capture,assertParent,validateCandidate,pushCandidate,promote,bindFinalState,remoteHead,sha,changedPaths,exactPathList,verifyCommittedSnapshots,protectedPath};
