import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {makeNativeEndurancePlan,nativeEnduranceStep,summarizeNativeEndurance} from '../scripts/async-native-endurance.mjs';
import {runNativeEnduranceCampaign} from '../scripts/async-native-endurance-controller.mjs';

const bundle=await build({entryPoints:[fileURLToPath(new URL('../../src/core/async-queue-transport.ts',import.meta.url))],bundle:true,format:'esm',platform:'neutral',write:false});
const {consumeAsyncBatch}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const outboxBundle=await build({entryPoints:[fileURLToPath(new URL('../../src/core/async-outbox.ts',import.meta.url))],bundle:true,format:'esm',platform:'neutral',write:false});
const {persistJob,publishDue}=await import('data:text/javascript;base64,'+Buffer.from(outboxBundle.outputFiles[0].text).toString('base64'));
const runId='c'.repeat(32),start=1796382000000;
function fixture(){
 const sqlite=new DatabaseSync(':memory:');
 for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(n=>n.endsWith('.sql')).sort())sqlite.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 let time=start,revision=0,flag='false',publications=0,lostPush=false;const calls=[],stats=[];
 const priorities=['critical','transactional','bulk'],ids={critical:'68219d148849479bbb2f5d79dc42c885',transactional:'fde8a896f94843f59c24fd72f509bdeb',bulk:'fa8f9ba1ae7f4d6f8283c1e93abbd2b8'};
 const dlqs={'71f01ea33531443ca73346577192aa60':2,'519446e33a0843cea37b63b1c9c23db9':2,'892d486101e24d45afccfdbdc4489560':59};
 const bindings=()=>[{name:'NOTIFY_DB',type:'d1',id:'6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad'},{name:'NOTIFY_ASYNC_STAGING_ENABLED',type:'plain_text',text:flag},...priorities.map(p=>({name:'NOTIFY_ASYNC_'+p.toUpperCase(),type:'queue',queue_name:'notify-async-'+p+'-staging'}))];
 const prepare=(sql,params)=>{const q=sqlite.prepare(sql.replace(/\?(\d+)/g,':p$1'));q.setAllowUnknownNamedParameters(true);return {q,values:Object.fromEntries(params.map((v,i)=>['p'+(i+1),v]))};};
 const db={prepare(sql){return {bind(...params){const {q,values}=prepare(sql,params);return {first:async()=>q.get(values)??null,run:async()=>q.run(values),all:async()=>({results:q.all(values)})};}};}};
 const request=async options=>{
  const {method,path,body}=options;calls.push({method,path,sql:body?.sql,params:body?.params});
  const ok=result=>({success:true,result});
  if(path.endsWith('/settings')){if(method==='PATCH'){flag=JSON.parse(await body.get('settings').text()).bindings.find(b=>b.name==='NOTIFY_ASYNC_STAGING_ENABLED').text;revision++;}return ok({bindings:bindings()});}
  if(path.endsWith('/deployments'))return ok({deployments:[{id:'deployment-'+revision,versions:[{version_id:'version-'+revision,percentage:100}]}]});
  if(path.endsWith('/schedules'))return ok({schedules:[]});
  if(path.endsWith('/subdomain'))return ok({enabled:false,previews_enabled:false});
  if(path.endsWith('/metrics')){const id=path.split('/').at(-2);return ok({backlog_count:dlqs[id]??0,backlog_bytes:0,oldest_message_timestamp_ms:0});}
  const p=priorities.find(p=>path.endsWith('/queues/'+ids[p]));
  if(p)return ok({queue_name:'notify-async-'+p+'-staging',settings:{delivery_paused:false,delivery_delay:0},producers:[{script:'trigenys-notify-async-staging'}],consumers:[{script:'trigenys-notify-async-staging',dead_letter_queue:'notify-async-'+p+'-staging-dlq',settings:{max_concurrency:p==='bulk'?1:2,max_retries:3,max_wait_time_ms:p==='bulk'?5000:p==='critical'?1000:2000}}]});
  if(path.endsWith('/query')){const {q,values}=prepare(body.sql,body.params??[]);const results=q.columns().length?q.all(values):(q.run(values),[]);return ok([{success:true,results:results.map(r=>({...r})),meta:{rows_read:results.length,rows_written:Number(sqlite.prepare('SELECT changes() AS n').get().n)}}]);}
  if(path.endsWith('/messages/batch')){
   const priority=priorities.find(p=>path.includes('/queues/'+ids[p]+'/'));assert.ok(priority);
   assert.equal(body.messages.length,2);publications+=2;
   const messages=body.messages.map(m=>({body:m.body,attempts:1,ack(){},retry(){assert.fail('unexpected core retry');}}));
   stats.push(await consumeAsyncBatch(db,{queue:'notify-async-'+priority+'-staging',messages},async()=>({kind:'accepted'}),()=>time,undefined,()=>time));
   if(lostPush)throw Error('LOST_PUSH_RESPONSE');return ok({});
  }
  throw Error('Unexpected native API route '+path);
 };
 return {sqlite,request,calls,stats,now:()=>time,set:t=>{time=t;},flag:()=>flag,refs:()=>publications,losePush:()=>{lostPush=true;},close:()=>sqlite.close()};
}
async function withClock(f,run){const original=Date.now;Date.now=f.now;try{return await run();}finally{Date.now=original;f.close();}}

