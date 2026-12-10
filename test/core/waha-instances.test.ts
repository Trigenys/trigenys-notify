import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {extraWahaInstances,wahaInstanceFor} from '../../src/core/waha-instances.js';
import {handleGroupWebhook} from '../../src/core/group-routing.js';
import {handleWahaInbound} from '../../src/core/tenant-inbound.js';
import {handleTenantMessages} from '../../src/core/tenant-messages.js';
import {resolveActorPhone} from '../../src/core/whatsapp-staff-actions.js';
import {NOW,OWNER,asAdmin,asEli,fakeHttp,registry,req,seed,tenantEnv} from '../support/tenant-fixture.js';

// Fictitious identifiers only.
const BOT_SESSION='bot-session',DEFAULT_SESSION='default-session';
const DEFAULT_HMAC='D'.repeat(48),BOT_HMAC='B'.repeat(48),BOT_KEY='b'.repeat(40);
const INSTANCES=JSON.stringify([{name:'bot',base_url:'https://waha-bot.test',api_key_env:'WAHA_BOT_API_KEY',
  webhook_hmac_env:'WAHA_BOT_WEBHOOK_HMAC_KEY',sessions:[BOT_SESSION]}]);
const multi=(extra:Record<string,unknown>={})=>tenantEnv({WAHA_SESSION:DEFAULT_SESSION,WAHA_WEBHOOK_HMAC_KEY:DEFAULT_HMAC,
  WAHA_INSTANCES_JSON:INSTANCES,WAHA_BOT_API_KEY:BOT_KEY,WAHA_BOT_WEBHOOK_HMAC_KEY:BOT_HMAC,...extra});

const signed=(body:unknown,key:string)=>{
  const raw=JSON.stringify(body);
  return new Request('https://notify.test/v1/whatsapp/groups/webhook',{method:'POST',body:raw,headers:{
    'content-type':'application/json','x-webhook-hmac-algorithm':'sha512','x-webhook-timestamp':String(Date.now()),
    'x-webhook-hmac':createHmac('sha512',key).update(raw).digest('hex')}});
};
const message=(session:string,from=OWNER.slice(1)+'@c.us')=>({event:'message',session,payload:{
  id:`false_${from}_3EB0BB${session.length}`,from,fromMe:false,body:'Stock riz ?',timestamp:NOW/1000,hasMedia:false}});

test('registry: secret names only, explicit sessions, fail closed',()=>{
  const env={WAHA_SESSION:DEFAULT_SESSION,WAHA_BASE_URL:'https://waha.test',WAHA_API_KEY:'k'.repeat(40),
    WAHA_BOT_API_KEY:BOT_KEY,WAHA_BOT_WEBHOOK_HMAC_KEY:BOT_HMAC,WAHA_INSTANCES_JSON:INSTANCES};
  const [bot]=extraWahaInstances(env);
  assert.equal(bot.name,'bot');assert.equal(bot.apiKey,BOT_KEY);assert.equal(bot.hmacKey,BOT_HMAC);
  assert.equal(wahaInstanceFor(env,BOT_SESSION).baseUrl,'https://waha-bot.test');
  assert.equal(wahaInstanceFor(env,'anything-else').isDefault,true);
  assert.deepEqual(extraWahaInstances({...env,WAHA_INSTANCES_JSON:'{not json'}),[]);
  const bad=(entry:Record<string,unknown>)=>extraWahaInstances({...env,WAHA_INSTANCES_JSON:JSON.stringify([entry])});
  const base={name:'bot',base_url:'https://waha-bot.test',api_key_env:'WAHA_BOT_API_KEY',sessions:[BOT_SESSION]};
  assert.deepEqual(bad({...base,base_url:'http://waha-bot.test'}),[],'https only');
  assert.deepEqual(bad({...base,sessions:[DEFAULT_SESSION]}),[],'the default session cannot be claimed');
  assert.equal(bad({...base,api_key_env:'NOTIFY_ADMIN_KEY'})[0].apiKey,undefined,'only WAHA_* secrets can be referenced');
  const twice=extraWahaInstances({...env,WAHA_INSTANCES_JSON:JSON.stringify([base,{...base,name:'other'}])});
  assert.equal(twice.length,1,'a session belongs to one instance');
});

