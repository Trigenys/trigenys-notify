import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {dispatchAsyncTelegram,executeAsyncTelegram,type AsyncTelegramEnv} from '../../src/core/async-telegram.js';
import {dispatchTelegram} from '../../src/core/telegram-dispatch.js';
import {claimDelivery,finishDelivery,reconcileJobs,type JobRef} from '../../src/core/async-outbox.js';
import {consumeAsyncBatch,ASYNC_QUEUE_NAMES,type QueueMessage} from '../../src/core/async-queue-transport.js';
const now=Date.parse('2026-12-02T09:00:00Z');
const key='K'.repeat(48);
const event={version:1,project:'xeption',id:'a'.repeat(64),occurredAt:new Date(now).toISOString(),
  expiresAt:new Date(now+3600000).toISOString(),recipient:'123456789',
  message:{text:'Synthetic test',buttons:[[{text:'Rattacher',callback_data:'nav:lpb_attach'}]]}};
const ref:JobRef={project:'xeption',channel:'telegram',eventId:event.id,priority:'transactional'};
const base='https://notify.example/v2/dispatch/xeption/telegram';
function env(db:AsyncTelegramEnv['NOTIFY_DB'],refs:JobRef[]=[]):AsyncTelegramEnv{
  return {NOTIFY_DB:db,NOTIFY_ASYNC_ENABLED:'true',NOTIFY_ASYNC_TELEGRAM_PROJECTS_JSON:JSON.stringify({xeption:true}),
    NOTIFY_ASYNC_TRANSACTIONAL:{async send(r){refs.push(r);}},
    NOTIFY_ASYNC_KEYRING_JSON:JSON.stringify({active:'k1',encryption:{k1:Buffer.alloc(32,1).toString('base64')},fingerprint:Buffer.alloc(32,2).toString('base64')}),
    TELEGRAM_DISPATCH_ENABLED:'true',XEPTION_NOTIFY_INGEST_KEY:key,TELEGRAM_BOT_TOKEN:'123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
    TELEGRAM_PROJECTS_JSON:JSON.stringify({xeption:{enabled:true,ingestKeySecret:'XEPTION_NOTIFY_INGEST_KEY',botTokenSecret:'TELEGRAM_BOT_TOKEN',callbackPrefixes:['nav:lpb_attach']}})};
}
function post(body:unknown=event,auth=key,url=base){return new Request(url,{method:'POST',headers:{'content-type':'application/json','x-notify-auth':auth},body:JSON.stringify(body)});}
function get(auth=key,url=base+'/'+event.id){return new Request(url,{headers:{'x-notify-auth':auth}});}
test('v2 accepts durable intake, publishes only a ref, and shares v1 delivery idempotency',async()=>{
  const {db,sqlite,close}=routingDb('0010');try{
    const refs:JobRef[]=[],e=env(db,refs);
    let calls=0;
    const http=(async()=>{calls++;return Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
    const intake=await dispatchAsyncTelegram(post(),e,now);
    assert.equal(intake.status,202);assert.equal((await intake.json() as {acceptance:string}).acceptance,'durable_intake');
    assert.deepEqual(refs,[ref]);assert.equal(calls,0);
    assert.equal((await dispatchAsyncTelegram(post(),e,now)).status,202);
    assert.equal((await dispatchAsyncTelegram(post({...event,message:{...event.message,text:'changed'}}),e,now)).status,409);
    assert.equal((await dispatchAsyncTelegram(get('bad'),e,now)).status,401);
    assert.equal((await dispatchAsyncTelegram(get(),e,now)).status,200);
    assert.doesNotMatch(JSON.stringify(sqlite.prepare('SELECT * FROM notify_async_jobs').all()),/123456789|Synthetic test/);
    assert.equal((await dispatchTelegram(post(event,key,'https://notify.example/v1/dispatch/xeption/telegram'),e,http,now)).status,202);
    const claim=await claimDelivery(db,ref,now);assert.ok(claim);
    assert.deepEqual(await executeAsyncTelegram(claim,e,http,now),{kind:'accepted'});
    await finishDelivery(db,claim,{kind:'accepted'},now);
    assert.equal(calls,1);
    const status=await dispatchAsyncTelegram(get(),e,now);
    assert.equal((await status.json() as {state:string}).state,'accepted');
  }finally{close();}
});
test('disabled, invalid and unauthorized intake fail closed without persisting',async()=>{
  const {db,sqlite,close}=routingDb('0010');try{
    const e=env(db);
    assert.equal((await dispatchAsyncTelegram(post(),{...e,NOTIFY_ASYNC_ENABLED:'false'},now)).status,503);
    assert.equal((await dispatchAsyncTelegram(post(event,'bad'),e,now)).status,401);
    assert.equal((await dispatchAsyncTelegram(post({...event,message:{...event.message,buttons:[[{text:'Bad',callback_data:'nav:bad'}]]}}),e,now)).status,400);
    assert.equal((await dispatchAsyncTelegram(post(),{...e,NOTIFY_ASYNC_KEYRING_JSON:'{}'},now)).status,503);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get()?.n,0);
  }finally{close();}
});
test('queue outage preserves accepted job; changed bot or credential cannot send queued content',async()=>{
  const {db,close}=routingDb('0010');try{
    const e={...env(db),NOTIFY_ASYNC_TRANSACTIONAL:{async send(){throw Error('offline');}}};
    assert.equal((await dispatchAsyncTelegram(post(),e,now)).status,202);
    const claim=await claimDelivery(db,ref,now);assert.ok(claim);
    let calls=0;const http=(async()=>{calls++;return Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
    assert.deepEqual(await executeAsyncTelegram(claim,{...e,TELEGRAM_BOT_TOKEN:'123457:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef'},http,now),{kind:'dead'});
    assert.deepEqual(await executeAsyncTelegram(claim,{...e,XEPTION_NOTIFY_INGEST_KEY:'Z'.repeat(48)},http,now),{kind:'dead'});
    assert.equal(calls,0);
    assert.deepEqual(await executeAsyncTelegram(claim,e,http,now),{kind:'accepted'});
    assert.equal(calls,1);
  }finally{close();}
});

test('rollback intake pause denies new v2 POSTs while existing status and execution remain available',async()=>{
  const {db,sqlite,close}=routingDb('0016');try{
    const e=env(db);
    assert.equal((await dispatchAsyncTelegram(post(),e,now)).status,202);
    const paused={...e,NOTIFY_ASYNC_INTAKE_PAUSED:'true'};
    assert.equal((await dispatchAsyncTelegram(post({...event,id:'b'.repeat(64)}),paused,now)).status,503);
    assert.equal((await dispatchAsyncTelegram(get(),paused,now)).status,200);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get()?.n,1);
    const claim=await claimDelivery(db,ref,now);assert.ok(claim);let calls=0;
    const http=(async()=>{calls++;return Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
    const outcome=await executeAsyncTelegram(claim,paused,http,now);assert.equal(outcome.kind,'accepted');
    assert.equal(await finishDelivery(db,claim,outcome,now),'accepted');assert.equal(calls,1);
  }finally{close();}
});

/** Exercise the actual async intake, encrypted payload, queue consumer, v1
 * receipt path and Telegram adapter together. Only the network is injected. */
function providerFixture(db:NonNullable<AsyncTelegramEnv['NOTIFY_DB']>,ttl=3600000){
 const e=env(db);const body={...event,expiresAt:new Date(now+ttl).toISOString()};
 const submit=()=>dispatchAsyncTelegram(post(body),e,now);
 async function deliver(http:typeof fetch,time=now,executionEnv=e){
   const actions:string[]=[];
   const messages:QueueMessage[]=[0,1].map(()=>({body:ref,ack(){actions.push('ack');},retry(opts){actions.push('retry:'+opts?.delaySeconds);}}));
   const stats=await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages},
     claim=>executeAsyncTelegram(claim,executionEnv,http,time),()=>time);
   return {actions,stats};
 }
 return {e,body,submit,deliver};
}
test('actual provider boundary: confirmed 429 waits for due time, retries once, and shares accepted receipt with v1',async()=>{
 const {db,sqlite,close}=routingDb('0016');try{
   const f=providerFixture(db);assert.equal((await f.submit()).status,202);
   let calls=0;const http=(async()=>{calls++;return calls===1?Response.json({ok:false,error_code:429,parameters:{retry_after:120}},{status:429}):Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
   const initial=await f.deliver(http);assert.deepEqual(initial.actions,['ack','ack']);assert.equal(calls,1);
   const pending=sqlite.prepare('SELECT state,attempts,due_at_ms,sealed_payload FROM notify_async_jobs').get()!;
   assert.equal(pending.state,'pending');assert.equal(pending.attempts,1);assert.ok(pending.sealed_payload);
   const due=Number(pending.due_at_ms);assert.ok(due>=now+120000&&due<now+130000);
   assert.deepEqual((await f.deliver(http,due-1)).actions,['ack','ack']);assert.equal(calls,1);
   assert.deepEqual((await f.deliver(http,due)).actions,['ack','ack']);assert.equal(calls,2);
   const terminal=sqlite.prepare('SELECT state,attempts,sealed_payload FROM notify_async_jobs').get()!;
   assert.equal(terminal.state,'accepted');assert.equal(terminal.attempts,2);assert.equal(terminal.sealed_payload,null);
   assert.equal((await dispatchTelegram(post(f.body,key,'https://notify.example/v1/dispatch/xeption/telegram'),f.e,http,due)).status,202);
   await f.deliver(http,due+1);assert.equal(calls,2);
 }finally{close();}
});
test('actual provider boundary: ambiguous responses and network failure never resend via v1 or v2',async()=>{
 const cases:[string,()=>Promise<Response>][]=[
   ['timeout',async()=>{throw Error('network');}],
   ['server error',async()=>Response.json({ok:false,error_code:500},{status:500})],
   ['invalid 429',async()=>Response.json({ok:false,error_code:500},{status:429})],
   ['invalid success receipt',async()=>Response.json({ok:true,result:{}})],
   ['redirect',async()=>new Response(null,{status:307,headers:{location:'https://untrusted.example/'}})]
 ];
 for(const [label,response] of cases){
   const {db,sqlite,close}=routingDb('0016');try{
     const f=providerFixture(db);assert.equal((await f.submit()).status,202,label);
     let calls=0;const http=(async()=>{calls++;return response();}) as typeof fetch;
     const result=await f.deliver(http);assert.deepEqual(result.actions,['ack','ack'],label);assert.equal(result.stats.uncertain,1,label);
     const row=sqlite.prepare('SELECT state,attempts,sealed_payload FROM notify_async_jobs').get()!;
     assert.deepEqual({...row},{state:'uncertain',attempts:1,sealed_payload:null},label);
     await f.deliver(http,now+120000);
     assert.equal((await dispatchTelegram(post(f.body,key,'https://notify.example/v1/dispatch/xeption/telegram'),f.e,http,now+120000)).status,503,label);
     assert.equal(calls,1,label);
   }finally{close();}
 }
});
test('actual provider boundary: Retry-After beyond event expiry scrubs instead of scheduling an unsafe resend',async()=>{
 const {db,sqlite,close}=routingDb('0016');try{
   const f=providerFixture(db,90000);assert.equal((await f.submit()).status,202);
   let calls=0;const http=(async()=>{calls++;return Response.json({ok:false,error_code:429,parameters:{retry_after:180}},{status:429});}) as typeof fetch;
   await f.deliver(http);const row=sqlite.prepare('SELECT state,attempts,sealed_payload FROM notify_async_jobs').get()!;
   assert.deepEqual({...row},{state:'expired',attempts:1,sealed_payload:null});
   await reconcileJobs(db,now+180000);await f.deliver(http,now+180000);assert.equal(calls,1);
 }finally{close();}
});
test('actual provider boundary: provider accepted but receipt write failed remains unresolved without resending',async()=>{
 const {db,sqlite,close}=routingDb('0016');try{
   const f=providerFixture(db);assert.equal((await f.submit()).status,202);
   const broken={...db,prepare(sql:string){if(sql.includes('UPDATE notify_telegram_deliveries SET state='))throw Error('simulated receipt write failure');return db.prepare(sql);}};
   let calls=0;const http=(async()=>{calls++;return Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
   const result=await f.deliver(http,now,{...f.e,NOTIFY_DB:broken});assert.equal(result.stats.uncertain,1);
   const row=sqlite.prepare('SELECT state,attempts,sealed_payload FROM notify_async_jobs').get()!;
   assert.deepEqual({...row},{state:'uncertain',attempts:1,sealed_payload:null});
   assert.equal(sqlite.prepare('SELECT state FROM notify_telegram_deliveries').get()?.state,'sending');
   await f.deliver(http,now+120000);
   assert.equal((await dispatchTelegram(post(f.body,key,'https://notify.example/v1/dispatch/xeption/telegram'),f.e,http,now+120000)).status,503);
   assert.equal(calls,1);
 }finally{close();}
});

test('authenticated v2 tenant isolation preserves status, idempotency and admission under noisy tenant saturation',async()=>{
 const {db,sqlite,close}=routingDb('0016');try{
  const refs:JobRef[]=[],e=env(db,refs),otherKey='Q'.repeat(48),other='fixture-quiet-a';
  const tenantBase='https://notify.example/v2/dispatch/'+other+'/telegram';
  Object.assign(e,{TELEGRAM_FIXTURE_QUIET_A_INGEST_KEY:otherKey,
   NOTIFY_ASYNC_TELEGRAM_PROJECTS_JSON:JSON.stringify({xeption:true,[other]:true}),
   TELEGRAM_PROJECTS_JSON:JSON.stringify({
    xeption:{enabled:true,ingestKeySecret:'XEPTION_NOTIFY_INGEST_KEY',botTokenSecret:'TELEGRAM_BOT_TOKEN',callbackPrefixes:['nav:lpb_attach']},
    [other]:{enabled:true,botTokenSecret:'TELEGRAM_BOT_TOKEN',callbackPrefixes:['nav:lpb_attach']}
   })});
  const quiet={...event,project:other};
  assert.equal((await dispatchAsyncTelegram(post(quiet,key,tenantBase),e,now)).status,401);
  assert.equal((await dispatchAsyncTelegram(post(quiet,otherKey,base),e,now)).status,401);
  assert.equal((await dispatchAsyncTelegram(post(event,otherKey,tenantBase),e,now)).status,400);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get()?.n,0);
  // Hold work in the durable outbox: the recording producer never consumes.
  // Real v2 admission, not direct SQL inserts; all requests use synthetic keys.
  const noisy=Array.from({length:91},(_,i)=>({...event,id:(i+1).toString(16).padStart(64,'0')}));
  for(let i=0;i<90;i+=10){
   const res=await Promise.all(noisy.slice(i,i+10).map(body=>dispatchAsyncTelegram(post(body),e,now)));
   assert.ok(res.every(r=>r.status===202));
  }
  const rejected=await dispatchAsyncTelegram(post(noisy[90]),e,now);
  assert.equal(rejected.status,429);assert.equal(rejected.headers.get('retry-after'),'60');
  assert.equal((await rejected.json() as {error:string}).error,'ASYNC_CAPACITY_EXCEEDED');
  assert.equal((await dispatchAsyncTelegram(post(noisy[0]),e,now)).status,202);
  assert.equal((await dispatchAsyncTelegram(post({...noisy[0],message:{...event.message,text:'changed'}}),e,now)).status,409);
  const shared={...quiet,id:noisy[0].id};
  assert.equal((await dispatchAsyncTelegram(get(otherKey,tenantBase+'/'+shared.id),e,now)).status,404);
  assert.equal((await dispatchAsyncTelegram(post(shared,otherKey,tenantBase),e,now)).status,202);
  assert.equal((await dispatchAsyncTelegram(get(key,tenantBase+'/'+shared.id),e,now)).status,401);
  assert.equal((await dispatchAsyncTelegram(get(otherKey,base+'/'+shared.id),e,now)).status,401);
  const claim=await claimDelivery(db,{project:other,channel:'telegram',eventId:shared.id,priority:'transactional'},now);assert.ok(claim);
  let calls=0;const http=(async()=>{calls++;return Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
  const outcome=await executeAsyncTelegram(claim,e,http,now);assert.equal(outcome.kind,'accepted');
  assert.equal(await finishDelivery(db,claim,outcome,now),'accepted');assert.equal(calls,1);
  const a=await dispatchAsyncTelegram(get(key,base+'/'+shared.id),e,now),b=await dispatchAsyncTelegram(get(otherKey,tenantBase+'/'+shared.id),e,now);
  assert.equal((await a.json() as {state:string}).state,'pending');assert.equal((await b.json() as {state:string}).state,'accepted');
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE project='xeption' AND state='pending'").get()?.n,90);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get()?.n,91);
  assert.doesNotMatch(JSON.stringify(sqlite.prepare('SELECT * FROM notify_async_jobs').all()),/123456789|Synthetic test/);
 }finally{close();}
});
