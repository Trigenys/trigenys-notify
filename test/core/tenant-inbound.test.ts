import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {handleMetaWebhook,handleWahaInbound,handleMedia,verifyMediaToken} from '../../src/core/tenant-inbound.js';
import {INBOUND_SECRET,META_PHONE_ID,NOW,OWNER,WAHA_SESSION,fakeHttp,seed,tenantEnv} from '../support/tenant-fixture.js';

const metaBody=(id:string,from=OWNER.slice(1),extra:Record<string,unknown>={type:'text',text:{body:'Vendu 2 sacs de riz'}})=>JSON.stringify({
  object:'whatsapp_business_account',
  entry:[{id:'waba',changes:[{field:'messages',value:{messaging_product:'whatsapp',metadata:{phone_number_id:META_PHONE_ID},
    contacts:[{wa_id:from,profile:{name:'Awa'}}],messages:[{id,from,timestamp:String(NOW/1000),...extra}]}}]}]
});
const metaRequest=(raw:string,secret='x'.repeat(32))=>new Request('https://notify.test/v1/meta/webhook',{method:'POST',
  headers:{'content-type':'application/json','x-hub-signature-256':'sha256='+createHmac('sha256',secret).update(raw).digest('hex')},body:raw});

test('Meta inbound is verified, forwarded signed to the product, then deduplicated on message_id',async()=>{
  const {env,sqlite,close}=tenantEnv();
  try{
    await seed(env,'meta_cloud');
    const {http,calls}=fakeHttp();
    const raw=metaBody('wamid.A1');
    const first=await handleMetaWebhook(metaRequest(raw),env as never,http,NOW);
    assert.equal(first.status,200);
    assert.deepEqual(await first.json(),{accepted:true,forwarded:1,duplicate:0});
    assert.equal(calls.length,1);
    assert.equal(calls[0].url,'https://eli.test/v1/inbound');
    const headers=calls[0].init!.headers as Record<string,string>;
    const body=String(calls[0].init!.body);
    const expected='sha256='+createHmac('sha256',INBOUND_SECRET).update(headers['x-timestamp']+'.'+body).digest('hex');
    assert.equal(headers['x-signature'],expected);
    assert.equal(headers['x-request-id'],'inbound:meta_cloud:wamid.A1');
    const payload=JSON.parse(body);
    assert.equal(payload.tenant_id,'acct-1');
    assert.equal(payload.from.phone,OWNER);
    assert.equal(payload.type,'text');
    assert.equal(payload.received_at,'2026-11-16T11:00:00+01:00');
    const again=await handleMetaWebhook(metaRequest(raw),env as never,http,NOW+1000);
    assert.deepEqual(await again.json(),{accepted:true,forwarded:0,duplicate:1});
    assert.equal(calls.length,1,'a provider retry is never forwarded twice');
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_contact_windows').get()!.n,1,'the 24h window is opened');
  }finally{close();}
});

test('Meta webhook rejects a bad signature and answers the subscription challenge',async()=>{
  const {env,close}=tenantEnv({META_WEBHOOK_VERIFY_TOKEN:'v'.repeat(20)});
  try{
    const {http,calls}=fakeHttp();
    const bad=await handleMetaWebhook(metaRequest(metaBody('wamid.B'),'y'.repeat(32)),env as never,http,NOW);
    assert.equal(bad.status,401);assert.equal(calls.length,0);
    const challenge=await handleMetaWebhook(new Request('https://notify.test/v1/meta/webhook?hub.mode=subscribe&hub.verify_token='+
      'v'.repeat(20)+'&hub.challenge=abc123'),env as never,http,NOW);
    assert.equal(challenge.status,200);assert.equal(await challenge.text(),'abc123');
    const wrong=await handleMetaWebhook(new Request('https://notify.test/v1/meta/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1'),
      env as never,http,NOW);
    assert.equal(wrong.status,403);
  }finally{close();}
});

test('a failed forward is retryable: the provider retry is forwarded once accepted',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env,'meta_cloud');
    let up=false;
    const {http,calls}=fakeHttp(()=>new Response('{}',{status:up?200:503}));
    const raw=metaBody('wamid.R1');
    const failed=await handleMetaWebhook(metaRequest(raw),env as never,http,NOW);
    assert.equal(failed.status,503);
    up=true;
    const retried=await handleMetaWebhook(metaRequest(raw),env as never,http,NOW+30000);
    assert.deepEqual(await retried.json(),{accepted:true,forwarded:1,duplicate:0});
    assert.equal(calls.length,2);
  }finally{close();}
});

