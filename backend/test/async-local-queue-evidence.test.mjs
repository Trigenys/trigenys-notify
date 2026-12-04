import test from 'node:test';
import assert from 'node:assert/strict';
import {requireLocalQueueEvidence} from '../scripts/async-local-queue-evidence.mjs';
const evidence={schema:1,scope:'LOCAL_SYNTHETIC',abandonedUncertain:1,pendingAccepted:1,attemptsUnchanged:true,payloadsScrubbed:true,tokensCleared:true,duplicatesUnchanged:true,activeAfter:0};
const record=(calls=1)=>`{ calls: ${calls}, samples: ${calls}, invalidSamples: 0, totalMs: 0, maxMs: 0 }`;
const timing=(missing=false)=>'phaseTiming: {\n'+['claim','rearm','reconcile','execute','finish'].map(p=>p+': '+record(missing&&p==='reconcile'?0:1)).join(',\n')+'\n}';
const marker=(e=evidence)=>'notify.local_reconciliation_evidence '+JSON.stringify(e);
test('local evidence requires both successful ledger assertions and actual phase observations',()=>{
 const r=requireLocalQueueEvidence(timing()+'\n'+marker());
 assert.equal(r.status,'PASS');assert.equal(r.timing.samples,5);assert.equal(r.hostedQualification,'NOT_ESTABLISHED');
});
test('absent or duplicate ledger evidence fails closed',()=>{
 assert.throws(()=>requireLocalQueueEvidence(timing()),/MISSING_OR_DUPLICATED/);
 assert.throws(()=>requireLocalQueueEvidence(timing()+'\n'+marker()+'\n'+marker()),/MISSING_OR_DUPLICATED/);
});
test('invalid ledger evidence cannot pass despite complete phase samples',()=>{
 for(const bad of [{...evidence,duplicatesUnchanged:false},{...evidence,activeAfter:1},{...evidence,unexpected:true},{...evidence,schema:2}]){
  assert.throws(()=>requireLocalQueueEvidence(timing()+'\n'+marker(bad)),/EVIDENCE_INVALID/);
 }
 assert.throws(()=>requireLocalQueueEvidence(timing()+'\nnotify.local_reconciliation_evidence {bad'),/EVIDENCE_INVALID/);
});
test('missing, malformed or invalid timing evidence cannot pass despite valid ledger',()=>{
 for(const bad of ['',timing(true),timing().slice(0,-1),timing().replace('invalidSamples: 0','invalidSamples: 1')]){
  assert.throws(()=>requireLocalQueueEvidence(marker()+'\n'+bad),/LOCAL_PHASE_EVIDENCE_INCOMPLETE/);
 }
});
