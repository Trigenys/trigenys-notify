import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {handleTenantMessages} from '../../src/core/tenant-messages.js';
import {handleMetaWebhook} from '../../src/core/tenant-inbound.js';
import {META_PHONE_ID,NOW,OWNER,asEli,fakeHttp,req,seed,tenantEnv,registry} from '../support/tenant-fixture.js';

const send=async(env:Record<string,unknown>,body:unknown,http:typeof fetch,now=NOW,headers:Record<string,string>=asEli)=>{
  const res=await handleTenantMessages(req('/v1/messages','POST',body,headers),env as never,http,now);
  return {status:res.status,body:await res.json() as Record<string,any>};
};
const summary={name:'daily_summary',params:{shop:'Boutique Akwa',period:'16/11/2026',count:'14',total:'86 500 FCFA',top_item:'Riz 5 kg'}};

test('WAHA send is direct and an idempotency_key replay never sends twice',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp(()=>Response.json({id:'true_237600000012@c.us_ABC'}));
    const body={tenant_id:'acct-1',to:OWNER,idempotency_key:'sale-42',text:'Vente enregistrée'};
    const first=await send(env,body,http);
    assert.equal(first.status,202);assert.equal(first.body.channel,'waha');
    assert.equal(calls.length,1);
    assert.equal(calls[0].url,'https://waha.test/api/sendText');
    const replay=await send(env,body,http);
    assert.equal(replay.status,200);assert.equal(replay.body.duplicate,true);
    assert.equal(calls.length,1);
    const conflict=await send(env,{...body,text:'autre'},http);
    assert.equal(conflict.status,409);assert.equal(conflict.body.error.code,'idempotency_conflict');
  }finally{close();}
});

test('WAHA renders a template as plain text in the tenant locale',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp(()=>Response.json({id:'x'}));
    const res=await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'sum-1',template:summary},http);
    assert.equal(res.status,202);
    const sent=JSON.parse(String(calls[0].init!.body));
    assert.match(sent.text,/^Bilan Boutique Akwa — 16\/11\/2026 : 14 vente\(s\), 86 500 FCFA encaissés/);
  }finally{close();}
});

test('Meta outside the 24h window requires an approved utility template',async()=>{
  const {env,close}=tenantEnv({META_CLOUD_PHONE_NUMBER_ID:META_PHONE_ID});
  try{
    await seed(env,'meta_cloud');
    const {http,calls}=fakeHttp(()=>Response.json({messages:[{id:'wamid.OUT'}]}));
    const text=await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'m-1',text:'Bonjour'},http);
    assert.equal(text.status,422);assert.equal(text.body.error.code,'template_required');
    const unapproved=await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'m-2',template:summary},http);
    assert.equal(unapproved.status,422);assert.equal(unapproved.body.error.code,'template_not_approved');
    assert.equal(calls.length,0);
    const approved={...env,NOTIFY_META_APPROVED_TEMPLATES:'notify_daily_summary_v1:fr'};
    const ok=await send(approved,{tenant_id:'acct-1',to:OWNER,idempotency_key:'m-3',template:summary},http);
    assert.equal(ok.status,202);assert.equal(ok.body.mode,'template');
    assert.equal(calls[0].url,`https://graph.facebook.com/v21.0/${META_PHONE_ID}/messages`);
    const payload=JSON.parse(String(calls[0].init!.body));
    assert.equal(payload.type,'template');assert.equal(payload.template.name,'notify_daily_summary_v1');
    assert.equal(payload.template.language.code,'fr');
  }finally{close();}
});

test('Meta inside the 24h window sends free text',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env,'meta_cloud');
    const raw=JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:META_PHONE_ID},
      messages:[{id:'wamid.IN',from:OWNER.slice(1),timestamp:String(NOW/1000),type:'text',text:{body:'Bonjour'}}]}}]}]});
    const sig='sha256='+createHmac('sha256','x'.repeat(32)).update(raw).digest('hex');
    await handleMetaWebhook(new Request('https://notify.test/v1/meta/webhook',{method:'POST',headers:{'x-hub-signature-256':sig},body:raw}),
      env as never,fakeHttp().http,NOW);
    const {http,calls}=fakeHttp(()=>Response.json({messages:[{id:'wamid.OUT'}]}));
    const res=await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'w-1',text:'Réponse'},http,NOW+3600000);
    assert.equal(res.status,202);assert.equal(res.body.mode,'text');
    assert.equal(JSON.parse(String(calls[0].init!.body)).type,'text');
    const late=await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'w-2',text:'Trop tard'},http,NOW+25*3600000);
    assert.equal(late.body.error.code,'template_required');
  }finally{close();}
});

test('requests are validated and scoped to the caller products',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp();
    assert.equal((await send(env,{tenant_id:'acct-1',to:'0600',idempotency_key:'k',text:'x'},http)).status,400);
    assert.equal((await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'k',text:'x',extra:1},http)).status,400);
    assert.equal((await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'k',text:'x'},http,NOW,{authorization:'Bearer '+'o'.repeat(40)})).status,404);
    assert.equal((await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'k',text:'x'},http,NOW,{})).status,401);
    assert.equal(calls.length,0);
  }finally{close();}
});

const menu={title:'Menu',button:'Choisir',sections:[{title:'Boutique',rows:[
  {id:'menu.sales',title:'Ventes du jour',description:'Total et articles'},{id:'menu.stock',title:'Stock'}]}]};

