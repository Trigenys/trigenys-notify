import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {THRESHOLDS} from './async-broker-health.mjs';

// Finite synthetic workload only. No credential, network, deployment or
// cleanup ownership in this driver. The caller owns an isolated adapter.
const fail=code=>{throw Error(code);};
const require=(ok,code)=>{if(!ok)fail(code);};
const validTime=n=>Number.isSafeInteger(n)&&n>=0;
const safeCode=e=>/^[A-Z_0-9]{1,80}$/.test(e?.message??'')?e.message:'PORT_FAILURE';
const projects=['fixture-noisy','fixture-quiet-a','fixture-quiet-b'];
export function makeTrace(runId,slots=4){
 require(/^[a-f0-9]{32}$/.test(runId)&&Number.isInteger(slots)&&slots>=2&&slots<=24,'INVALID_TRACE');
 return Array.from({length:slots},(_,slot)=>[...Array.from({length:3},()=>projects[0]),projects[1+slot%2]].map((project,i)=>({
   project,channel:'telegram',priority:'bulk',eventId:createHash('sha256').update(runId+':'+slot+':'+project+':'+i).digest('hex')
 })));
}
function checkRows(refs,rows,arrivals,at,objectiveMs,deadline){
 require(Array.isArray(rows)&&rows.length===refs.length&&new Set(rows.map(r=>r.event_id)).size===rows.length,'TRACE_LEDGER_MISMATCH');
 for(const r of rows){
   const f=refs.find(x=>x.eventId===r.event_id);
   const a=f&&arrivals.find(x=>x.refs.some(v=>v.eventId===f.eventId));
   require(f&&a&&r.project===f.project&&r.channel===f.channel&&r.priority===f.priority&&r.owned===1&&r.created_at_ms===a.startedAt&&r.expires_at_ms===deadline&&
      ['pending','sending','accepted'].includes(r.state)&&Number.isInteger(r.attempts)&&r.attempts>=0&&r.attempts<=1&&validTime(r.updated_at_ms),'TRACE_LEDGER_MISMATCH');
   if(r.state==='accepted')require(r.attempts===1&&r.scrubbed===1&&r.tokenCleared===1&&r.publishCleared===1&&r.delivery_deadline_ms===null&&
      r.updated_at_ms>=a.startedAt&&r.updated_at_ms<=at,'TRACE_TERMINAL_FAILURE');
   require((r.state==='accepted'?r.updated_at_ms:at)-a.plannedAt<=objectiveMs,'TRACE_LATENCY_OBJECTIVE_FAILED');
 }
 return rows.every(r=>r.state==='accepted');
}
// Pure plan validation, shared by local execution and read-only review.
// No remote activation, credentials or control-plane operations.
export function describeTrace({runId,slots=4,intervalMs=4000,maxLatenessMs=2000,pumpIntervalMs=1000,budgetMs=180000,objectiveMs=THRESHOLDS.bulk}={}){
 const trace=makeTrace(runId,slots);
 require(Number.isInteger(intervalMs)&&intervalMs>=250&&intervalMs<=60000&&
   Number.isInteger(maxLatenessMs)&&maxLatenessMs>=0&&maxLatenessMs<intervalMs&&
   Number.isInteger(pumpIntervalMs)&&pumpIntervalMs>=100&&pumpIntervalMs<=10000&&
   Number.isInteger(budgetMs)&&budgetMs>(slots-1)*intervalMs+maxLatenessMs&&budgetMs<=900000&&
   Number.isInteger(objectiveMs)&&objectiveMs>=1&&objectiveMs<=THRESHOLDS.bulk,'INVALID_TRACE_LIMITS');
 return {runId,slots,intervalMs,maxLatenessMs,pumpIntervalMs,budgetMs,objectiveMs,
   jobs:trace.flat().length,arrivalSpanMs:(slots-1)*intervalMs,
   tenants:projects.map(project=>({project,jobs:trace.flat().filter(r=>r.project===project).length}))};
}

/** Schedule independently of consumer completion. A single admission lane
 * deliberately refuses catch-up bursts after a missed slot. Every planned
 * slot is accounted for, including cancellation and ambiguous port failures.
 * Port operations must be bounded and settle on abort; never abandon a live
 * promise and then clean up its rows. No remote execution CLI is exposed. */
