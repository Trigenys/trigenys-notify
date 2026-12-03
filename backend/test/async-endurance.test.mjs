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