test('unattached senders are dropped by default without calling the product',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env,'meta_cloud');
    const {http,calls}=fakeHttp();
    const res=await handleMetaWebhook(metaRequest(metaBody('wamid.U1','237699999988')),env as never,http,NOW);
    assert.deepEqual(await res.json(),{accepted:true,forwarded:0,duplicate:0});
    assert.equal(calls.length,0);
  }finally{close();}
});

test('WAHA: only sessions attached to a product are routed; others keep the existing path',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp();
    const event=(session:string)=>({event:'message',session,payload:{id:'false_237600000012@c.us_3EB0AA1122334455',from:OWNER.slice(1)+'@c.us',
      fromMe:false,body:'Stock riz ?',timestamp:NOW/1000,hasMedia:false}});
    assert.equal(await handleWahaInbound(event('staff-session'),env as never,'https://notify.test',http,NOW),null);
    const res=await handleWahaInbound(event(WAHA_SESSION),env as never,'https://notify.test',http,NOW);
    assert.equal(res!.status,200);
    assert.equal(calls.length,1);
    const payload=JSON.parse(String(calls[0].init!.body));
    assert.equal(payload.channel,'waha');assert.equal(payload.tenant_id,'acct-1');assert.equal(payload.text,'Stock riz ?');
    const disabled=await handleWahaInbound(event(WAHA_SESSION),{...env,NOTIFY_TENANTS_ENABLED:'false'} as never,'https://notify.test',http,NOW);
    assert.equal(disabled,null,'disabled platform = historical behaviour');
  }finally{close();}
});

test('media are exposed through a signed, expiring Notify URL, never the provider URL',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env,'meta_cloud');
    const {http,calls}=fakeHttp();
    await handleMetaWebhook(metaRequest(metaBody('wamid.M1',OWNER.slice(1),{type:'image',image:{id:'4455667788',mime_type:'image/jpeg',caption:'reçu'}})),
      env as never,http,NOW);
    const payload=JSON.parse(String(calls[0].init!.body));
    assert.equal(payload.type,'image');assert.equal(payload.media_mime,'image/jpeg');
    assert.match(payload.media_url,/^https:\/\/notify\.test\/v1\/media\/[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    const token=payload.media_url.split('/v1/media/')[1];
    assert.ok(await verifyMediaToken(env as never,token,NOW+60000));
    assert.equal(await verifyMediaToken(env as never,token,NOW+2*3600000),null,'expired after the TTL');
    assert.equal(await verifyMediaToken(env as never,token.slice(0,-1)+(token.endsWith('0')?'1':'0'),NOW),null,'tampered');
    const media=fakeHttp(url=>url.includes('graph.facebook.com')
      ?Response.json({url:'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1'})
      :new Response('JPEG',{status:200,headers:{'content-length':'4'}}));
    const res=await handleMedia(new Request(payload.media_url),env as never,token,media.http,NOW+60000);
    assert.equal(res.status,200);assert.equal(res.headers.get('content-type'),'image/jpeg');assert.equal(await res.text(),'JPEG');
    assert.equal(media.calls[0].url,'https://graph.facebook.com/v21.0/4455667788');
  }finally{close();}
});

const wahaEvent=(id:string,extra:Record<string,unknown>={})=>({event:'message',session:WAHA_SESSION,payload:{id,from:OWNER.slice(1)+'@c.us',
  fromMe:false,body:'',timestamp:NOW/1000,hasMedia:true,media:{url:'http://waha:3000/api/files/s/a.jpeg',mimetype:'image/jpeg'},...extra}});
const hdChild=(parentId:string)=>({_data:{message:{
  messageContextInfo:{messageAssociation:{associationType:10,parentMessageKey:{remoteJid:OWNER.slice(1)+'@s.whatsapp.net',fromMe:false,id:parentId}}},
  associatedChildMessage:{message:{imageMessage:{mimetype:'image/jpeg',contextInfo:{pairedMediaType:4}}}}}}});