export async function runOpenTrace(port,{runId=randomUUID().replaceAll('-',''),slots=4,intervalMs=4000,
 maxLatenessMs=2000,pumpIntervalMs=1000,budgetMs=180000,objectiveMs=THRESHOLDS.bulk,
 now=Date.now,wait=(ms,signal)=>sleep(ms,undefined,{signal}),signal,onEvidence=()=>{}}={}){
 describeTrace({runId,slots,intervalMs,maxLatenessMs,pumpIntervalMs,budgetMs,objectiveMs});
 const trace=makeTrace(runId,slots);
 require(['preflight','seed','pump','observe','assertNoNewDlq','drained'].every(k=>typeof port?.[k]==='function'),'INVALID_TRACE_PORT');
 const controller=new AbortController(),s=controller.signal;
 let lastClock=-1;
 const clock=()=>{const t=now();require(validTime(t)&&t>=lastClock,'TRACE_CLOCK_REGRESSION');lastClock=t;return t;};
 const cancel=()=>controller.abort();
 signal?.addEventListener('abort',cancel,{once:true});
 if(signal?.aborted)cancel();
 let report=null,firstError=null,done=false,rows=[];
 const stop=e=>{if(!firstError)firstError=s.aborted?'TRACE_CANCELLED':safeCode(e);controller.abort();};
 const check=deadline=>{require(!s.aborted,'TRACE_CANCELLED');require(clock()<deadline,'TRACE_DEADLINE');};
 try{
   require(!s.aborted,'TRACE_CANCELLED');
   const baseline=await port.preflight(s);
   require(!s.aborted,'TRACE_CANCELLED');
   const start=clock()+100,deadline=start+budgetMs;
   require(validTime(deadline),'INVALID_TRACE_LIMITS');
   const arrivals=trace.map((refs,slot)=>({slot,refs,plannedAt:start+slot*intervalMs,status:'planned'}));
   report={runId,start,deadline,slots:[],plannedJobs:4*slots,admittedJobs:0,acceptedJobs:null,missedSlots:0,cancelledSlots:0,failedSlots:0,qualified:false,reason:null,tenants:[]};
   const admission=async()=>{
     try{
       for(const a of arrivals){
         check(deadline);
         // Timers can wake early; retry a bounded number of waits, never seed early.
         for(let attempt=0;clock()<a.plannedAt&&attempt<4;attempt++){
           await wait(a.plannedAt-clock(),s);check(deadline);
         }
         check(deadline);
         a.startedAt=clock();
         require(a.startedAt>=a.plannedAt,'TRACE_EARLY_WAKE');
         if(a.startedAt-a.plannedAt>maxLatenessMs){a.status='missed';fail('TRACE_ARRIVAL_MISSED');}
         a.status='started';
         await port.seed(a.refs,{plannedAt:a.plannedAt,startedAt:a.startedAt,deadline,signal:s});
         a.committedAt=clock();a.status='admitted';
         check(deadline);
       }
     }catch(e){stop(e);}
     finally{done=true;}
   };
   const publisher=async()=>{
     try{
       // Independent cadence; do not await consumer drain before admitting.
       while(true){
         check(deadline);
         await port.assertNoNewDlq(baseline,s);check(deadline);
         await port.pump(s);check(deadline);
         // Inspect only acknowledged admissions. A seed may still be in
         // flight; its rows are not part of this immutable observation scope.
         const admitted=arrivals.filter(a=>a.status==='admitted');
         if(admitted.length){
           const refs=admitted.flatMap(a=>a.refs);
           rows=await port.observe(refs,s);check(deadline);
           const accepted=checkRows(refs,rows,admitted,clock(),objectiveMs,deadline);
           if(accepted&&done&&admitted.length===arrivals.length&&await port.drained(s)){
             await port.assertNoNewDlq(baseline,s);check(deadline);return;
           }
         }
         await wait(pumpIntervalMs,s);
       }
     }catch(e){stop(e);}
   };
   // Both loops settle before reporting or letting the caller clean up.
   await Promise.allSettled([admission(),publisher()]);
   for(const a of arrivals){
     if(a.status==='planned')a.status='cancelled';
     if(a.status==='started')a.status='failed'; // potentially committed; adapter must reconcile ownership
   }
   report.slots=arrivals.map(({refs,...a})=>({...a,jobs:refs.length,...(a.startedAt!==undefined?{startLatenessMs:a.startedAt-a.plannedAt}:{}),...(a.committedAt!==undefined?{commitLatenessMs:a.committedAt-a.plannedAt}:{})}));
   report.admittedJobs=arrivals.filter(a=>a.status==='admitted').length*4;
   report.missedSlots=arrivals.filter(a=>a.status==='missed').length;
   report.cancelledSlots=arrivals.filter(a=>a.status==='cancelled').length;
   report.failedSlots=arrivals.filter(a=>a.status==='failed').length;
   if(!firstError&&!s.aborted&&report.admittedJobs===report.plannedJobs&&rows.length===report.plannedJobs){
     report.acceptedJobs=rows.length;
     report.tenants=projects.map(project=>{
       const ms=rows.filter(r=>r.project===project).map(r=>{const a=arrivals.find(a=>a.refs.some(f=>f.eventId===r.event_id));return {planned:r.updated_at_ms-a.plannedAt,actual:r.updated_at_ms-a.startedAt};});
       return {project,count:ms.length,maxPlannedMs:Math.max(...ms.map(x=>x.planned)),maxActualMs:Math.max(...ms.map(x=>x.actual))};
     });
     report.qualified=true;
   }
   report.reason=firstError??(s.aborted?'TRACE_CANCELLED':report.qualified?null:'TRACE_INCOMPLETE');
   // Evidence persistence failures must not be reported as qualification.
   try{await onEvidence(report);}catch(e){report.qualified=false;report.reason=safeCode(e);}
   return report;
 }finally{controller.abort();signal?.removeEventListener('abort',cancel);}
}
