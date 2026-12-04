import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {makeNativeEndurancePlan} from '../scripts/async-native-endurance.mjs';
import {qualifyScheduledEndurance} from '../scripts/async-scheduled-endurance-evidence.mjs';
const load=async relative=>{const x=await build({entryPoints:[fileURLToPath(new URL(relative,import.meta.url))],bundle:true,format:'esm',platform:'neutral',write:false});return import('data:text/javascript;base64,'+Buffer.from(x.outputFiles[0].text).toString('base64'));};
const {parseEnduranceWindow,scheduledEnduranceRefs,admitScheduledEndurance,duplicateEnduranceBindings}=await load('../src/async-staging-endurance.ts');
const {consumeAsyncBatch,pumpAsyncOutbox}=await load('../../src/core/async-queue-transport.ts');
const runId='d'.repeat(32),start=1796385600000,window={runId,start,stop:start+27*60000};
function fixture(){
 const sqlite=new DatabaseSync(':memory:');for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(n=>n.endsWith('.sql')).sort())sqlite.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 const db={prepare(sql){return {bind(...params){const q=sqlite.prepare(sql.replace(/\?(\d+)/g,':p$1'));q.setAllowUnknownNamedParameters(true);const values=Object.fromEntries(params.map((v,i)=>['p'+(i+1),v]));return {first:async()=>q.get(values)??null,run:async()=>q.run(values),all:async()=>({results:q.all(values)})};}};}};
 let now=start-60000;const messages=[],stats=[],publishers=[];
 const queues=Object.fromEntries(['critical','transactional','bulk'].map(p=>[p,{async send(body){messages.push(body);stats.push(await consumeAsyncBatch(db,{queue:'notify-async-'+p+'-staging',messages:[{body,attempts:1,ack(){},retry(){assert.fail('unexpected retry');}}]},async()=>({kind:'accepted'}),()=>now,undefined,()=>now));},async metrics(){return {backlogCount:0,backlogBytes:0};}}]));
 async function tick(slot,lateness=1000,offset=0){const scheduled=start+slot*60000+offset;now=scheduled+lateness;const result=await admitScheduledEndurance(db,window,scheduled,now);if(result.canPump)publishers.push(await pumpAsyncOutbox(db,duplicateEnduranceBindings(queues),now));return result;}
 return {sqlite,db,tick,messages,stats,publishers,close:()=>sqlite.close()};
}
test('bounded flag and deterministic native identities match the independently reviewed plan',async()=>{
 const flag='endurance:'+runId+':'+start+':'+window.stop;
 assert.deepEqual(parseEnduranceWindow(flag,start-180000),window);
 for(const [value,now]of [[flag,start-180001],[flag,window.stop],['false',start],['true',start],['until:'+window.stop,start],['endurance:'+runId+':'+start+':'+(window.stop+60000),start]])assert.equal(parseEnduranceWindow(value,now),null);
 const plan=makeNativeEndurancePlan(runId);assert.deepEqual(await scheduledEnduranceRefs(runId,-1),plan.warmup);
 for(let slot=0;slot<24;slot++)assert.deepEqual(await scheduledEnduranceRefs(runId,slot),plan.slots[slot].refs);
});
test('24 native minute slots use real intake, fair outbox and core consumer; all 214 refs fenced',async()=>{
 const f=fixture();try{
  assert.equal((await f.tick(-2)).status,'waiting');assert.equal(f.messages.length,0);
  const slotEvents=[await f.tick(-1,1000,13000)];assert.equal(slotEvents[0].status,'warmup');
  for(let slot=0;slot<24;slot++){const r=await f.tick(slot,1000,13000);slotEvents.push(r);assert.equal(r.status,'admitted');assert.equal(r.created,slot%6?4:6);assert.equal(r.existing,0);}
  assert.equal((await f.tick(24,1000,13000)).status,'complete');assert.equal(f.messages.length,214);
  const rows=f.sqlite.prepare('SELECT * FROM notify_async_jobs').all();assert.equal(rows.length,107);
  assert.ok(rows.every(r=>r.state==='accepted'&&r.attempts===1&&r.sealed_payload===null&&r.delivery_token===null&&r.publish_token===null&&r.delivery_deadline_ms===null));
  assert.equal(f.stats.reduce((n,s)=>n+s.claimed,0),107);assert.equal(f.stats.reduce((n,s)=>n+s.acked,0),214);
  assert.ok(f.stats.every(s=>s.retried===0));
  const ce={retrieval:{status:'VISIBLE_RESULTS_EXHAUSTED'},counts:{correlated:f.stats.length,incomplete:0,conflicting:0,invalid:0},invalidEvents:0,outOfScope:0,invocations:f.stats.map(s=>({...s,outcome:'ok',timing:{status:'observed',phases:s.phaseTiming}})),sampling:{unit:0,sampled:0,unknown:0,invalid:0}};
  const evidence={window,slotEvents,publisherReports:f.publishers,rows:rows.map(r=>({...r,owned:1,scrubbed:Number(r.sealed_payload===null),token_cleared:Number(r.delivery_token===null),publish_cleared:Number(r.publish_token===null)})),consumerEvidence:ce,observedAt:start+24*60000+14000,cleanup:{disabled:true,cronRemoved:true,activeJobs:0,sourceCounts:{critical:0,transactional:0,bulk:0},dlqUnchanged:true,publicUrls:false}};
  const report=qualifyScheduledEndurance(makeNativeEndurancePlan(runId),evidence);assert.equal(report.status,'PROLONGED_SCHEDULED_ENDURANCE_PASS');assert.equal(report.maxArrivalLatenessMs,1000);
  const bad=structuredClone(evidence);bad.rows[0].attempts=2;assert.throws(()=>qualifyScheduledEndurance(makeNativeEndurancePlan(runId),bad),/LEDGER/);
  assert.throws(()=>qualifyScheduledEndurance(makeNativeEndurancePlan(runId),{...evidence,slotEvents:slotEvents.slice(1)}),/MISSING_SLOT/);
  assert.throws(()=>qualifyScheduledEndurance(makeNativeEndurancePlan(runId),{...evidence,observedAt:start+24*60000}),/OBSERVATION_TOO_SHORT/);
  assert.throws(()=>qualifyScheduledEndurance(makeNativeEndurancePlan(runId),{...evidence,cleanup:{...evidence.cleanup,disabled:false}}),/TEARDOWN/);
 }finally{f.close();}
});
test('duplicate cron delivery is idempotent even after the arrival-lateness window',async()=>{
 const f=fixture();try{await f.tick(-1);await f.tick(0);const before=f.messages.length;const r=await f.tick(0,61000);assert.equal(r.status,'duplicate');assert.equal(r.created,0);assert.equal(f.messages.length,before);assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE state='dead'").get().n,0);}finally{f.close();}
});
test('actual native seconds offsets retain raw scheduler time and the original lateness gate',async()=>{
 const f=fixture();try{await f.tick(-1,500,13000);for(let slot=0;slot<24;slot++){const r=await f.tick(slot,500,13000);assert.equal(r.status,'admitted');assert.equal(r.slot,slot);assert.equal(r.nominalMinute,start+slot*60000);assert.equal(r.scheduledAt,r.nominalMinute+13000);assert.equal(r.startedAt-r.scheduledAt,500);}assert.equal(f.messages.length,214);}finally{f.close();}
 const g=fixture();try{await g.tick(-1,500,13000);assert.equal((await g.tick(0,15001,13000)).reason,'NATIVE_ARRIVAL_MISSED');}finally{g.close();}
});
test('missing or late native arrivals persist a stop marker instead of catching up',async()=>{
 const f=fixture();try{assert.equal((await f.tick(0)).reason,'MISSING_PREVIOUS_SLOT');assert.equal((await f.tick(1)).reason,'DURABLE_ABORT');assert.equal(f.messages.length,0);assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get().n,1);}finally{f.close();}
 const g=fixture();try{await g.tick(-1);await g.tick(0);const before=g.messages.length;assert.equal((await g.tick(1,15001)).reason,'NATIVE_ARRIVAL_MISSED');assert.equal((await g.tick(2)).reason,'DURABLE_ABORT');assert.equal(g.messages.length,before);}finally{g.close();}
});
test('one-snapshot foreign-work guard never publishes or changes an unrelated active row',async()=>{
 const f=fixture();try{
  f.sqlite.prepare("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES('foreign','email',?,'bulk',?,'v1.test.AAAA.AAAA','pending',?,?,?,?,?)").run('e'.repeat(64),'e'.repeat(64),start-120000,window.stop,start-120000,start-120000,start-120000);
  const before={...f.sqlite.prepare("SELECT * FROM notify_async_jobs WHERE project='foreign'").get()};const r=await f.tick(-1);assert.equal(r.reason,'FOREIGN_ACTIVE_WORK');assert.equal(r.canPump,false);assert.equal(f.messages.length,0);assert.deepEqual({...f.sqlite.prepare("SELECT * FROM notify_async_jobs WHERE project='foreign'").get()},before);
 }finally{f.close();}
});
