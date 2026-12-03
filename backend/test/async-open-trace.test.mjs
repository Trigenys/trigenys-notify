import test from 'node:test';
import assert from 'node:assert/strict';
import {makeTrace,runOpenTrace,describeTrace} from '../scripts/async-open-trace.mjs';
const runId='b'.repeat(32);
const opts={runId,slots:2,intervalMs:500,maxLatenessMs:450,pumpIntervalMs:100,budgetMs:5000};
const fixture=()=>{const ledger=[],seeds=[];let pumps=0;
 const port={preflight:async()=>({}),assertNoNewDlq:async()=>{},seed:async(refs,ctx)=>{
  seeds.push(ctx);for(const r of refs)ledger.push({project:r.project,channel:r.channel,priority:r.priority,event_id:r.eventId,owned:1,created_at_ms:ctx.startedAt,expires_at_ms:ctx.deadline,updated_at_ms:ctx.startedAt,state:'pending',attempts:0,scrubbed:0,tokenCleared:1,publishCleared:1,delivery_deadline_ms:null});
 },pump:async()=>{pumps++;for(const row of ledger)if(row.state==='pending')Object.assign(row,{state:'accepted',attempts:1,scrubbed:1,updated_at_ms:Date.now()});},
 observe:async refs=>ledger.filter(r=>refs.some(f=>f.eventId===r.event_id)).map(r=>({...r})),drained:async()=>ledger.every(r=>r.state==='accepted')};
 return {port,ledger,seeds,pumps:()=>pumps};};
test('deterministic trace is bounded, unique and tenant-balanced by design',()=>{
 const trace=makeTrace(runId,24),all=trace.flat();
 assert.equal(all.length,96);assert.equal(new Set(all.map(r=>r.eventId)).size,96);
 assert.equal(all.filter(r=>r.project==='fixture-noisy').length,72);
 assert.deepEqual(makeTrace(runId,24),trace);
 assert.throws(()=>makeTrace(runId,25),/INVALID_TRACE/);
 assert.throws(()=>makeTrace('invalid',4),/INVALID_TRACE/);
});
test('absolute arrival slots and separate publisher produce a complete ledger',async()=>{
 const f=fixture(),report=await runOpenTrace(f.port,opts);
 assert.equal(report.qualified,true,JSON.stringify(report));
 assert.equal(report.admittedJobs,8);assert.equal(report.acceptedJobs,8);
 assert.equal(report.missedSlots+report.failedSlots+report.cancelledSlots,0);
 assert.equal(report.slots[1].plannedAt-report.slots[0].plannedAt,500);
 assert.ok(report.slots.every(s=>s.status==='admitted'&&s.startLatenessMs>=0&&s.startLatenessMs<=450));
 assert.deepEqual(report.tenants.map(t=>t.count),[6,1,1]);
 assert.ok(f.pumps()>=2);
});
test('missed arrival stops without catch-up; every planned slot is accounted for',async()=>{
 const f=fixture();let t=1000;
 const wait=async(ms,signal)=>{
  if(ms===101)return new Promise((resolve,reject)=>{if(signal.aborted)return reject(Error('TRACE_CANCELLED'));signal.addEventListener('abort',()=>reject(Error('TRACE_CANCELLED')),{once:true});});
  t+=ms+10;
 };
 const report=await runOpenTrace(f.port,{...opts,maxLatenessMs:5,pumpIntervalMs:101,now:()=>t,wait});
 assert.equal(report.qualified,false);assert.equal(report.reason,'TRACE_ARRIVAL_MISSED');
 assert.equal(report.missedSlots,1);assert.equal(report.cancelledSlots,1);assert.equal(f.seeds.length,0);
});
test('cancellation joins an in-flight seed before returning; no next seed',async()=>{
 const f=fixture(),controller=new AbortController();let finished=false,calls=0;
 const report=await runOpenTrace({...f.port,seed:async(refs,ctx)=>{
  calls++;controller.abort();await new Promise(r=>setTimeout(r,25));await f.port.seed(refs,ctx);finished=true;
 }},{...opts,signal:controller.signal});
 assert.equal(finished,true);assert.equal(calls,1);assert.equal(report.qualified,false);assert.equal(report.reason,'TRACE_CANCELLED');
 assert.equal(report.admittedJobs,4);assert.equal(report.cancelledSlots,1);
});
test('ambiguous seed failure is counted separately and no later arrivals start',async()=>{
 const f=fixture();let calls=0;
 const report=await runOpenTrace({...f.port,seed:async()=>{calls++;throw Error('sensitive raw fixture error');}},opts);
 assert.equal(calls,1);assert.equal(report.reason,'PORT_FAILURE');assert.equal(report.failedSlots,1);assert.equal(report.cancelledSlots,1);assert.equal(report.qualified,false);
});
test('invalid terminal evidence cannot qualify; evidence callback failure also fails closed',async()=>{
 const f=fixture(),bad=await runOpenTrace({...f.port,observe:async refs=>{const rows=await f.port.observe(refs);rows[0].attempts=2;return rows;}},opts);
 assert.equal(bad.qualified,false);assert.equal(bad.reason,'TRACE_LEDGER_MISMATCH');
 const g=fixture(),report=await runOpenTrace(g.port,{...opts,onEvidence:()=>{throw Error('EVIDENCE_UNAVAILABLE');}});
 assert.equal(report.qualified,false);assert.equal(report.reason,'EVIDENCE_UNAVAILABLE');
});
test('invalid bounds and pre-aborted run never start admission',async()=>{
 const f=fixture();await assert.rejects(runOpenTrace(f.port,{...opts,slots:25}),/INVALID_TRACE/);
 await assert.rejects(runOpenTrace(f.port,{...opts,maxLatenessMs:500}),/INVALID_TRACE_LIMITS/);
 const controller=new AbortController();controller.abort();
 await assert.rejects(runOpenTrace(f.port,{...opts,signal:controller.signal}),/TRACE_CANCELLED/);
 assert.equal(f.seeds.length,0);
});