test('fixed prolonged plan includes unequal tenants, priority witnesses and no recipient',()=>{
 const p=makeNativeEndurancePlan(runId),refs=p.slots.flatMap(s=>s.refs);
 assert.equal(refs.length,104);assert.equal(p.warmup.length,3);assert.equal(p.observationMs,1440000);
 assert.equal(new Set([...p.warmup,...refs].map(r=>r.eventId)).size,107);
 assert.equal(refs.filter(r=>r.project==='fixture-noisy').length,72);
 assert.equal(refs.filter(r=>r.priority==='critical').length,4);
 assert.equal(refs.filter(r=>r.priority==='transactional').length,4);
 assert.ok(refs.every(r=>Object.keys(r).sort().join(',')==='channel,eventId,priority,project'));
});

test('real migrated SQLite intake/publisher/core consumer complete all slots with fenced duplicates',async()=>{
 const f=fixture();await withClock(f,async()=>{
  const plan=makeNativeEndurancePlan(runId),invoke=(action,state,slot)=>nativeEnduranceStep({plan,action,state,slot},f.request);
  const before=await invoke('inspect'),activation=await invoke('activate',{initialDeployment:before.deployment});
  const state={...activation,deadline:activation.activatedAt+32*60000};
  f.set(activation.activatedAt+plan.propagationBufferMs);await invoke('warmup',state);
  state.startedAt=f.now()+1000;const slots=[],observations=[];
  for(let slot=0;slot<24;slot++){f.set(state.startedAt+slot*60000);slots.push(await invoke('admit',state,slot));observations.push(await invoke('observe',state));}
  f.set(state.startedAt+plan.observationMs);observations.push(await invoke('observe',state));
  const cleanup=await invoke('disable',state),report=summarizeNativeEndurance(plan,{state,slots,observations,cleanup});
  assert.equal(report.status,'PROLONGED_NATIVE_ENDURANCE_PASS');assert.equal(report.measuredJobs,104);assert.equal(f.refs(),214);assert.equal(f.flag(),'false');
  assert.equal(f.stats.reduce((n,s)=>n+s.claimed,0),107);assert.equal(f.stats.reduce((n,s)=>n+s.acked,0),214);
  assert.ok(f.stats.every(s=>s.retried===0));
  // Verify the adapter reused the domain SQL instead of inventing a competing admission/selection policy.
  const captured=[];const capture={prepare(sql){captured.push(sql);return {bind(){return {first:async()=>({state:'pending'}),run:async()=>({})};}};}};
  const r=plan.warmup[0];await persistJob(capture,{...r,payloadHash:r.eventId,sealedPayload:'v1.test.AAAA.AAAA',createdAt:start,expiresAt:start+60000},start);
  const normalize=s=>s.replace(/\s+/g,' ').trim();
  assert.equal(normalize(f.calls.find(c=>c.sql?.startsWith('INSERT INTO notify_async_jobs')).sql),normalize(captured[0]));
  captured.length=0;capture.prepare=sql=>{captured.push(sql);return {bind(){return {first:async()=>null};}};};
  await publishDue(capture,'bulk',{send:async()=>{}},start,1);
  const selection=f.calls.find(c=>c.sql?.startsWith('UPDATE notify_async_jobs SET publish_token=?3')).sql;
  const unscoped=selection.replace("AND candidate.channel='telegram' AND (candidate.project||':'||candidate.event_id) IN (SELECT value FROM json_each(?5))",'');
  assert.equal(normalize(unscoped),normalize(captured[0]));
  const bad=structuredClone(observations);bad.at(-1).rows[0].attempts=2;
  assert.throws(()=>summarizeNativeEndurance(plan,{state,slots,observations:bad,cleanup}),/LEDGER_FAILURE/);
  assert.throws(()=>summarizeNativeEndurance(plan,{state,slots:slots.slice(1),observations,cleanup}),/INCOMPLETE/);
 });
});