test('WAHA HD photo: the HD child shares its parent id, so only the first copy received is forwarded',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp();
    await handleWahaInbound(wahaEvent('false_237600000012@c.us_3EB0PARENT0001'),env as never,'https://notify.test',http,NOW);
    await handleWahaInbound(wahaEvent('false_237600000012@c.us_3EB0CHILD00001',hdChild('3EB0PARENT0001')),env as never,'https://notify.test',http,NOW+1000);
    assert.equal(calls.length,1,'the HD child is a duplicate of its parent');
    assert.equal(JSON.parse(String(calls[0].init!.body)).message_id,'3EB0PARENT0001');
    const other=fakeHttp();
    await handleWahaInbound(wahaEvent('false_237600000012@c.us_3EB0CHILD00002',hdChild('3EB0PARENT0002')),env as never,'https://notify.test',other.http,NOW);
    await handleWahaInbound(wahaEvent('false_237600000012@c.us_3EB0PARENT0002'),env as never,'https://notify.test',other.http,NOW+1000);
    assert.equal(other.calls.length,1,'child first: the parent is then the duplicate');
    assert.equal(JSON.parse(String(other.calls[0].init!.body)).message_id,'3EB0PARENT0002');
  }finally{close();}
});

test('WAHA quoted reply: reply_to carries the quoted provider id and its text (<=1000), absent otherwise',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp();
    const text=(id:string,extra:Record<string,unknown>)=>wahaEvent(id,{body:'Et pour le riz ?',hasMedia:false,media:null,...extra});
    await handleWahaInbound(text('false_237600000012@c.us_3EB0QUOTE00001',{replyTo:{id:'3EB02EEF0080B3AD3B5AE3',body:'x'.repeat(1500)}}),
      env as never,'https://notify.test',http,NOW);
    await handleWahaInbound(text('false_237600000012@c.us_3EB0QUOTE00002',{_data:{message:{extendedTextMessage:{text:'Et pour le riz ?',
      contextInfo:{stanzaId:'3EB0E101EB0D11223344',participant:'x@s.whatsapp.net'}}}}}),env as never,'https://notify.test',http,NOW);
    await handleWahaInbound(text('false_237600000012@c.us_3EB0QUOTE00003',{}),env as never,'https://notify.test',http,NOW);
    const [quoted,raw,plain]=calls.map(c=>JSON.parse(String(c.init!.body)));
    assert.deepEqual(quoted.reply_to,{message_id:'3EB02EEF0080B3AD3B5AE3',text:'x'.repeat(1000)});
    assert.deepEqual(raw.reply_to,{message_id:'3EB0E101EB0D11223344'},'fallback on the raw stanzaId, no quoted text');
    assert.equal('reply_to' in plain,false,'no quote, no field: existing consumers are unchanged');
  }finally{close();}
});

test('WAHA list choice: selected_row_id carries the row id and the list message id, text stays the row title',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp();
    const choice=(id:string,rowId:unknown)=>wahaEvent(id,{body:'Ventes du jour',hasMedia:false,media:null,
      _data:{message:{listResponseMessage:{title:'Ventes du jour',listType:1,singleSelectReply:{selectedRowId:rowId},
        contextInfo:{stanzaId:'3EB0A1B2C3D4E5F60718',participant:'x@s.whatsapp.net'}}}}});
    await handleWahaInbound(choice('false_237600000012@c.us_3EB0LIST000001','menu.sales'),env as never,'https://notify.test',http,NOW);
    await handleWahaInbound(choice('false_237600000012@c.us_3EB0LIST000002','bad id with spaces'),env as never,'https://notify.test',http,NOW);
    const [picked,invalid]=calls.map(c=>JSON.parse(String(c.init!.body)));
    assert.equal(picked.selected_row_id,'menu.sales');assert.equal(picked.stanza_id,'3EB0A1B2C3D4E5F60718');
    assert.equal(picked.text,'Ventes du jour','current consumers still read the row title');
    assert.equal('reply_to' in picked,false);
    assert.equal('selected_row_id' in invalid,false,'an unexpected row id is not forwarded');
    assert.equal(invalid.text,'Ventes du jour');
  }finally{close();}
});

test('Meta quoted reply: context.id (wamid, as returned on outbound sends) becomes reply_to.message_id',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env,'meta_cloud');
    const {http,calls}=fakeHttp();
    await handleMetaWebhook(metaRequest(metaBody('wamid.R1',OWNER.slice(1),{type:'text',text:{body:'Oui'},
      context:{from:'237600000000',id:'wamid.OUT1'}})),env as never,http,NOW);
    await handleMetaWebhook(metaRequest(metaBody('wamid.R2')),env as never,http,NOW);
    const [quoted,plain]=calls.map(c=>JSON.parse(String(c.init!.body)));
    assert.deepEqual(quoted.reply_to,{message_id:'wamid.OUT1'});
    assert.equal('reply_to' in plain,false);
  }finally{close();}
});
