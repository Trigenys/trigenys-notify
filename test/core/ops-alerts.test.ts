import test from 'node:test';
import assert from 'node:assert/strict';
import {handleOpsAlert,cleanupOpsAlerts,redact,reportUnresolvedAlerts} from '../../src/core/ops-alerts.js';
import {NOW,asEli,fakeHttp,req,tenantEnv} from '../support/tenant-fixture.js';

const OPS={TELEGRAM_BOT_TOKEN:'123456:abcdefghijklmnopqrstu',OPS_TELEGRAM_CHAT_ID:'123456789'};
const alert={severity:'critical',code:'inbox_abandoned',summary:'Réponse abandonnée pour +237 600 000 012 après 5 essais (409)',dedup_key:'eli:inbox:abandoned'};
const post=async(env:Record<string,unknown>,body:unknown,http:typeof fetch,id='r-1',now=NOW,auth=asEli)=>{
  const res=await handleOpsAlert(req('/v1/alerts','POST',body,{...auth,'x-request-id':id}),env as never,http,now);
  return {status:res.status,body:await res.json() as Record<string,any>};
};
const ok=()=>Response.json({ok:true,result:{message_id:1}});

test('an alert reaches the ops Telegram chat once, masked, then is deduplicated in the window',async()=>{
  const {env,close}=tenantEnv(OPS);
  try{
    const {http,calls}=fakeHttp(ok);
    const first=await post(env,alert,http);
    assert.deepEqual([first.status,first.body],[202,{state:'sent'}]);
    assert.equal(calls.length,1);
    assert.match(calls[0].url,/^https:\/\/api\.telegram\.org\/bot123456:.+\/sendMessage$/);
    const text=JSON.parse(String(calls[0].init?.body)).text as string;
    assert.match(text,/🔴 eli · inbox_abandoned/);
    assert.match(text,/••12 après 5 essais \(409\)/);
    assert.doesNotMatch(text,/600 000/);
    const replay=await post(env,alert,http,'r-1');
    assert.deepEqual([replay.status,replay.body],[202,{state:'sent'}]);
    const dup=await post(env,alert,http,'r-2',NOW+60_000);
    assert.deepEqual([dup.status,dup.body],[200,{state:'suppressed',window_s:3600}]);
    const other=await post(env,{...alert,dedup_key:'eli:inbox:other'},http,'r-3',NOW+60_000);
    assert.equal(other.status,202);
    const later=await post(env,alert,http,'r-4',NOW+3600_000);
    assert.equal(later.status,202);
    assert.equal(calls.length,3);
  }finally{close();}
});

test('a Telegram failure answers 503 and the retry delivers',async()=>{
  const {env,close}=tenantEnv({...OPS,NOTIFY_ALERT_WINDOW_S:'600'});
  try{
    let down=true;
    const {http,calls}=fakeHttp(()=>down?new Response('{}',{status:502}):ok());
    const failed=await post(env,alert,http);
    assert.equal(failed.status,503);assert.equal(failed.body.error.code,'alert_channel_unavailable');
    down=false;
    const retry=await post(env,alert,http);
    assert.equal(retry.status,202);
    assert.equal(calls.length,2);
    const dup=await post(env,alert,http,'r-9',NOW+599_000);
    assert.equal(dup.body.window_s,600);
    await cleanupOpsAlerts(env.NOTIFY_DB as never,NOW+8*86400000);
    assert.equal((await post(env,alert,http,'r-10',NOW+8*86400000)).status,202);
  }finally{close();}
});

test('auth, X-Request-Id, body contract and missing channel are refused',async()=>{
  const {env,close}=tenantEnv(OPS);
  try{
    const {http,calls}=fakeHttp(ok);
    assert.equal((await post(env,alert,http,'r-1',NOW,{authorization:'Bearer '+'x'.repeat(40)})).status,401);
    const noId=await handleOpsAlert(req('/v1/alerts','POST',alert,asEli),env as never,http,NOW);
    assert.equal(noId.status,400);
    for(const bad of [{...alert,severity:'info'},{...alert,code:'Bad Code'},{...alert,summary:' '},{...alert,dedup_key:'a b'},{...alert,to:'+237600000012'}])
      assert.equal((await post(env,bad,http)).status,400);
    assert.equal(calls.length,0);
    const {env:bare,close:closeBare}=tenantEnv();
    try{assert.equal((await post(bare,alert,http)).status,503);}finally{closeBare();}
  }finally{close();}
});

test('redact masks phone-like runs only',()=>{
  assert.equal(redact('tel +237600000012 code 409 le 2026-12-13'),'tel ••12 code 409 le 2026-12-13');
});