test('DLQ drift fails before any admission, without reporting unknown acceptance as zero',async()=>{
 const f=fixture(),report=await runOpenTrace({...f.port,assertNoNewDlq:async()=>{throw Error('DLQ_CHANGED');}},opts);
 assert.equal(report.reason,'DLQ_CHANGED');assert.equal(report.qualified,false);assert.equal(report.cancelledSlots,2);
 assert.equal(report.acceptedJobs,null);assert.equal(f.seeds.length,0);
});

test('invalid terminal evidence stops the trace before the next arrival',async()=>{
 const f=fixture(),scopes=[];
 const report=await runOpenTrace({...f.port,observe:async refs=>{
   scopes.push(refs.length);
   const rows=await f.port.observe(refs);rows[0].attempts=2;return rows;
 }},{...opts,intervalMs:1500,maxLatenessMs:1000,budgetMs:6000});
 assert.equal(report.qualified,false);assert.equal(report.reason,'TRACE_LEDGER_MISMATCH');
 assert.equal(report.admittedJobs,4);assert.equal(report.cancelledSlots,1);
 assert.equal(f.seeds.length,1);assert.deepEqual(scopes,[4]);assert.equal(report.acceptedJobs,null);
});
test('latency objective is enforced while later arrivals are still scheduled',async()=>{
 const f=fixture();
 const report=await runOpenTrace({...f.port,pump:async()=>{}},{...opts,intervalMs:1500,maxLatenessMs:1000,budgetMs:6000,objectiveMs:100});
 assert.equal(report.qualified,false);assert.equal(report.reason,'TRACE_LATENCY_OBJECTIVE_FAILED');
 assert.equal(report.admittedJobs,4);assert.equal(report.cancelledSlots,1);assert.equal(f.seeds.length,1);
});

test('pure plan review and runner enforce identical finite bounds',async()=>{
 const plan=describeTrace({runId,slots:24,intervalMs:4000,maxLatenessMs:2000,budgetMs:180000});
 assert.equal(plan.jobs,96);assert.equal(plan.arrivalSpanMs,92000);
 assert.deepEqual(plan.tenants.map(t=>t.jobs),[72,12,12]);
 const f=fixture();
 for(const bad of [{slots:25},{budgetMs:1000,slots:24},{maxLatenessMs:4000},{intervalMs:100}]){
   assert.throws(()=>describeTrace({runId,...bad}));
   await assert.rejects(runOpenTrace(f.port,{runId,...bad}));
 }
 assert.equal(f.seeds.length,0);
});