test('WAHA list: sent once through /api/sendList with the row ids; a WAHA refusal is a clear list_rejected',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp(()=>Response.json({id:'true_237600000012@c.us_3EB0A1B2C3D4E5F60718'}));
    const body={tenant_id:'acct-1',to:OWNER,idempotency_key:'menu-1',text:'Que voulez-vous voir ?',list:menu};
    const sent=await send(env,body,http);
    assert.equal(sent.status,202);assert.equal(sent.body.mode,'list');
    assert.equal(sent.body.provider_message_id,'3EB0A1B2C3D4E5F60718','matches stanza_id on the choice');
    assert.equal(calls.length,1);assert.equal(calls[0].url,'https://waha.test/api/sendList');
    const payload=JSON.parse(String(calls[0].init!.body));
    assert.equal(payload.chatId,OWNER.slice(1)+'@c.us');
    assert.deepEqual(payload.message,{title:'Menu',description:'Que voulez-vous voir ?',button:'Choisir',sections:[{title:'Boutique',rows:[
      {rowId:'menu.sales',title:'Ventes du jour',description:'Total et articles'},{rowId:'menu.stock',title:'Stock',description:null}]}]});
    assert.equal((await send(env,body,http)).body.duplicate,true);assert.equal(calls.length,1);

    for(const [status,code,answered] of [[400,'list_rejected',422],[501,'list_rejected',422],[503,'provider_unavailable',503]] as const){
      const refused=fakeHttp(()=>new Response('{}',{status}));
      const r=await send(env,{...body,idempotency_key:`menu-${status}`},refused.http);
      assert.equal(r.body.error.code,code,`WAHA ${status}`);assert.equal(r.status,answered);
      assert.equal(r.body.error.provider_status,answered===422?status:undefined,'the WAHA status is kept for diagnosis');
      assert.equal(refused.calls.length,1,'never doubled as text by Notify');
    }
  }finally{close();}
});

test('list is validated and refused on Meta; requests without list are unchanged',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp();
    const base={tenant_id:'acct-1',to:OWNER,idempotency_key:'k',text:'x'};
    const rows=(n:number)=>Array.from({length:n},(_,i)=>({id:`r${i}`,title:`Ligne ${i}`}));
    for(const list of [
      {...menu,sections:[{title:'S',rows:rows(11)}]},
      {...menu,sections:[{title:'S',rows:[{id:'a',title:'x'.repeat(25)}]}]},
      {...menu,sections:[{title:'S',rows:[{id:'a',title:'A'},{id:'a',title:'B'}]}]},
      {...menu,button:'x'.repeat(21)},
      {...menu,sections:[]},
      {...menu,extra:1},
      {...menu,rows:[{id:'a',title:'A'}]},
    ])assert.equal((await send(env,{...base,list},http)).status,400,JSON.stringify(list).slice(0,80));
    const {text:_,...noText}=base;
    assert.equal((await send(env,{...noText,list:menu},http)).status,400,'the list body (text) is required');
    assert.equal(calls.length,0);
  }finally{close();}
  const meta=tenantEnv();
  try{
    await seed(meta.env,'meta_cloud');
    const {http,calls}=fakeHttp();
    const r=await send(meta.env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'m',text:'x',list:menu},http);
    assert.equal(r.status,422);assert.equal(r.body.error.code,'list_unsupported');
    assert.equal(calls.length,0);
  }finally{meta.close();}
});

test('flat rows (Eli shape): one section, emoji titles counted by character, optional description replaces text',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp(()=>Response.json({id:'true_237600000012@c.us_3EB0'}));
    const title='1. 💰 Vente du jour ok';
    assert.equal([...title].length<=24&&title.length>[...title].length,true);
    const list={title:'Menu — Boutique Centre Ville',button:'Choisir',rows:[{id:'nav:main:sale:a1b2c3',title},{id:'nav:main:stock:a1b2c3',title:'2. 📦 Stock'}]};
    const sent=await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'flat',text:'1. Vente\n2. Stock',list},http);
    assert.equal(sent.status,202);
    const m=JSON.parse(String(calls[0].init!.body)).message;
    assert.equal(m.description,'1. Vente\n2. Stock');
    assert.deepEqual(m.sections,[{title:'Menu — Boutique Centre V',rows:[
      {rowId:'nav:main:sale:a1b2c3',title,description:null},{rowId:'nav:main:stock:a1b2c3',title:'2. 📦 Stock',description:null}]}]);
    await send(env,{tenant_id:'acct-1',to:OWNER,idempotency_key:'flat-2',text:'1. Vente',list:{...list,description:'Que voulez-vous faire ?'}},http);
    assert.equal(JSON.parse(String(calls[1].init!.body)).message.description,'Que voulez-vous faire ?');
  }finally{close();}
});

test('proactive delivery requires current tenant contact and expected channel',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=fakeHttp(()=>Response.json({id:'guarded'}));
    const base={tenant_id:'acct-1',to:OWNER,idempotency_key:'proactive-1',text:'Stock bas',require_contact_channel:'waha'};
    const first=await send(env,base,http);
    assert.equal(first.status,202);
    await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'detach'});
    const detached=await send(env,{...base,idempotency_key:'proactive-2'},http);
    assert.equal(detached.status,409);
    assert.equal(detached.body.error.code,'contact_route_changed');
    assert.equal(calls.length,1);
    await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'attach'});
    const changed=await send(env,{...base,idempotency_key:'proactive-3',require_contact_channel:'meta_cloud'},http);
    assert.equal(changed.status,409);
    assert.equal(calls.length,1);
    const invalid=await send(env,{...base,idempotency_key:'proactive-4',require_contact_channel:true},http);
    assert.equal(invalid.status,400);
    assert.equal(calls.length,1);
    const replay=await send(env,base,http);
    assert.equal(replay.status,200);
    assert.equal(replay.body.duplicate,true);
    assert.equal(calls.length,1);
  }finally{close();}
});