test('webhook: each instance authenticates with its own key and only reaches tenant routing',async()=>{
  const {env,close}=multi();
  try{
    await seed(env);
    await registry(env,`/v1/admin/endpoints/waha/${BOT_SESSION}`,'PUT',{product:'eli-commerce'},asAdmin);
    const {http,calls}=fakeHttp();
    let staff=0;
    // Same wiring as backend/src/index.ts with tenant routing enabled.
    const extension={events:new Set(['message','message.reaction']),checksSession:true,
      handle:async(data:unknown,source:{isDefault:boolean})=>{
        const routed=await handleWahaInbound(data,env as never,'https://notify.test',http,NOW);
        if(routed)return routed;
        if(!source.isDefault)return Response.json({ignored:true});
        staff++;return Response.json({staff:true});
      }};
    const hook=(body:unknown,key:string)=>handleGroupWebhook(signed(body,key),env as never,extension);
    const direct=await hook(message(BOT_SESSION),BOT_HMAC);
    assert.equal(direct.status,200);assert.equal(calls.length,1,'private chat forwarded to the product');
    const group=await hook(message(BOT_SESSION,'120363000000000001@g.us'),BOT_HMAC);
    assert.deepEqual(await group.json(),{ignored:true});
    for(const from of ['status@broadcast','120363000000000002@newsletter','123@unknown.kind'])
      assert.deepEqual(await (await hook(message(BOT_SESSION,from),BOT_HMAC)).json(),{ignored:true},`${from} is not a private chat`);
    const reaction=await hook({event:'message.reaction',session:BOT_SESSION,payload:{}},BOT_HMAC);
    assert.deepEqual(await reaction.json(),{ignored:true});
    const lifecycle=await hook({event:'group.v2.join',session:BOT_SESSION,payload:{}},BOT_HMAC);
    assert.deepEqual(await lifecycle.json(),{ignored:true},'no group registry write for an extra instance');
    assert.equal((await hook(message(BOT_SESSION),DEFAULT_HMAC)).status,400,'default key cannot speak for the bot session');
    assert.equal((await hook(message(DEFAULT_SESSION),BOT_HMAC)).status,400,'bot key cannot speak for the default session');
    assert.equal((await hook(message(BOT_SESSION),'Z'.repeat(48))).status,401);
    assert.equal(staff,0);assert.equal(calls.length,1,'no double processing');
    // The default instance keeps its historical path.
    assert.deepEqual(await (await hook(message(DEFAULT_SESSION,'120363000000000001@g.us'),DEFAULT_HMAC)).json(),{staff:true});
  }finally{close();}
});

test('sending and LID lookups use the instance that owns the session',async()=>{
  const {env,close}=multi();
  try{
    await seed(env);
    await registry(env,`/v1/admin/endpoints/waha/${BOT_SESSION}`,'PUT',{product:'eli-commerce'},asAdmin);
    // The product sends from its first attached WAHA session (ORDER BY endpoint): bot-session here.
    const {http,calls}=fakeHttp(()=>Response.json({id:'x'}));
    const res=await handleTenantMessages(req('/v1/messages','POST',{tenant_id:'acct-1',to:OWNER,idempotency_key:'bot-1',text:'Bonjour'},asEli),
      env as never,http,NOW);
    assert.equal(res.status,202);
    const headers=new Headers(calls[0].init!.headers);
    assert.equal(calls[0].url,'https://waha-bot.test/api/sendText');
    assert.equal(headers.get('x-api-key'),BOT_KEY);
    assert.equal(JSON.parse(String(calls[0].init!.body)).session,BOT_SESSION);
    const lookups=fakeHttp(()=>Response.json({pn:'237600000012@c.us'}));
    await resolveActorPhone(env as never,BOT_SESSION,'123456789012345@lid',lookups.http);
    assert.match(lookups.calls[0].url,/^https:\/\/waha-bot\.test\/api\/bot-session\/lids\//);
  }finally{close();}
});