const strictPost=async(env:Record<string,unknown>,body:unknown,http:typeof fetch,id='confirmed-1',now=NOW)=>{
 const res=await handleOpsAlert(req('/v1/alerts','POST',body,{...asEli,'x-request-id':id,'x-notify-receipt-mode':'confirmed-v1'}),env as never,http,now);
 return {status:res.status,body:await res.json() as Record<string,any>,mode:res.headers.get('x-notify-receipt-mode')};
};
test('confirmed mode is opt-in and only a provider-confirmed durable receipt returns 202',async()=>{
 const {env,close}=tenantEnv(OPS);
 try{
  const {http,calls}=fakeHttp(ok);
  assert.equal((await strictPost(env,alert,http)).status,403);
  assert.equal(calls.length,0);
  env.NOTIFY_CONFIRMED_ALERT_CALLERS_JSON='["eli"]';
  let unblock!:()=>void,started!:()=>void;
  const gate=new Promise<void>(resolve=>unblock=resolve),entered=new Promise<void>(resolve=>started=resolve);
  const slow=fakeHttp(async()=>{started();await gate;return ok()});
  const first=strictPost(env,alert,slow.http);
  await entered;
  const pending=await strictPost(env,alert,slow.http);
  assert.equal(pending.status,503);assert.equal(pending.mode,null);assert.equal(slow.calls.length,1);
  unblock();
  assert.deepEqual(await first,{status:202,body:{state:'sent'},mode:'confirmed-v1'});
  assert.deepEqual(await strictPost(env,alert,slow.http),{status:202,body:{state:'sent'},mode:'confirmed-v1'});
  assert.equal(slow.calls.length,1);
  assert.equal((await strictPost(env,{...alert,code:'changed'},http)).status,409);
  assert.equal((await strictPost(env,{...alert,dedup_key:'other'},http,'confirmed-2')).status,202);
 }finally{close();}
});
test('confirmed mode retries only explicit Telegram 429; ambiguous outcomes never acknowledge or resend',async()=>{
 const {env,close}=tenantEnv({...OPS,NOTIFY_CONFIRMED_ALERT_CALLERS_JSON:'["eli"]'});
 try{
  let down=true;
  const {http,calls}=fakeHttp(()=>down?Response.json({ok:false,error_code:429,parameters:{retry_after:60}},{status:429}):ok());
  assert.equal((await strictPost(env,alert,http)).status,503);
  down=false;
  assert.equal((await strictPost(env,alert,http,'confirmed-1',NOW+30_000)).status,503);
  assert.equal(calls.length,1);
  assert.equal((await strictPost(env,alert,http,'confirmed-1',NOW+60_000)).status,202);
  assert.equal(calls.length,2);
  const uncertain=fakeHttp(()=>new Response('{}',{status:200}));
  const other={...alert,dedup_key:'ambiguous'};
  assert.equal((await strictPost(env,other,uncertain.http,'confirmed-2')).status,503);
  assert.equal((await strictPost(env,other,uncertain.http,'confirmed-2',NOW+600_000)).status,503);
  assert.equal(uncertain.calls.length,1);
 }finally{close();}
});
test('confirmed mode: repeated 429 and explicit refusals stay deliverable',async()=>{
 const {env,close}=tenantEnv({...OPS,NOTIFY_CONFIRMED_ALERT_CALLERS_JSON:'["eli"]'});
 try{
  let answer=()=>Response.json({ok:false,error_code:429,parameters:{retry_after:60}},{status:429});
  const {http,calls}=fakeHttp(()=>answer());
  let now=NOW;
  for(let i=0;i<8;i++,now+=60_000)assert.equal((await strictPost(env,alert,http,'confirmed-1',now)).status,503);
  assert.equal(calls.length,8);
  answer=()=>Response.json({ok:false,error_code:403,description:'bot was blocked'},{status:403});
  assert.equal((await strictPost(env,alert,http,'confirmed-1',now)).status,503);
  assert.equal((await strictPost(env,alert,http,'confirmed-1',now+299_000)).status,503);
  assert.equal(calls.length,9);
  answer=ok;
  assert.equal((await strictPost(env,alert,http,'confirmed-1',now+300_000)).status,202);
  // Certain outcomes are never reported as unresolved.
  assert.equal(await reportUnresolvedAlerts(env as never,http,now+86_400_000),0);
 }finally{close();}
});
test('unresolved confirmed alerts are reported once, and again only if the report failed',async()=>{
 const {env,close}=tenantEnv({...OPS,NOTIFY_CONFIRMED_ALERT_CALLERS_JSON:'["eli"]'});
 try{
  const lost=fakeHttp(()=>new Response('{}',{status:200}));
  await strictPost(env,alert,lost.http);
  await strictPost(env,{...alert,dedup_key:'second'},lost.http,'confirmed-2');
  let up=false;
  const ops=fakeHttp(()=>up?ok():new Response('',{status:500}));
  assert.equal(await reportUnresolvedAlerts(env as never,ops.http,NOW+599_000),0);
  assert.equal(await reportUnresolvedAlerts(env as never,ops.http,NOW+600_000),2);
  up=true;
  assert.equal(await reportUnresolvedAlerts(env as never,ops.http,NOW+900_000),2);
  assert.equal(await reportUnresolvedAlerts(env as never,ops.http,NOW+1_200_000),0);
  assert.equal(ops.calls.length,2);
  // The original events are not resent by the report.
  assert.equal((await strictPost(env,alert,ops.http,'confirmed-1',NOW+1_500_000)).status,503);
  assert.equal(ops.calls.length,2);
 }finally{close();}
});
