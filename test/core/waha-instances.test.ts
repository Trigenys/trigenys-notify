import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {extraWahaInstances,wahaAuthHeaders,wahaInstanceFor} from '../../src/core/waha-instances.js';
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
const ACCESS_ID='access-id.test',ACCESS_SECRET='a'.repeat(64);
const ACCESS_INSTANCES=JSON.stringify([{name:'bot',base_url:'https://waha-bot.test',api_key_env:'WAHA_BOT_API_KEY',
  webhook_hmac_env:'WAHA_BOT_WEBHOOK_HMAC_KEY',sessions:[BOT_SESSION],
  access_client_id_env:'WAHA_BOT_ACCESS_CLIENT_ID',access_client_secret_env:'WAHA_BOT_ACCESS_CLIENT_SECRET'}]);
const withAccess={WAHA_INSTANCES_JSON:ACCESS_INSTANCES,WAHA_BOT_ACCESS_CLIENT_ID:ACCESS_ID,WAHA_BOT_ACCESS_CLIENT_SECRET:ACCESS_SECRET};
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
  const access=extraWahaInstances({...env,...withAccess})[0];
  assert.deepEqual(wahaAuthHeaders(access),{'CF-Access-Client-Id':ACCESS_ID,'CF-Access-Client-Secret':ACCESS_SECRET,'X-Api-Key':BOT_KEY});
  const half=extraWahaInstances({...env,...withAccess,WAHA_BOT_ACCESS_CLIENT_SECRET:undefined})[0];
  assert.equal(half.apiKey,undefined,'declared Access without its secret: no call at all, never a call without Access');
});

test('non-regression: without WAHA_INSTANCES_JSON only the historical default instance exists',()=>{
  const env={WAHA_SESSION:DEFAULT_SESSION,WAHA_BASE_URL:'https://waha.test',WAHA_API_KEY:'k'.repeat(40),WAHA_WEBHOOK_HMAC_KEY:DEFAULT_HMAC};
  for(const json of [undefined,'','[]']){
    const e={...env,WAHA_INSTANCES_JSON:json};
    assert.deepEqual(extraWahaInstances(e),[]);
    for(const session of [DEFAULT_SESSION,BOT_SESSION]){
      const i=wahaInstanceFor(e,session);
      assert.equal(i.isDefault,true);assert.equal(i.baseUrl,'https://waha.test');assert.equal(i.hmacKey,DEFAULT_HMAC);
      assert.deepEqual(wahaAuthHeaders(i),{'X-Api-Key':'k'.repeat(40)},'historical headers only, no Access header');
    }
  }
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

test('sending and LID lookups use the instance that owns the session, with its Access token',async()=>{
  const {env,close}=multi(withAccess);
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
    assert.equal(headers.get('cf-access-client-id'),ACCESS_ID);assert.equal(headers.get('cf-access-client-secret'),ACCESS_SECRET);
    assert.equal(JSON.parse(String(calls[0].init!.body)).session,BOT_SESSION);
    const lookups=fakeHttp(()=>Response.json({pn:'237600000012@c.us'}));
    await resolveActorPhone(env as never,BOT_SESSION,'123456789012345@lid',lookups.http);
    assert.match(lookups.calls[0].url,/^https:\/\/waha-bot\.test\/api\/bot-session\/lids\//);
    const lidHeaders=new Headers(lookups.calls[0].init!.headers);
    assert.equal(lidHeaders.get('x-api-key'),BOT_KEY);assert.equal(lidHeaders.get('cf-access-client-id'),ACCESS_ID);
    // Credentials must never follow a redirect to another origin.
    assert.equal(calls[0].init!.redirect,'manual');assert.equal(lookups.calls[0].init!.redirect,'manual');
    const moved=fakeHttp(()=>new Response(null,{status:302,headers:{location:'https://elsewhere.test/'}}));
    assert.equal(await resolveActorPhone(env as never,BOT_SESSION,'123456789012345@lid',moved.http),undefined);
    assert.equal(moved.calls.length,1);
    const redirected=await handleTenantMessages(req('/v1/messages','POST',{tenant_id:'acct-1',to:OWNER,idempotency_key:'bot-2',text:'Bonjour'},asEli),
      env as never,moved.http,NOW);
    assert.ok(moved.calls.slice(1).every(c=>c.init!.redirect==='manual'&&!c.url.startsWith('https://elsewhere.test')));
    assert.notEqual(redirected.status,500);
  }finally{close();}
});

test('a replayed bot message is forwarded once; an @lid sender is resolved on the bot instance',async()=>{
  const {env,close}=multi(withAccess);
  try{
    await seed(env);
    await registry(env,`/v1/admin/endpoints/waha/${BOT_SESSION}`,'PUT',{product:'eli-commerce'},asAdmin);
    const {http,calls}=fakeHttp(url=>url.includes('/lids/')?Response.json({pn:OWNER.slice(1)+'@c.us'}):Response.json({ok:true}));
    const extension={events:new Set(['message']),checksSession:true,
      handle:async(data:unknown)=>await handleWahaInbound(data,env as never,'https://notify.test',http,NOW)??Response.json({ignored:true})};
    const hook=(body:unknown)=>handleGroupWebhook(signed(body,BOT_HMAC),env as never,extension);
    const lid=message(BOT_SESSION,'123456789012345@lid');
    for(let i=0;i<3;i++)assert.equal((await hook(lid)).status,200);
    const lookups=calls.filter(c=>c.url.includes('/lids/'));
    const forwards=calls.filter(c=>!c.url.includes('/lids/'));
    assert.ok(lookups.length>=1&&lookups.every(c=>c.url.startsWith('https://waha-bot.test/api/bot-session/lids/')),'resolved on the origin instance');
    assert.equal(forwards.length,1,'same WAHA message id: one forward only');
    assert.equal(JSON.parse(String(forwards[0].init!.body)).from.phone,OWNER,'the resolved number reaches the product');
  }finally{close();}
});
