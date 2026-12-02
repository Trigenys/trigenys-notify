import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {dispatchTelegram,type TelegramDispatchEnv} from '../../src/core/telegram-dispatch.js';
import {dispatchAsyncTelegram,executeAsyncTelegram,type AsyncTelegramEnv} from '../../src/core/async-telegram.js';
import {claimDelivery,type JobRef} from '../../src/core/async-outbox.js';
const token='123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',other='123457:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef';
const policies=Object.fromEntries(['alpha','beta','gamma'].map(p=>[p,{enabled:true,
  botTokenSecret:'TELEGRAM_'+p.toUpperCase()+'_BOT_TOKEN',callbackPrefixes:['test:ack']}]));
const now=Date.now(),key='K'.repeat(48);
function env(db:TelegramDispatchEnv['NOTIFY_DB']):AsyncTelegramEnv{return {
  NOTIFY_DB:db,TELEGRAM_DISPATCH_ENABLED:'true',TELEGRAM_PROJECTS_JSON:JSON.stringify(policies),
  TELEGRAM_ALPHA_INGEST_KEY:key,TELEGRAM_BETA_INGEST_KEY:'B'.repeat(48),TELEGRAM_GAMMA_INGEST_KEY:'G'.repeat(48),
  TELEGRAM_ALPHA_BOT_TOKEN:token,TELEGRAM_BETA_BOT_TOKEN:token,TELEGRAM_GAMMA_BOT_TOKEN:other,
  TELEGRAM_SHARED_BUDGET_ENABLED:'true',
  TELEGRAM_SHARED_BUDGET_JSON:JSON.stringify({'123456':{perSecond:2,perMinute:3,perChatSecond:1},'123457':{perSecond:2,perMinute:3,perChatSecond:1}}),
  NOTIFY_ASYNC_ENABLED:'true',NOTIFY_ASYNC_TELEGRAM_PROJECTS_JSON:JSON.stringify({beta:true}),
  NOTIFY_ASYNC_TRANSACTIONAL:{async send(){}},
  NOTIFY_ASYNC_KEYRING_JSON:JSON.stringify({active:'test',encryption:{test:Buffer.alloc(32,1).toString('base64')},fingerprint:Buffer.alloc(32,2).toString('base64')})
};}
function request(project:string,n:number,recipient:string,time=now,version=1){
  return new Request('https://notify.example/v'+version+'/dispatch/'+project+'/telegram',{method:'POST',
    headers:{'content-type':'application/json','x-notify-auth':project==='alpha'?key:project==='beta'?'B'.repeat(48):'G'.repeat(48)},
    body:JSON.stringify({version:1,project,id:n.toString(16).padStart(64,'0'),recipient,occurredAt:new Date(time).toISOString(),
      expiresAt:new Date(time+3600000).toISOString(),message:{text:'fixture',buttons:[[{text:'OK',callback_data:'test:ack'}]]}})});
}
test('shared rolling quotas apply across tenant keys and bot aliases, but isolate other bots',async()=>{
  const {db,sqlite,close}=routingDb('0014');try{
    const e=env(db);let calls=0;
    const http=(async()=>{calls++;return Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
    const a=await dispatchTelegram(request('alpha',1,'123456789'),e,http,now);assert.equal(a.status,202);
    assert.equal((await dispatchTelegram(request('beta',2,'123456789'),e,http,now)).status,429);
    const concurrent=await Promise.all([dispatchTelegram(request('beta',3,'123456780'),e,http,now),
      dispatchTelegram(request('alpha',4,'123456781'),e,http,now)]);
    assert.deepEqual(concurrent.map(r=>r.status).sort(),[202,429]);
    assert.equal((await dispatchTelegram(request('gamma',5,'123456789'),e,http,now)).status,202);
    assert.equal((await dispatchTelegram(request('alpha',1,'123456789'),e,http,now)).status,202);
    assert.equal((await dispatchTelegram(request('beta',6,'123456782',now+1001),e,http,now+1001)).status,202);
    assert.equal((await dispatchTelegram(request('alpha',7,'123456783',now+2002),e,http,now+2002)).status,429);
    assert.equal((await dispatchTelegram(request('alpha',8,'123456784',now+60001),e,http,now+60001)).status,202);
    assert.equal(calls,5);
    assert.doesNotMatch(JSON.stringify(sqlite.prepare('SELECT * FROM notify_telegram_attempts').all()),/123456789|ABCDEFGHIJKLMNOPQRSTUVWXYZ/);
  }finally{close();}
});
test('confirmed Telegram 429 shares cooldown across v1/v2; accepted replay remains free',async()=>{
  const {db,close}=routingDb('0014');try{
    const e=env(db);let calls=0;
    const ok=(async()=>{calls++;return Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
    assert.equal((await dispatchTelegram(request('alpha',1,'123456789'),e,ok,now)).status,202);
    const throttled=(async()=>{calls++;return Response.json({ok:false,error_code:429,parameters:{retry_after:180}},{status:429});}) as typeof fetch;
    const r=await dispatchTelegram(request('alpha',2,'123456780'),e,throttled,now);assert.equal(r.status,429);assert.equal(r.headers.get('retry-after'),'180');
    assert.equal((await dispatchTelegram(request('alpha',1,'123456789'),e,ok,now)).status,202);
    assert.equal((await dispatchAsyncTelegram(request('beta',3,'123456781',now,2),e,now)).status,202);
    const ref:JobRef={project:'beta',channel:'telegram',eventId:'3'.padStart(64,'0'),priority:'transactional'};
    const claim=await claimDelivery(db,ref,now);assert.ok(claim);
    const result=await executeAsyncTelegram(claim,e,ok,now);
    assert.equal(result.kind,'defer');assert.ok(result.kind==='defer'&&result.delayMs>=180000);
    assert.equal(calls,2);
    assert.equal((await dispatchTelegram(request('gamma',4,'123456789'),e,ok,now)).status,202);
    assert.equal(calls,3);
  }finally{close();}
});
test('invalid opt-in configuration fails closed; disabled legacy path works without migration',async()=>{
  const {db,close}=routingDb('0009');try{
    const e=env(db);let calls=0;const ok=(async()=>{calls++;return Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
    assert.equal((await dispatchTelegram(request('alpha',1,'123456789'),{...e,TELEGRAM_SHARED_BUDGET_JSON:'{}'},ok,now)).status,503);
    assert.equal(calls,0);
    assert.equal((await dispatchTelegram(request('alpha',1,'123456789'),{...e,TELEGRAM_SHARED_BUDGET_ENABLED:'false'},ok,now)).status,202);
    assert.equal(calls,1);
  }finally{close();}
});
