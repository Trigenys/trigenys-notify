import test from 'node:test';
import assert from 'node:assert/strict';
import {catchUpInbound} from '../../src/core/tenant-catchup.js';
import {handleWahaInbound} from '../../src/core/tenant-inbound.js';
import {handleTenantRegistry,type CatchUp} from '../../src/core/tenant-registry.js';
import {NOW,OWNER,WAHA_SESSION,asEli,fakeHttp,registry,req,seed,tenantEnv} from '../support/tenant-fixture.js';

const ORIGIN='https://notify.test';
const OTHER='+237600000034';
const sec=(msAgo:number)=>Math.floor((NOW-msAgo)/1000);
const item=(key:string,msAgo:number,extra:Record<string,unknown>={})=>({id:`false_99887766@lid_${key}`,timestamp:sec(msAgo),
  from:'99887766@lid',fromMe:false,body:'msg '+key,hasMedia:false,...extra});
const json=(v:unknown,status=200)=>new Response(JSON.stringify(v),{status,headers:{'content-type':'application/json'}});
const forwards=(calls:{url:string;init:RequestInit|undefined}[])=>calls.filter(c=>c.url.startsWith('https://eli.test/'))
  .map(c=>JSON.parse(String(c.init!.body)) as Record<string,any>);
/** WAHA history (`history` per number digits), chats overview, then the product inbound. */
function waha(history:Record<string,unknown[]>,overview:unknown[]=[],inbound:()=>Response=()=>json({ok:true})){
  return fakeHttp(url=>{
    const u=new URL(url);
    const h=/^\/api\/[^/]+\/chats\/(\d+)@c\.us\/messages$/.exec(u.pathname);
    if(h)return json(history[h[1]]??[]);
    if(u.pathname.endsWith('/chats/overview'))return json(overview);
    return inbound();
  });
}
async function attach(env:Record<string,unknown>,phone:string,action='attach'){
  const seen:CatchUp[]=[];
  const r=await handleTenantRegistry(req('/v1/tenants/acct-1/contacts','POST',{phone,action},asEli),env as never,'/v1/tenants/acct-1/contacts',c=>seen.push(c));
  return {status:r!.status,body:await r!.json() as Record<string,unknown>,seen};
}
async function putTenant(env:Record<string,unknown>,enabled:boolean,query=''){
  const seen:CatchUp[]=[];
  const r=await handleTenantRegistry(req('/v1/tenants/acct-1'+query,'PUT',{product:'eli-commerce',channel:'waha',enabled},asEli),
    env as never,'/v1/tenants/acct-1',c=>seen.push(c));
  return {status:r!.status,body:await r!.json() as Record<string,unknown>,seen};
}

test('catch-up forwards the last 24 h, oldest first, at most 10, never the operator\'s own messages',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const recent=Array.from({length:12},(_,i)=>item('3EB0RECENT'+String(i).padStart(4,'0'),(12-i)*60_000));
    const history=[...recent,item('3EB0OLD00000001',25*3600_000),item('3EB0MINE0000001',1000,{fromMe:true})];
    const {http,calls}=waha({[OWNER.slice(1)]:history});
    const r=await catchUpInbound(env as never,{tenantId:'acct-1',phone:OWNER},ORIGIN,http,NOW);
    assert.deepEqual(r,{forwarded:10,duplicate:0,dropped:0,retry:0});
    const sent=forwards(calls);
    assert.deepEqual(sent.map(m=>m.message_id),recent.slice(2).map(m=>m.id.split('_').pop()),'the 10 newest, oldest first');
    assert.ok(sent.every(m=>m.tenant_id==='acct-1'&&m.from.phone===OWNER));
    const get=calls.find(c=>c.url.includes('/messages'))!;
    assert.equal(get.init!.redirect,'manual');
    const q=new URL(get.url).searchParams;
    assert.equal(q.get('limit'),'10');
    assert.equal(q.get('filter.fromMe'),'false');
    assert.equal(q.get('filter.timestamp.gte'),String(sec(24*3600_000)));
  }finally{close();}
});

test('catch-up is idempotent: a second run and a message already forwarded live are never sent again',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const live=item('3EB0LIVE0000001',5*60_000,{from:OWNER.slice(1)+'@c.us'});
    const {http,calls}=waha({[OWNER.slice(1)]:[live,item('3EB0MISSED00001',60_000)]});
    await handleWahaInbound({event:'message',session:WAHA_SESSION,payload:live},env as never,ORIGIN,http,NOW);
    assert.equal(forwards(calls).length,1);
    assert.deepEqual(await catchUpInbound(env as never,{tenantId:'acct-1',phone:OWNER},ORIGIN,http,NOW),{forwarded:1,duplicate:1,dropped:0,retry:0});
    assert.deepEqual(await catchUpInbound(env as never,{tenantId:'acct-1',phone:OWNER},ORIGIN,http,NOW+1000),{forwarded:0,duplicate:2,dropped:0,retry:0});
    assert.equal(forwards(calls).length,2);
  }finally{close();}
});

