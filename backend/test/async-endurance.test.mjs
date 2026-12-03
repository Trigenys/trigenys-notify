import test from 'node:test';
import assert from 'node:assert/strict';
import {makeWave,runEndurance,summarizeWave} from '../scripts/async-endurance.mjs';
const id='a'.repeat(32);
test('exact fixed six-wave topology, unique fixture IDs and bounded counts',()=>{
 const waves=Array.from({length:7},(_,i)=>makeWave(id,i));
 assert.deepEqual(waves.map(x=>x.length),[3,18,18,18,18,18,18]);
 assert.equal(new Set(waves.flat().map(x=>x.eventId)).size,111);
 assert.ok(waves.flat().every(x=>x.project==='fixture'&&x.channel==='telegram'));
 assert.throws(()=>makeWave(id,7),/INVALID_WAVE/);
});
test('runner checks every wave, waits minimum spacing and never starts a failed next wave',async()=>{
 let t=1000000,published=0,seeded=[],checks=0;
 const port={preflight:async()=>({}),assertReady:async()=>{checks++},seed:async refs=>{seeded=refs;},
 publish:async()=>{published=t;},observe:async refs=>refs.map(x=>({event_id:x.eventId,priority:x.priority,state:'accepted',attempts:1,scrubbed:1,updated_at_ms:published})),assertNoNewDlq:async()=>{},drained:async()=>true};
 const report=await runEndurance(port,{runId:id,now:()=>t,wait:async ms=>{t+=ms}});
 assert.equal(report.jobs,111);assert.equal(report.references,222);assert.equal(report.waves.length,6);assert.equal(t,1360000);assert.equal(checks,8);
 let calls=0;
 await assert.rejects(runEndurance({...port,seed:async refs=>{calls++;seeded=refs},assertNoNewDlq:async()=>{throw Error('NEW_DLQ')}},{runId:id,now:()=>t,wait:async ms=>{t+=ms}}),/NEW_DLQ/);
 assert.equal(calls,1);assert.equal(seeded.length,3);
});
test('rejects duplicate attempts, failed terminal, wrong IDs and missed latency target',()=>{
 const refs=makeWave(id,0),rows=refs.map(x=>({event_id:x.eventId,priority:x.priority,state:'accepted',attempts:1,scrubbed:1,updated_at_ms:1001}));
 assert.equal(summarizeWave(refs,rows,1000,1001).length,3);
 for(const patch of [{attempts:2},{state:'uncertain'},{scrubbed:0},{event_id:'wrong'},{updated_at_ms:32000}]){
  assert.throws(()=>summarizeWave(refs,[{...rows[0],...patch},...rows.slice(1)],1000,40000));
 }
});

test('diagnostic warmup retains a cold miss and never reports full qualification',async()=>{
 let t=1000000,publication=0,wave=0;
 const evidence=[];
 const port={preflight:async()=>({}),assertReady:async()=>{},seed:async()=>{},publish:async()=>{publication=t;wave++;},
 observe:async refs=>refs.map(x=>({event_id:x.eventId,priority:x.priority,state:t-publication>=(wave===1?60000:0)?'accepted':'pending',attempts:t-publication>=(wave===1?60000:0)?1:0,scrubbed:t-publication>=(wave===1?60000:0)?1:0,updated_at_ms:t})),
 assertNoNewDlq:async()=>{},drained:async()=>true};
 const report=await runEndurance(port,{runId:id,now:()=>t,wait:async ms=>{t+=ms},warmupPolicy:'diagnostic-warmed',onWave:x=>evidence.push(x)});
 assert.equal(report.coldObjectivesMet,false);assert.equal(report.qualified,false);
 assert.equal(report.warmup.lanes.find(x=>x.priority==='critical').p95Ms,60000);
 assert.equal(report.waves.length,6);assert.equal(evidence.length,7);assert.ok(report.waves.every(x=>x.objectivesMet));
 t=1000000;wave=0;
 await assert.rejects(runEndurance(port,{runId:id,now:()=>t,wait:async ms=>{t+=ms}}),/WAVE_LATENCY_OBJECTIVE_FAILED/);
 assert.equal(wave,1);
 await assert.rejects(runEndurance(port,{mode:'local',warmupPolicy:'diagnostic-warmed'}),/INVALID_WARMUP_POLICY/);
});
test('diagnostic warmup is bounded and cannot bypass terminal failures',async()=>{
 let t=1000000;
 const port={preflight:async()=>({}),assertReady:async()=>{},seed:async()=>{},publish:async()=>{},
 observe:async refs=>refs.map(x=>({event_id:x.eventId,priority:x.priority,state:'pending',attempts:0,scrubbed:0,updated_at_ms:t})),
 assertNoNewDlq:async()=>{},drained:async()=>false};
 await assert.rejects(runEndurance(port,{runId:id,now:()=>t,wait:async ms=>{t+=ms},warmupPolicy:'diagnostic-warmed'}),/WAVE_DEADLINE/);
 assert.equal(t,1120000);
});

test('strict Critical deadline stops incomplete wave before slower lanes finish',()=>{
 const refs=makeWave(id,0),rows=refs.map(x=>({event_id:x.eventId,priority:x.priority,state:'pending',attempts:0,scrubbed:0,updated_at_ms:1000}));
 assert.equal(summarizeWave(refs,rows,1000,30999),null);
 assert.throws(()=>summarizeWave(refs,rows,1000,31000),/WAVE_LATENCY_OBJECTIVE_FAILED/);
 assert.equal(summarizeWave(refs,rows,1000,31000,{enforceLatency:false}),null);
});
