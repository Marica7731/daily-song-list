"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { reconcileAuditedCoverage } = require("../scripts/static/import-coverage-reconciliation");
const { inspectionEligibility } = require("../scripts/static/no-song-retry");
const NOW = new Date("2026-12-31T00:00:00Z");
const A="AAAAAAAAAAA", B="BBBBBBBBBBB", C="CCCCCCCCCCC", D="DDDDDDDDDDD", E="EEEEEEEEEEE", F="FFFFFFFFFFF";
const set=x=>new Set(x);
const state=(p=[],q=[],r={})=>({processedVideoIds:p,queue:q.map(videoId=>({videoId,sourceGroup:"static_repair"})),noSongAttempts:r});
const imports=(positive,empty)=>[{auditedVideoIds:[...positive,...empty],videos:positive.map(videoId=>({videoId,songs:[{title:"Synthetic fixture"}]}))}];
const raw=(positive=[],unreadable=[])=>({ids:set(positive),positiveIds:set(positive),metadataIncomplete:[],unreadable});
const effective=(visible=[],incomplete=[])=>({visibleIds:set(visible),metadataIncompleteIds:set(incomplete)});
const ids=s=>s.queue.map(x=>x.videoId);
const clone=x=>JSON.parse(JSON.stringify(x));
test("visible imported coverage retires stale queues, unrelated novel stays eligible",()=>{
 const s=state([A],[A,D],{[A]:{attempts:3}});
 const d=reconcileAuditedCoverage(s,imports([A],[]),raw(),effective([A]),NOW);
 assert.deepEqual(ids(s),[D]);assert.equal(s.noSongAttempts[A],undefined);assert(d.retiredVisibleIds.has(A));
 assert.deepEqual(inspectionEligibility(s,NOW.getTime()).readyQueue.map(x=>x.videoId),[D]);
});
test("audited native visible overlap clears stale retry and repair queue",()=>{
 const s=state([C],[C,D],{[C]:{attempts:5,lastAttemptAt:"2026-12-30T00:00:00Z"}});
 reconcileAuditedCoverage(s,imports([],[C]),raw([C]),effective([C]),NOW);
 assert.equal(s.noSongAttempts[C],undefined);assert.deepEqual(ids(s),[D]);
});
test("visible but incomplete metadata keeps metadata queue only",()=>{
 const s=state([C],[C,D],{[C]:{attempts:5}});const d=reconcileAuditedCoverage(s,imports([],[C]),raw([C]),effective([C],[C]),NOW);
 assert.equal(s.noSongAttempts[C],undefined);assert.deepEqual(ids(s),[C,D]);assert(d.keepMetadataRepairIds.has(C));
});
test("raw positive curated zero is exact review hold and leaves durable record unchanged",()=>{
 const s=state([A],[A,D],{[A]:{attempts:2,lastAttemptAt:"2026-12-28T00:00:00Z"}}),old=clone(s);
 const d=reconcileAuditedCoverage(s,imports([A],[]),raw(),effective([]),NOW);
 assert.deepEqual(s,old);assert(d.holdIds.has(A));assert(!d.retiredVisibleIds.has(A));
 assert.deepEqual(inspectionEligibility(s,NOW.getTime()).readyQueue.filter(x=>!d.holdIds.has(x.videoId)).map(x=>x.videoId),[D]);
});
test("raw native positive with negative audit, effective zero, is same review hold not new retry",()=>{
 const s=state([C],[C,D],{[C]:{attempts:4}}),old=clone(s);
 const d=reconcileAuditedCoverage(s,imports([],[C]),raw([C]),effective([]),NOW);
 assert.deepEqual(s,old);assert(d.holdIds.has(C));
});
test("evaluated audit-only empty keeps historical retry clock/count and reopens false processed",()=>{
 const record={attempts:3,firstSeenAt:"2026-12-20",lastAttemptAt:"2026-12-30T00:00:00Z",lastResult:"no_usable_song_source"};
 const s=state([B],[B,D],{[B]:record});
 reconcileAuditedCoverage(s,imports([],[B]),raw(),effective(),NOW);
 assert(!s.processedVideoIds.includes(B));assert.deepEqual(s.noSongAttempts[B],record);assert.deepEqual(ids(s),[B,D]);
});
test("new true empty audit becomes exact attempt zero due retry without consuming an attempt",()=>{
 const s=state([E],[D],{});reconcileAuditedCoverage(s,imports([],[E]),raw(),effective(),NOW);
 assert.equal(s.noSongAttempts[E].attempts,0);assert(!s.processedVideoIds.includes(E));assert.deepEqual(ids(s),[D]);
 assert.equal(inspectionEligibility(s,NOW.getTime()).unqueuedDue,1);
});
test("unreadable corpus holds audited ids only and does not mutate durable history",()=>{
 const s=state([A,B],[A,B,D],{[B]:{attempts:3}}),old=clone(s);
 const d=reconcileAuditedCoverage(s,imports([A],[B]),raw([],["synthetic-unreadable"]),effective([A]),NOW);
 assert.deepEqual(s,old);assert(d.holdIds.has(A)&&d.holdIds.has(B)&&!d.holdIds.has(D));
});
test("missing full projection cannot authorize retirement; unrelated novel remains",()=>{
 const s=state([A],[A,D],{}),old=clone(s);
 const d=reconcileAuditedCoverage(s,imports([A],[]),raw(),null,NOW);
 assert.deepEqual(s,old);assert(d.holdIds.has(A)&&!d.holdIds.has(D));
});
test("no broad sweep outside audited scope",()=>{
 const s=state([F],[F,D],{[F]:{attempts:3}}),old=clone(s);
 reconcileAuditedCoverage(s,imports([],[]),raw([F]),effective([F]),NOW);assert.deepEqual(s,old);
});
test("same audit projection repeated is idempotent and does not reset attempt clock",()=>{
 const s=state([A,B],[A,B,D],{[B]:{attempts:3}});
 reconcileAuditedCoverage(s,imports([A],[B]),raw(),effective([A]),NOW);const old=clone(s);
 const d=reconcileAuditedCoverage(s,imports([A],[B]),raw(),effective([A]),new Date("2027-01-01T00:00:00Z"));
 assert.equal(d.changed,false);assert.deepEqual(s,old);
});
test("dormant review holds not counted as active repair capacity",()=>{
 const s=state([A],[A,D],{[A]:{attempts:1}});
 const d=reconcileAuditedCoverage(s,imports([A],[]),raw(),effective(),NOW);
 const active=s.queue.filter(x=>x.sourceGroup==="static_repair"&&!d.holdIds.has(x.videoId)).length;
 assert.equal(active,1);assert.equal(Math.min(60,240-active),60);
});