test('a message dropped while the number was unattached is forwarded once after the attach',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const missed=item('3EB0UNROUTED001',10*60_000,{from:OTHER.slice(1)+'@c.us'});
    const {http,calls}=waha({[OTHER.slice(1)]:[missed]});
    await handleWahaInbound({event:'message',session:WAHA_SESSION,payload:missed},env as never,ORIGIN,http,NOW);
    assert.equal(forwards(calls).length,0,'unattached: dropped live, no claim row');
    const a=await attach(env,OTHER);
    assert.equal(a.status,200);
    assert.deepEqual(a.seen,[{tenantId:'acct-1',phone:OTHER}]);
    assert.equal('catchUp' in a.body,false,'never in the response');
    const r=await catchUpInbound(env as never,a.seen[0],ORIGIN,http,NOW);
    assert.equal(r.forwarded,1);
    assert.equal(forwards(calls)[0].from.phone,OTHER);
    assert.deepEqual((await attach(env,OTHER)).seen,[],'a repeated attach changes nothing and triggers nothing');
    assert.deepEqual((await attach(env,OTHER,'detach')).seen,[]);
  }finally{close();}
});

test('a disabled tenant is never caught up and attaching to it triggers nothing',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    assert.equal((await putTenant(env,false)).status,200);
    assert.deepEqual((await attach(env,OTHER)).seen,[]);
    const {http,calls}=waha({[OWNER.slice(1)]:[item('3EB0DISABLED001',60_000)]});
    assert.deepEqual(await catchUpInbound(env as never,{tenantId:'acct-1',phone:OWNER},ORIGIN,http,NOW),{forwarded:0,duplicate:0,dropped:0,retry:0});
    assert.equal(calls.length,0);
    assert.equal((await catchUpInbound({...env,NOTIFY_TENANTS_ENABLED:'false'} as never,{tenantId:'acct-1'},ORIGIN,http,NOW)).forwarded,0);
  }finally{close();}
});

test('product down: the run stops at the first failure and the next run resumes it',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    let up=false;
    const {http,calls}=waha({[OWNER.slice(1)]:[item('3EB0FIRST000001',120_000),item('3EB0SECOND00001',60_000)]},[],
      ()=>up?json({ok:true}):json({error:'down'},503));
    assert.deepEqual(await catchUpInbound(env as never,{tenantId:'acct-1',phone:OWNER},ORIGIN,http,NOW),{forwarded:0,duplicate:0,dropped:0,retry:1});
    assert.equal(forwards(calls).length,1,'stops after the first failure');
    up=true;
    assert.deepEqual(await catchUpInbound(env as never,{tenantId:'acct-1',phone:OWNER},ORIGIN,http,NOW+1000),{forwarded:2,duplicate:0,dropped:0,retry:0});
  }finally{close();}
});

test('WAHA unavailable, redirecting or failing: nothing is forwarded and nothing throws',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    for(const response of [()=>json({},500),()=>new Response(null,{status:302,headers:{location:'https://elsewhere.test/'}}),
      ()=>{throw new Error('network');},()=>json({not:'an array'})]){
      const {http,calls}=fakeHttp(url=>url.includes('/chats/')?response():json({ok:true}));
      assert.deepEqual(await catchUpInbound(env as never,{tenantId:'acct-1',phone:OWNER},ORIGIN,http,NOW),{forwarded:0,duplicate:0,dropped:0,retry:0});
      assert.equal(forwards(calls).length,0);
    }
  }finally{close();}
});

test('re-enabling a tenant catches up only its attached numbers with a recent chat',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    assert.deepEqual((await putTenant(env,false)).seen,[]);
    assert.deepEqual((await putTenant(env,true,'?dry_run=1')).seen,[],'a dry run triggers nothing');
    const enable=await putTenant(env,true);
    assert.deepEqual(enable.seen,[{tenantId:'acct-1'}]);
    assert.equal('catchUp' in enable.body,false);
    assert.deepEqual((await putTenant(env,true)).seen,[],'already enabled');
    const overview=[{id:OWNER.slice(1)+'@c.us',lastMessage:{timestamp:sec(60_000)}},
      {id:OTHER.slice(1)+'@c.us',lastMessage:{timestamp:sec(60_000)}},
      {id:'120363000000000000@g.us',lastMessage:{timestamp:sec(60_000)}}];
    const {http,calls}=waha({[OWNER.slice(1)]:[item('3EB0REENABLE001',30_000)],[OTHER.slice(1)]:[item('3EB0NOTMINE0001',30_000)]},overview);
    assert.equal((await catchUpInbound(env as never,enable.seen[0],ORIGIN,http,NOW)).forwarded,1);
    assert.deepEqual(forwards(calls).map(m=>m.from.phone),[OWNER]);
    assert.equal(calls.filter(c=>c.url.includes(OTHER.slice(1)+'@c.us/messages')).length,0,'an unattached number is never read');
  }finally{close();}
});