test('foreign active work, early warmup and late arrival fail before additional writes',async()=>{
 const f=fixture();await withClock(f,async()=>{
  const plan=makeNativeEndurancePlan(runId),invoke=(action,state,slot)=>nativeEnduranceStep({plan,action,state,slot},f.request);
  const before=await invoke('inspect'),activation=await invoke('activate',{initialDeployment:before.deployment});const state={...activation,deadline:start+32*60000,startedAt:start+180000};
  await assert.rejects(invoke('warmup',state),/WARMUP_NOT_READY/);
  f.set(state.startedAt+15001);const writes=f.calls.filter(c=>c.sql?.startsWith('INSERT')).length;
  await assert.rejects(invoke('admit',state,0),/ARRIVAL_MISSED/);assert.equal(f.calls.filter(c=>c.sql?.startsWith('INSERT')).length,writes);
  f.sqlite.prepare("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES('foreign','telegram',?,'bulk',?,'v1.test.AAAA.AAAA','pending',?,?,?,?,?)").run('e'.repeat(64),'e'.repeat(64),start,start+600000,start,start,start);
  await assert.rejects(invoke('observe',state),/FOREIGN_ACTIVE_WORK/);
  assert.equal(f.sqlite.prepare("SELECT state FROM notify_async_jobs WHERE project='foreign'").get().state,'pending');
 });
});

test('lost publication response is not replayed by retrying a slot',async()=>{
 const f=fixture();await withClock(f,async()=>{
  const plan=makeNativeEndurancePlan(runId),invoke=(action,state,slot)=>nativeEnduranceStep({plan,action,state,slot},f.request);
  const before=await invoke('inspect'),activation=await invoke('activate',{initialDeployment:before.deployment}),state={...activation,deadline:start+32*60000};
  f.set(start+90000);f.losePush();await assert.rejects(invoke('warmup',state),/LOST_PUSH_RESPONSE/);const refs=f.refs();
  await assert.rejects(invoke('warmup',state),/WARMUP_NOT_READY/);assert.equal(f.refs(),refs);
  await assert.rejects(invoke('reconcile',state),/RECOVERY_TOO_EARLY/);
  await invoke('reconcile',{...state,aborted:true});
  assert.equal(f.sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE state='pending'").get().n,0);
  assert.equal((await invoke('disable',state)).disabled,true);
 });
});

test('controller advances the real profile on absolute time without awaiting progress handoffs',async()=>{
 const f=fixture();await withClock(f,async()=>{
  const plan=makeNativeEndurancePlan(runId),invoke=(action,state,slot)=>nativeEnduranceStep({plan,action,state,slot},f.request);
  const initial=await invoke('inspect'),activation=await invoke('activate',{initialDeployment:initial.deployment}),state={...activation,deadline:start+33*60000};
  f.set(start+90000);const warmup=await invoke('warmup',state),latestObservation=await invoke('observe',state);
  const j={plan,state,warmup,latestObservation},progress=[];
  await runNativeEnduranceCampaign(j,{step:(action,slot)=>invoke(action,state,slot),usage:async()=>({totals:{}})},{now:f.now,wait:async ms=>f.set(f.now()+ms),onProgress:event=>{progress.push(event);}});
  assert.equal(j.slots.length,24);assert.ok(j.slots.every(s=>s.startLatenessMs===0));assert.equal(j.operationTimings.filter(t=>t.action==='admit').length,24);
  assert.equal(summarizeNativeEndurance(plan,j).status,'PROLONGED_NATIVE_ENDURANCE_PASS');
  const other={plan,state:{...state},warmup,latestObservation};let operations=0;
  await assert.rejects(runNativeEnduranceCampaign(other,{step:async()=>{operations++;},usage:async()=>({})},{now:()=>start+90000,wait:async()=>{},onProgress:()=>Promise.resolve()}),/ASYNC_PROGRESS_CALLBACK_FORBIDDEN/);
  assert.equal(operations,0);
 });
});
