import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {dispatchAsyncTelegram,executeAsyncTelegram,type AsyncTelegramEnv} from '../../src/core/async-telegram.js';
import {dispatchTelegram} from '../../src/core/telegram-dispatch.js';
import {claimDelivery,finishDelivery,type JobRef} from '../../src/core/async-outbox.js';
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
