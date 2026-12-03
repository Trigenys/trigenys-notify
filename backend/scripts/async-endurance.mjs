import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {THRESHOLDS} from './async-broker-health.mjs';

// A reusable, bounded test driver. Transport and cleanup remain owned by
// the environment adapter. All jobs are synthetic and never contain recipients.
export const LANES=Object.freeze(['critical','transactional','bulk']);
export const WAVE_COUNTS=Object.freeze({critical:3,transactional:3,bulk:12});
const WARMUP=Object.freeze({critical:1,transactional:1,bulk:1});
export const WAVE_TOTAL=6;
export const REMOTE_INTERVAL_MS=60000;
export const RUN_BUDGET_MS=900000;
const terminal=new Set(['accepted','uncertain','dead','expired']);
const fail=code=>{throw Error(code)};
const validTime=n=>Number.isSafeInteger(n)&&n>=0;
export function makeWave(runId,wave){
 if(!/^[a-f0-9]{32}$/.test(runId)||!Number.isInteger(wave)||wave<0||wave>WAVE_TOTAL)fail('INVALID_WAVE');
 const counts=wave===0?WARMUP:WAVE_COUNTS;
 return LANES.flatMap(priority=>Array.from({length:counts[priority]},(_,i)=>({
   project:'fixture',channel:'telegram',priority,
   eventId:createHash('sha256').update(runId+':'+wave+':'+priority+':'+i).digest('hex')
 })));
}
function percentile(values,q){return values[Math.ceil(values.length*q)-1];}
export function summarizeWave(refs,rows,publishedAt,observedAt){
 if(!validTime(publishedAt)||!validTime(observedAt)||observedAt<publishedAt||!Array.isArray(rows)||
    rows.length!==refs.length||new Set(rows.map(r=>r.event_id)).size!==rows.length)fail('INVALID_WAVE_LEDGER');
 for(const r of rows){
   const ref=refs.find(x=>x.eventId===r.event_id);
   if(!ref||r.priority!==ref.priority||!['pending','sending',...terminal].includes(r.state)||
      !Number.isInteger(r.attempts)||r.attempts<0||r.attempts>1||!validTime(r.updated_at_ms))fail('WAVE_LEDGER_MISMATCH');
   if(terminal.has(r.state)&&(r.state!=='accepted'||r.attempts!==1||r.scrubbed!==1||
      r.updated_at_ms<publishedAt||r.updated_at_ms>observedAt))fail('WAVE_TERMINAL_FAILURE');
 }
 if(rows.some(r=>r.state!=='accepted'))return null;
 return LANES.map(priority=>{
   const ms=rows.filter(r=>r.priority===priority).map(r=>r.updated_at_ms-publishedAt).sort((a,b)=>a-b);
   const p95=percentile(ms,.95);
   if(p95>THRESHOLDS[priority])fail('WAVE_LATENCY_OBJECTIVE_FAILED');
   return {priority,count:ms.length,p50Ms:percentile(ms,.5),p95Ms:p95,maxMs:ms.at(-1)};
 });
}
/** The local accelerated mode is explicitly distinct from remote endurance.
 * No unbounded poll, no new wave until prior jobs and references settle.
 * No retry of failed or ambiguous publication. */
export async function runEndurance(port,{mode='remote',runId=randomUUID().replaceAll('-',''),now=Date.now,wait=sleep}={}){
 if(mode!=='remote'&&mode!=='local')fail('INVALID_MODE');
 const interval=mode==='remote'?REMOTE_INTERVAL_MS:1000;
 const start=now(),deadline=start+RUN_BUDGET_MS;
 const report={mode,runId,warmup:null,waves:[],jobs:0,references:0};
 const baseline=await port.preflight();
 for(let wave=0;wave<=WAVE_TOTAL;wave++){
   if(now()>=deadline)fail('RUN_DEADLINE');
   const refs=makeWave(runId,wave);
   await port.assertReady(baseline);
   await port.seed(refs,deadline);
   const publishedAt=now();
   await port.publish(refs);
   const waveDeadline=Math.min(deadline,publishedAt+600000);
   let lanes=null;
   do{
     if(now()>=waveDeadline)fail('WAVE_DEADLINE');
     const rows=await port.observe(refs);
     lanes=summarizeWave(refs,rows,publishedAt,now());
     await port.assertNoNewDlq(baseline);
     if(lanes&&await port.drained())break;
     // Do not start a new wave or accept an apparent success at the deadline.
     if(now()>=waveDeadline)fail('WAVE_DEADLINE');
     await wait(mode==='remote'?2000:100);
   }while(true);
   const item={wave,lanes};
   if(wave===0)report.warmup=item;else report.waves.push(item);
   report.jobs+=refs.length;report.references+=2*refs.length;
   if(wave<WAVE_TOTAL){
     const remaining=Math.max(0,interval-(now()-publishedAt));
     if(now()+remaining>=deadline)fail('RUN_DEADLINE');
     if(remaining)await wait(remaining);
   }
 }
 await port.assertReady(baseline);
 return report;
}
