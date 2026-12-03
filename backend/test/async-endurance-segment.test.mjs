import test from 'node:test';
import assert from 'node:assert/strict';
import {runSegment} from '../scripts/async-endurance-segment.mjs';
import {makeWave} from '../scripts/async-endurance.mjs';
const runId='a'.repeat(32);
function fixture(){
 let t=1000000,flag='false',refs=[],rows=new Map(),publishAt=0,publications=0,cleanups=0,failEvidence=false;
 const lease='until:0000002080000';
 const adapter={plan:async()=>({baseline:{}}),enable:async()=>{flag=lease},snapshot:()=>({lease}),attach:async cp=>assert.equal(cp.lease,flag),
 inspectRun:async id=>({flag,active:0,found:rows.size,waves:Array.from({length:7},(_,wave)=>{
  const expected=makeWave(id,wave),found=expected.filter(x=>rows.has(x.eventId));return {wave,expected:expected.length,found:found.length,acceptedOnceScrubbed:found.length,duplicateAttempts:0};
 })}),cleanup:async()=>{flag='false';cleanups++;return {disabled:true,dlqUnchanged:true}},
 port:{assertReady:async()=>assert.equal(flag,lease),seed:async r=>{refs=r},publish:async()=>{publishAt=t;publications++;for(const x of refs)rows.set(x.eventId,{event_id:x.eventId,priority:x.priority,state:'accepted',attempts:1,scrubbed:1,updated_at_ms:t+10});t+=10;},observe:async r=>r.map(x=>rows.get(x.eventId)),assertNoNewDlq:async()=>{},drained:async()=>true}};
 return {adapter,options:{runId,now:()=>t,wait:async ms=>{t+=ms}},get publications(){return publications},get cleanups(){return cleanups},get flag(){return flag},rows};
}
test('seven independently returned segments preserve timing, ledger identity and final cleanup',async()=>{
 const f=fixture();let checkpoint=null,result;
 for(let i=0;i<7;i++){result=await runSegment(f.adapter,{...f.options,checkpoint});checkpoint=result.checkpoint;if(i<6)assert.equal(result.qualified,false);}
 assert.equal(result.qualified,true);assert.equal(result.evidence.length,7);assert.equal(result.evidence.reduce((a,x)=>a+x.accepted,0),111);assert.equal(f.publications,7);assert.equal(f.cleanups,1);assert.equal(f.flag,'false');
 assert.ok(result.evidence.every((e,i)=>i===0||e.publishedAt-result.evidence[i-1].publishedAt>=60000));
});
test('ambiguous next-wave ledger is never replayed; invalid or missing proof cannot advance',async()=>{
 const f=fixture(),first=await runSegment(f.adapter,f.options);
 const tampered=structuredClone(first.checkpoint);tampered.evidence[0].lanes[0].maxMs=999999;
 await assert.rejects(runSegment(f.adapter,{...f.options,checkpoint:tampered}),/CHECKPOINT_EVIDENCE_INVALID/);
 assert.equal(f.publications,1);
 const r=makeWave(runId,1)[0];f.rows.set(r.eventId,{});
 await assert.rejects(runSegment(f.adapter,{...f.options,checkpoint:first.checkpoint}),/CHECKPOINT_LEDGER_MISMATCH/);
 assert.equal(f.publications,1);assert.equal(f.flag,'false');
});
test('evidence delivery failure stops and cleans up without another publication',async()=>{
 const f=fixture();
 await assert.rejects(runSegment(f.adapter,{...f.options,onEvidence:()=>{throw Error('EVIDENCE_WRITE_FAILED')}}),/EVIDENCE_WRITE_FAILED/);
 assert.equal(f.publications,1);assert.equal(f.cleanups,1);assert.equal(f.flag,'false');
});
