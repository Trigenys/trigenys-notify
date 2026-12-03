import {setTimeout as sleep} from 'node:timers/promises';
import {makeWave,summarizeWave,REMOTE_INTERVAL_MS,RUN_BUDGET_MS,WAVE_TOTAL,LANES} from './async-endurance.mjs';

import {THRESHOLDS} from './async-broker-health.mjs';

const requireSegment=(ok,code)=>{if(!ok)throw Error(code);};
// Each invocation handles exactly one wave. Persist the returned checkpoint
// before starting another. A lost or failed response is NOT resumable.
// The caller owns the exclusive staging window and account budget review.
export async function runSegment(adapter,{runId,checkpoint=null,now=Date.now,wait=sleep,onEvidence=()=>{}}={}){
 const wave=checkpoint===null?0:checkpoint.evidence?.length;
 requireSegment(Number.isInteger(wave)&&wave>=0&&wave<=WAVE_TOTAL,'CHECKPOINT_INVALID');
 const refs=makeWave(runId,wave);
 let started,deadline,plan=null,attached=false,cleanup=null;
 try{
   if(wave===0){
     requireSegment(checkpoint===null,'CHECKPOINT_INVALID');
     plan=await adapter.plan();
     const old=await adapter.inspectRun(runId);
     requireSegment(old.found===0&&old.flag==='false','RUN_ID_COLLISION');
     started=now();deadline=started+RUN_BUDGET_MS;
     attached=true;await adapter.enable();
   }else{
     requireSegment(checkpoint.runId===runId&&Number.isSafeInteger(checkpoint.started)&&checkpoint.deadline===checkpoint.started+RUN_BUDGET_MS&&now()<checkpoint.deadline,'CHECKPOINT_INVALID');
     started=checkpoint.started;deadline=checkpoint.deadline;
     requireSegment(checkpoint.evidence.every((e,i)=>e.wave===i&&e.objectivesMet===true&&e.accepted===makeWave(runId,i).length&&e.references===2*e.accepted&&Number.isSafeInteger(e.publishedAt)&&e.publishedAt>=started&&e.completedAt>=e.publishedAt&&e.completedAt<=now()&&Array.isArray(e.lanes)&&e.lanes.length===LANES.length&&LANES.every(p=>{const l=e.lanes.filter(x=>x.priority===p);return l.length===1&&l[0].count===makeWave(runId,i).filter(x=>x.priority===p).length&&[l[0].p50Ms,l[0].p95Ms,l[0].maxMs].every(n=>Number.isSafeInteger(n)&&n>=0)&&l[0].p50Ms<=l[0].p95Ms&&l[0].p95Ms<=l[0].maxMs&&l[0].maxMs<=THRESHOLDS[p];})&&(i===0||e.publishedAt-checkpoint.evidence[i-1].publishedAt>=REMOTE_INTERVAL_MS)),'CHECKPOINT_EVIDENCE_INVALID');
     attached=true;await adapter.attach(checkpoint.adapter);
     const prior=await adapter.inspectRun(runId);
     requireSegment(prior.flag===checkpoint.adapter.lease&&prior.active===0&&prior.waves.length===WAVE_TOTAL+1&&prior.waves.every(x=>x.wave<wave?x.found===x.expected&&x.acceptedOnceScrubbed===x.expected&&x.duplicateAttempts===0:x.found===0),'CHECKPOINT_LEDGER_MISMATCH');
     const remaining=Math.max(0,REMOTE_INTERVAL_MS-(now()-checkpoint.evidence.at(-1).publishedAt));
     requireSegment(now()+remaining<deadline,'RUN_DEADLINE');
     if(remaining)await wait(remaining);
   }
   requireSegment(now()<deadline,'RUN_DEADLINE');await adapter.port.assertReady();
   await adapter.port.seed(refs,deadline);
   const publishedAt=now();await adapter.port.publish(refs);
   const waveDeadline=Math.min(deadline,publishedAt+600000);let lanes=null;
   do{
     requireSegment(now()<waveDeadline,'WAVE_DEADLINE');
     const rows=await adapter.port.observe(refs);
     lanes=summarizeWave(refs,rows,publishedAt,now());
     await adapter.port.assertNoNewDlq();
     const drained=lanes&&await adapter.port.drained();
     requireSegment(now()<waveDeadline,'WAVE_DEADLINE');
     if(drained)break;
     await wait(2000);
   }while(true);
   await adapter.port.assertReady();requireSegment(now()<deadline,'RUN_DEADLINE');
   const evidence={wave,publishedAt,completedAt:now(),lanes,objectivesMet:true,accepted:refs.length,references:refs.length*2};
   const all=[...(checkpoint?.evidence??[]),evidence];
   // Evidence delivery must succeed before a later wave can be authorized.
   await onEvidence(evidence);
   const next={runId,started,deadline,adapter:adapter.snapshot(),evidence:all};
   if(wave===WAVE_TOTAL){
     cleanup=await adapter.cleanup();
     requireSegment(cleanup.disabled===true&&cleanup.dlqUnchanged===true,'CLEANUP_NOT_QUALIFIED');
     return {qualified:true,checkpoint:null,evidence:all,cleanup,plan};
   }
   return {qualified:false,checkpoint:next,evidence:[evidence],cleanup:null,plan};
 }catch(e){
   if(attached&&!cleanup){try{await adapter.cleanup();}catch{}}
   throw e;
 }
}
