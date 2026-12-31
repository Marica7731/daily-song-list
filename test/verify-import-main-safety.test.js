'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const {verify,verifyCommitted,verifyImportState}=require('../scripts/static/verify-import-main-safety');
const crypto=require('node:crypto');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const stateFile='data/static/v1/state.json', approval='config/static-import-state-additions.json';
const instant='2026-12-31T00:00:00Z';
const queue=id=>({videoId:id,title:'Fixture',channelName:'Fixture',channelId:'',channelHandle:'',keyword:'',keywords:[],sourceGroup:'fixture',sourceGroups:[],sourceUrl:'',sourceUrls:[],publishedText:'',publishedTimestamp:null,durationText:'',thumbnailUrl:'',snapshotId:'fixture-pinned',snapshotCapturedAt:instant});
const retry=()=>({attempts:1,firstSeenAt:instant,lastAttemptAt:instant,lastResult:'no_usable_song_source'});
const fresh=()=>({schemaVersion:1,noSongAttemptsSchema:2,continuityStart:instant,updatedAt:instant,historyGaps:[],sourceSnapshots:[],processedVideoIds:['AAAAAAAAAAA'],queue:[queue('BBBBBBBBBBB')],noSongAttempts:{CCCCCCCCCCC:retry()}});
const raw=z=>JSON.stringify(z)+'\n';
const git=(d,...args)=>cp.execFileSync('git',args,{cwd:d,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
function setup(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsl-a2-import-proof-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const dest=path.join(dir,'destination'),src=path.join(dir,'source');fs.mkdirSync(dest);fs.mkdirSync(src);
 for(const p of [dest,src]){git(p,'init','-b','main');git(p,'config','user.name','Fixture');git(p,'config','user.email','fixture@example.invalid')}
 function put(p,f,body){fs.mkdirSync(path.dirname(path.join(p,f)),{recursive:true});fs.writeFileSync(path.join(p,f),body)}
 function commit(p,msg='fixture'){git(p,'add','-A');git(p,'commit','-m',msg);return git(p,'rev-parse','HEAD')}
 const shared={'scripts/static/publish-exact-parent.js':'safe helper\n','.github/workflows/static-update.yml':'safe writer\n','.github/dirty-heartbeat.trigger':'{}\n','data/static/v1/state.json':raw(fresh()),'data/static/v1/imports/fixture.json':'{"schemaVersion":1}\n','scripts/static/recovery-sources.json':'{}\n','config/curation-overrides.json':'{}\n'};
 for(const [f,b] of Object.entries(shared)){put(dest,f,b);put(src,f,b)}
 put(dest,'data/static/v1/recovery/manual-pending.json','{}\n'); // source missing, rsync --no-delete preserves
 put(src,'.github/workflows/archive-only.yml','old archive workflow\n');
 put(dest,'index.html','old\n');put(src,'index.html','new\n');
 const parent=commit(dest),sourceHead=commit(src);
 fs.unlinkSync(path.join(src,'.github/workflows/archive-only.yml')); // existing source-only filter
 return {dest,src,parent,sourceHead,put,commit,run:()=>verify(dest,parent,sourceHead,src)}
}
test('equal parent safety and reviewed bytes, absent parent recovery preserved',t=>{const x=setup(t);const q=x.run();assert.equal(q.protectedCompared,7);assert.equal(q.parentProtectedAbsentSourcePreservedByNoDelete,1)});
for(const file of ['scripts/static/publish-exact-parent.js','.github/workflows/static-update.yml','data/static/v1/imports/fixture.json','scripts/static/recovery-sources.json','config/curation-overrides.json']){
 test('stale archive overlap rejected: '+file,t=>{const x=setup(t);x.put(x.src,file,'STALE\n');const changed=x.commit(x.src);assert.throws(()=>verify(x.dest,x.parent,changed,x.src),/SOURCE_PROTECTED_PARENT_INCOMPATIBLE/)});
}
test('new copied safety code rejected',t=>{const x=setup(t);x.put(x.src,'scripts/static/unknown.js','fixture');const changed=x.commit(x.src);assert.throws(()=>verify(x.dest,x.parent,changed,x.src),/SOURCE_ADDS_PROTECTED_PATH/)});
test('source mutable unexpected file rejects before compare',t=>{const x=setup(t);x.put(x.src,'scripts/static/publish-exact-parent.js','dirty');assert.throws(x.run,/SOURCE_UNEXPECTED_WORKTREE_CHANGE/)});
test('archive HEAD drift rejected',t=>{const x=setup(t);x.put(x.src,'index.html','drift');x.commit(x.src);assert.throws(x.run,/SOURCE_HEAD_DRIFT/)});
test('destination parent drift rejected',t=>{const x=setup(t);x.put(x.dest,'index.html','drift');x.commit(x.dest);assert.throws(x.run,/PARENT_HEAD_DRIFT/)});
test('source non-allowed deletion rejects',t=>{const x=setup(t);fs.unlinkSync(path.join(x.src,'index.html'));assert.throws(x.run,/SOURCE_UNEXPECTED_WORKTREE_CHANGE/)});
test('source protected symlink rejected',t=>{const x=setup(t);const f=path.join(x.src,'scripts/static/publish-exact-parent.js');fs.unlinkSync(f);fs.symlinkSync('../../index.html',f);const changed=x.commit(x.src);assert.throws(()=>verify(x.dest,x.parent,changed,x.src),/SOURCE_SYMLINK_PROTECTED_PATH/)});
test('source overlap alias rejected',t=>{const x=setup(t);assert.throws(()=>verify(x.dest,x.parent,x.parent,x.dest),/SOURCE_ROOT_ALIAS_OR_OVERLAP/)});
test('ignored source file rejected, rsync would copy it',t=>{const x=setup(t);x.put(x.src,'.gitignore','*.tmp\n');const changed=x.commit(x.src);x.put(x.src,'scripts/static/ignored.tmp','tampered');assert.throws(()=>verify(x.dest,x.parent,changed,x.src),/SOURCE_UNTRACKED_IGNORED_CONTENT/)});

function authorize(t,change,{approve=true,manifestMutate=null}={}){
 const x=setup(t);const a=fresh(),b=structuredClone(a);change(b);
 x.put(x.src,stateFile,raw(b));const sourceHead=x.commit(x.src);
 const adds={queue:b.queue.filter(q=>!a.queue.some(p=>p.videoId===q.videoId)).map(q=>q.videoId).sort(),processedVideoIds:b.processedVideoIds.filter(k=>!a.processedVideoIds.includes(k)).sort(),noSongAttempts:Object.keys(b.noSongAttempts).filter(k=>!(k in a.noSongAttempts)).sort()};
 let parent=x.parent;
 if(approve){const m={schema:'dsl-reviewed-import-state-additions/v1',approvalScope:'source-only-additive-no-retirement',sourceHead,sourceTree:git(x.src,'rev-parse',sourceHead+'^{tree}'),parentStateSha256:sha(raw(a)),sourceStateSha256:sha(raw(b)),approvedAdditions:adds};if(manifestMutate)manifestMutate(m);x.put(x.dest,approval,raw(m));parent=x.commit(x.dest)}
 return {...x,a,b,parent,sourceHead,run:()=>verify(x.dest,parent,sourceHead,x.src)};
}
test('manifest-bound approved fully additive state and final committed check',t=>{
 const x=authorize(t,s=>{s.queue.push(queue('DDDDDDDDDDD'));s.processedVideoIds.push('EEEEEEEEEEE');s.noSongAttempts.FFFFFFFFFFF=retry()});
 const q=x.run();assert.equal(q.stateTransition.mode,'explicit-approved-additions-only');assert.deepEqual(q.stateTransition.addedCounts,{queue:1,processedVideoIds:1,noSongAttempts:1});
 x.put(x.dest,stateFile,raw(x.b));const child=x.commit(x.dest);assert.equal(verifyCommitted(x.dest,x.parent,child,x.sourceHead,x.src).stateTransition.mode,'explicit-approved-additions-only');
});
test('differing source without committed approval rejected',t=>{const x=authorize(t,s=>s.queue.push(queue('DDDDDDDDDDD')),{approve:false});assert.throws(x.run,/GIT_show_FAILED/)});
test('parent retry removal rejected even explicit receipt',t=>{const x=authorize(t,s=>delete s.noSongAttempts.CCCCCCCCCCC);assert.throws(x.run,/RETRY_REMOVAL_OR_FIELD_DRIFT/)});
test('parent retry delay/attempt change rejected even explicit receipt',t=>{const x=authorize(t,s=>{s.noSongAttempts.CCCCCCCCCCC.lastAttemptAt='2026-12-31T01:00:00Z';s.noSongAttempts.CCCCCCCCCCC.attempts=2});assert.throws(x.run,/RETRY_REMOVAL_OR_FIELD_DRIFT/)});
test('parent queue replacement rejected',t=>{const x=authorize(t,s=>{s.queue[0].title='Different'});assert.throws(x.run,/QUEUE_REMOVAL_REORDER_OR_REPLACEMENT/)});
test('parent processed removal rejected',t=>{const x=authorize(t,s=>{s.processedVideoIds=[]});assert.throws(x.run,/PROCESSED_REMOVAL_OR_REORDER/)});
test('other top-level coverage change rejected',t=>{const x=authorize(t,s=>{s.historyGaps.push({status:'COMPLETE'})});assert.throws(x.run,/NON_ADDITIVE_TOP_LEVEL_DRIFT/)});
test('new processed ID cannot retire prior retry',t=>{const x=authorize(t,s=>s.processedVideoIds.push('CCCCCCCCCCC'));assert.throws(x.run,/NEW_PROCESSED_RETIRES_QUEUE_OR_RETRY/)});
test('malformed retry record rejected',t=>{const x=authorize(t,s=>{s.noSongAttempts.DDDDDDDDDDD={attempts:1}});assert.throws(x.run,/RETRY_RECORD_INVALID/)});
test('receipt wrong source hash rejected',t=>{const x=authorize(t,s=>s.queue.push(queue('DDDDDDDDDDD')),{manifestMutate:m=>m.sourceStateSha256='0'.repeat(64)});assert.throws(x.run,/APPROVED_ADDITIONS_MANIFEST_MISMATCH/)});
test('duplicate JSON key in differing state rejected',t=>{const x=setup(t);x.put(x.src,stateFile,raw(fresh()).replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1'));const changed=x.commit(x.src);assert.throws(()=>verify(x.dest,x.parent,changed,x.src),/DUPLICATE_KEY/)});
test('whole replacement refuses parent protected file absent in archive',t=>{const x=setup(t);assert.throws(()=>verifyImportState(x.dest,x.parent,x.sourceHead,x.src),/WHOLE_IMPORT_PROTECTED_SOURCE_PATH_MISSING_OR_NEW/)});
test('whole replacement allows identical protected corpus and state; final committed exact',t=>{const x=setup(t);x.put(x.src,'data/static/v1/recovery/manual-pending.json','{}\n');const changed=x.commit(x.src);assert.equal(verifyImportState(x.dest,x.parent,changed,x.src).stateTransition.mode,'byte-identical');x.put(x.dest,'index.html','new\n');const child=x.commit(x.dest);assert.equal(verifyImportState(x.dest,x.parent,changed,x.src,child).stateTransition.mode,'byte-identical')});
test('final candidate cannot alter reviewed raw lineage after preflight',t=>{const x=setup(t);x.run();x.put(x.dest,'data/static/v1/imports/fixture.json','bad\n');const child=x.commit(x.dest);assert.throws(()=>verifyCommitted(x.dest,x.parent,child,x.sourceHead,x.src),/COMMITTED_PROTECTED_PATH_DRIFT/)});

const dayApproval='config/static-import-day-additions.json', dayPath='data/static/v1/days/2026-12-20.json', nextDayPath='data/static/v1/days/2026-12-21.json';
const oldVideo={videoId:'GGGGGGGGGGG',title:'Fixture',songs:[{occurrenceId:'fixture-occ1',seconds:10,title:'Fixture',artist:'Fixture',raw:'Fixture metadata',sourceId:'fixture-comment',sourceHash:'1'.repeat(64)}]};
const nextVideo={videoId:'HHHHHHHHHHH',title:'Fixture 2',songs:[{occurrenceId:'fixture-occ2',seconds:20,title:'Fixture 2',artist:'Fixture',raw:'Fixture metadata 2',sourceId:'fixture-comment2',sourceHash:'2'.repeat(64)}]};
const shard=(day,videos)=>raw({schemaVersion:1,day,videos});
const can=v=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(can).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+can(v[k])).join(',')+'}';
const dayInv=(repo,commit)=>git(repo,'ls-tree','-r',commit,'data/static/v1/days').split('\n').filter(Boolean).map(line=>{const m=/^(\d+) blob ([0-9a-f]{40})\t(.+)$/.exec(line);assert.ok(m);return {path:m[3],mode:m[1],gitBlob:m[2]}}).sort((a,b)=>a.path.localeCompare(b.path));
function withDays(t,change,{approve=true,whole=false,added=[{day:'2026-12-21',videoId:nextVideo.videoId,recordSha256:sha(can(nextVideo))}]}={}){
 const x=setup(t);x.put(x.dest,dayPath,shard('2026-12-20',[oldVideo]));x.put(x.src,dayPath,shard('2026-12-20',[oldVideo]));
 // Source must contain all protected review data for the whole-replacement case.
 if(whole)x.put(x.src,'data/static/v1/recovery/manual-pending.json','{}\n');
 const pre=x.commit(x.dest),sourceBase=x.commit(x.src);
 change(x);
 const sourceHead=x.commit(x.src),old=dayInv(x.dest,pre),incoming=dayInv(x.src,sourceHead);
 const final=whole?incoming:[...new Map([...old,...incoming].map(o=>[o.path,o])).values()].sort((a,b)=>a.path.localeCompare(b.path));
 let parent=pre;
 if(approve){const m={schema:'dsl-reviewed-import-day-additions/v1',approvalScope:'raw-day-no-loss-additive-or-repartition',sourceHead,sourceTree:git(x.src,'rev-parse',sourceHead+'^{tree}'),parentDaysSha256:sha(can(old)),finalDaysSha256:sha(can(final)),approvedAddedVideos:added};x.put(x.dest,dayApproval,raw(m));parent=x.commit(x.dest)}
 const run=()=>whole?verifyImportState(x.dest,parent,sourceHead,x.src):verify(x.dest,parent,sourceHead,x.src);
 return {...x,parent,sourceHead,run};
}
test('identical raw day inventory with unchanged state passes without new receipt',t=>{
 const x=setup(t);x.put(x.dest,dayPath,shard('2026-12-20',[oldVideo]));x.put(x.src,dayPath,shard('2026-12-20',[oldVideo]));const p=x.commit(x.dest),s=x.commit(x.src);
 assert.equal(verify(x.dest,p,s,x.src).dayTransition.mode,'byte-identical-day-inventory');
});
test('raw day removed from whole source with unchanged state blocked even if manifest approved',t=>{
 const x=withDays(t,x=>fs.unlinkSync(path.join(x.src,dayPath)),{whole:true,added:[]});assert.throws(x.run,/PARENT_RAW_VIDEO_OR_OCCURRENCE_LOSS/);
});
test('same-state old raw replaced with different row blocked despite approved manifest',t=>{
 const x=withDays(t,x=>x.put(x.src,dayPath,shard('2026-12-20',[{...oldVideo,title:'Changed'}])),{added:[]});assert.throws(x.run,/RAW_VIDEO_DUPLICATE_OR_REPLACED/);
});
test('same-state raw day loses one prior video blocked despite approved manifest',t=>{
 const x=setup(t);x.put(x.dest,dayPath,shard('2026-12-20',[oldVideo,nextVideo]));x.put(x.src,dayPath,shard('2026-12-20',[oldVideo]));const pre=x.commit(x.dest),sourceHead=x.commit(x.src);
 const m={schema:'dsl-reviewed-import-day-additions/v1',approvalScope:'raw-day-no-loss-additive-or-repartition',sourceHead,sourceTree:git(x.src,'rev-parse',sourceHead+'^{tree}'),parentDaysSha256:sha(can(dayInv(x.dest,pre))),finalDaysSha256:sha(can(dayInv(x.src,sourceHead))),approvedAddedVideos:[]};
 x.put(x.dest,dayApproval,raw(m));const parent=x.commit(x.dest);assert.throws(()=>verify(x.dest,parent,sourceHead,x.src),/PARENT_RAW_VIDEO_OR_OCCURRENCE_LOSS/);
});
test('new raw day absent explicit reviewed manifest blocked',t=>{
 const x=withDays(t,x=>x.put(x.src,nextDayPath,shard('2026-12-21',[nextVideo])),{approve:false});assert.throws(x.run,/GIT_show_FAILED/);
});
test('manifest-bound exact additive new shard positive and committed final',t=>{
 const x=withDays(t,x=>x.put(x.src,nextDayPath,shard('2026-12-21',[nextVideo])));
 const q=x.run();assert.equal(q.dayTransition.mode,'explicit-approved-raw-no-loss');assert.equal(q.dayTransition.addedVideos,1);assert.equal(q.dayTransition.addedOccurrences,1);
 x.put(x.dest,nextDayPath,shard('2026-12-21',[nextVideo]));const child=x.commit(x.dest);
 assert.equal(verifyCommitted(x.dest,x.parent,child,x.sourceHead,x.src).dayTransition.addedVideos,1);
});
test('approved raw duplicate video blocked regardless of changed day path',t=>{
 const x=withDays(t,x=>x.put(x.src,nextDayPath,shard('2026-12-21',[oldVideo])),{added:[]});assert.throws(x.run,/RAW_VIDEO_DUPLICATE_OR_REPLACED/);
});
test('approved new video reuses old occurrence ID, blocked',t=>{
 const n={...nextVideo,songs:[{...nextVideo.songs[0],occurrenceId:oldVideo.songs[0].occurrenceId}]};
 const x=withDays(t,x=>x.put(x.src,nextDayPath,shard('2026-12-21',[n])),{added:[{day:'2026-12-21',videoId:n.videoId,recordSha256:sha(can(n))}]});assert.throws(x.run,/RAW_OCCURRENCE_DUPLICATE/);
});
test('physical source shard missing although pinned tree contains it blocked',t=>{
 const x=withDays(t,x=>x.put(x.src,nextDayPath,shard('2026-12-21',[nextVideo])));fs.unlinkSync(path.join(x.src,nextDayPath));assert.throws(x.run,/SOURCE_UNEXPECTED_WORKTREE_CHANGE|IMPORT_SOURCE_DAY_SHARD_MISSING/);
});
test('whole source approved exact within-day repartition preserves full old raw record',t=>{
 const x=withDays(t,x=>{fs.unlinkSync(path.join(x.src,dayPath));x.put(x.src,'data/static/v1/days/2026-12-20/part-0001.json',shard('2026-12-20',[oldVideo]));},{whole:true,added:[]});
 assert.equal(x.run().dayTransition.addedVideos,0);
});
test('pinned projection dependency overwrite rejected',t=>{
 const x=setup(t);x.put(x.dest,'scripts/curation.js','safe');const p=x.commit(x.dest);x.put(x.src,'scripts/curation.js','stale');const s=x.commit(x.src);assert.throws(()=>verify(x.dest,p,s,x.src),/SOURCE_PROTECTED_PARENT_INCOMPATIBLE/);
});

for(const f of ['test/static-recovery-preservation.test.js','test/static-github-pipeline.test.mjs']){
 test('archive cannot overwrite protected regression test '+f,t=>{
  const x=setup(t);x.put(x.dest,f,'safe test');const parent=x.commit(x.dest);x.put(x.src,f,'stale test');const sourceHead=x.commit(x.src);
  assert.throws(()=>verify(x.dest,parent,sourceHead,x.src),/SOURCE_PROTECTED_PARENT_INCOMPATIBLE/);
 });
 test('committed candidate cannot overwrite protected regression test '+f,t=>{
  const x=setup(t);x.put(x.dest,f,'safe test');const parent=x.commit(x.dest);x.put(x.src,f,'safe test');const sourceHead=x.commit(x.src);verify(x.dest,parent,sourceHead,x.src);
  x.put(x.dest,f,'stale test');const child=x.commit(x.dest);
  assert.throws(()=>verifyCommitted(x.dest,parent,child,sourceHead,x.src),/IMPORT_COMMITTED_PROTECTED_PATH_DRIFT/);
 });
}
