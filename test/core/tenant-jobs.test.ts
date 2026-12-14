import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {applyEntitlement,handleEntitlementEvent,handleTenantSchedules,materializeSummaries,runDueJobs,runTenantJobs}
  from '../../src/core/tenant-jobs.js';
import {NOW,OWNER,PRODUCT,asAdmin,asEli,fakeHttp,registry,req,seed,tenantEnv} from '../support/tenant-fixture.js';

const ENT_SECRET='w'.repeat(40);
const DAY=86400000;
const entitlement=(body:unknown,secret=ENT_SECRET,ts=Math.floor(NOW/1000))=>{
  const raw=JSON.stringify(body);
  return new Request('https://notify.test/v1/events/entitlement',{method:'POST',headers:{'content-type':'application/json',
    'x-timestamp':String(ts),'x-signature':'sha256='+createHmac('sha256',secret).update(ts+'.'+raw).digest('hex')},body:raw});
};
const schedule=(time:string|null)=>fakeHttp(url=>url.endsWith('/schedule')
  ?Response.json({summary_time:time,recipients:[OWNER]}):Response.json({ok:true}));

test('schedule sync is idempotent and the daily summary job is created once (Africa/Douala)',async()=>{
  const {env,sqlite,close}=tenantEnv();
  try{
    await seed(env);
    const {http,calls}=schedule('20:00');
    const put=()=>handleTenantSchedules(req('/v1/tenants/acct-1/schedules/shop-1','PUT',undefined,asEli),env as never,
      '/v1/tenants/acct-1/schedules/shop-1',http,NOW);
    const first=await (await put())!.json() as Record<string,unknown>;
    assert.deepEqual(first,{tenant_id:'acct-1',subject_id:'shop-1',enabled:true,summary_time:'20:00',changed:true});
    assert.equal(calls[0].url,'https://commerce.test/v1/shops/shop-1/schedule');
    assert.equal(((await (await put())!.json()) as Record<string,unknown>).changed,false);
    // 20:00 Douala = 19:00 UTC.
    assert.equal(await materializeSummaries(env as never,env.NOTIFY_DB as never,Date.parse('2026-11-16T18:59:00Z')),0);
    const due=Date.parse('2026-11-16T19:05:00Z');
    assert.equal(await materializeSummaries(env as never,env.NOTIFY_DB as never,due),1);
    assert.equal(await materializeSummaries(env as never,env.NOTIFY_DB as never,due+60000),0,'second tick creates nothing');
    const job=sqlite.prepare('SELECT job_key,due_at_ms,payload_json FROM notify_jobs').get() as Record<string,any>;
    assert.equal(job.job_key,'summary:acct-1:shop-1:day:2026-11-16');
    assert.equal(job.due_at_ms,Date.parse('2026-11-16T19:00:00Z'));
    const run=fakeHttp(()=>Response.json({accepted:true},{status:202}));
    assert.equal(await runDueJobs(env as never,env.NOTIFY_DB as never,run.http,due),1);
    assert.equal(run.calls[0].url,'https://commerce.test/v1/jobs/summary');
    assert.deepEqual(JSON.parse(String(run.calls[0].init!.body)),
      {request_id:'summary:acct-1:shop-1:day:2026-11-16',account_id:'acct-1',shop_id:'shop-1',period:'day',date:'2026-11-16'});
    assert.equal(await runDueJobs(env as never,env.NOTIFY_DB as never,run.http,due+60000),0,'done jobs never run again');
  }finally{close();}
});

test('only a shop_not_found 404 removes a schedule; a platform 404 keeps it and answers 502',async()=>{
  const {env,sqlite,close}=tenantEnv();
  try{
    await seed(env);
    const put=async(http:typeof fetch)=>{
      const res=(await handleTenantSchedules(req('/v1/tenants/acct-1/schedules/shop-1','PUT',undefined,asEli),env as never,
        '/v1/tenants/acct-1/schedules/shop-1',http,NOW))!;
      return {status:res.status,body:await res.json() as Record<string,any>};
    };
    await put(schedule('20:00').http);
    const rows=()=>(sqlite.prepare('SELECT count(*) n FROM notify_schedules').get() as {n:number}).n;
    assert.equal(rows(),1);
    const page=await put(fakeHttp(()=>new Response('<html>error code: 1042</html>',{status:404,headers:{'content-type':'text/html'}})).http);
    assert.equal(page.status,502);assert.equal(page.body.error.code,'upstream_unreadable');
    const route=await put(fakeHttp(()=>Response.json({error:{code:'not_found'}},{status:404})).http);
    assert.equal(route.status,502,'a JSON 404 with another code is not an unknown shop');
    assert.equal(rows(),1,'the schedule survives platform and routing 404s');
    const gone=await put(fakeHttp(()=>Response.json({error:{code:'shop_not_found',message:'Boutique inconnue.'}},{status:404})).http);
    assert.equal(gone.status,200);assert.equal(gone.body.removed,true);
    assert.equal(rows(),0);
  }finally{close();}
});

test('a missed slot is caught up within the window, never days later',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const {http}=schedule('20:00');
    await handleTenantSchedules(req('/v1/tenants/acct-1/schedules/shop-1','PUT',undefined,asEli),env as never,
      '/v1/tenants/acct-1/schedules/shop-1',http,NOW);
    assert.equal(await materializeSummaries(env as never,env.NOTIFY_DB as never,Date.parse('2026-11-16T23:30:00Z')),1);
    assert.equal(await materializeSummaries(env as never,env.NOTIFY_DB as never,Date.parse('2026-11-18T12:00:00Z')),0);
  }finally{close();}
});

// week/month: date = last included day of the closed period (the day before the slot), never the slot day.
async function periodicEnv(summaries:Record<string,string>,time='20:00'){
  const t=tenantEnv();
  await seed(t.env);
  await registry(t.env,'/v1/admin/products/eli-commerce','PUT',
    {...PRODUCT,settings:{...PRODUCT.settings,summaries}},asAdmin);
  await handleTenantSchedules(req('/v1/tenants/acct-1/schedules/shop-1','PUT',undefined,asEli),t.env as never,
    '/v1/tenants/acct-1/schedules/shop-1',schedule(time).http,NOW);
  const materialize=(at:string)=>materializeSummaries(t.env as never,t.env.NOTIFY_DB as never,Date.parse(at));
  const jobs=(period:string)=>t.sqlite.prepare(`SELECT job_key,payload_json FROM notify_jobs WHERE job_key LIKE ?`)
    .all(`%:${period}:%`) as {job_key:string;payload_json:string}[];
  return {...t,materialize,jobs};
}

test('weekly summary (Monday slot) covers the closed week: date is the Sunday',async()=>{
  const {env,close,materialize,jobs}=await periodicEnv({week:'08:00'});
  try{
    // Monday 2026-12-14 08:00 Douala = 07:00 UTC.
    assert.equal(await materialize('2026-12-14T07:05:00Z'),1);
    const [job]=jobs('week');
    assert.equal(job.job_key,'summary:acct-1:shop-1:week:2026-12-13');
    const run=fakeHttp(()=>Response.json({accepted:true},{status:202}));
    assert.equal(await runDueJobs(env as never,env.NOTIFY_DB as never,run.http,Date.parse('2026-12-14T07:05:00Z')),1);
    assert.deepEqual(JSON.parse(String(run.calls[0].init!.body)),{request_id:'summary:acct-1:shop-1:week:2026-12-13',
      account_id:'acct-1',shop_id:'shop-1',period:'week',date:'2026-12-13'});
  }finally{close();}
});

test('monthly summary (slot on the 1st) covers the closed month: date is its last day',async()=>{
  const {close,materialize,jobs}=await periodicEnv({month:'08:00'});
  try{
    assert.equal(await materialize('2027-01-01T07:05:00Z'),1);
    const [job]=jobs('month');
    assert.equal(job.job_key,'summary:acct-1:shop-1:month:2026-12-31');
    assert.equal(JSON.parse(job.payload_json).date,'2026-12-31');
    assert.equal(await materialize('2027-03-01T07:05:00Z'),1);
    assert.deepEqual(jobs('month').map(j=>JSON.parse(j.payload_json).date).sort(),['2026-12-31','2027-02-28']);
  }finally{close();}
});

test('a caught-up periodic slot derives its date from the slot, not from the run time',async()=>{
  // Monday 23:00 Douala = 22:00 UTC; run at Tuesday 01:30 Douala, inside the catch-up window.
  const {close,materialize,jobs}=await periodicEnv({week:'23:00'},'08:00');
  try{
    assert.equal(await materialize('2026-12-15T00:30:00Z'),1);
    assert.deepEqual(jobs('week').map(j=>j.job_key),['summary:acct-1:shop-1:week:2026-12-13']);
  }finally{close();}
});

test('replaying the same periodic slot keeps the same key and creates nothing',async()=>{
  const {close,materialize,jobs}=await periodicEnv({week:'08:00',month:'08:00'});
  try{
    // 2027-02-01 is a Monday: both slots fire.
    assert.equal(await materialize('2027-02-01T07:05:00Z'),2);
    const before=[...jobs('week'),...jobs('month')].map(j=>j.job_key).sort();
    assert.deepEqual(before,['summary:acct-1:shop-1:month:2027-01-31','summary:acct-1:shop-1:week:2027-01-31']);
    assert.equal(await materialize('2027-02-01T07:06:00Z'),0);
    assert.equal(await materialize('2027-02-01T12:00:00Z'),0,'catch-up tick of the same slot');
    assert.deepEqual([...jobs('week'),...jobs('month')].map(j=>j.job_key).sort(),before);
  }finally{close();}
});

test('entitlement: one reminder per deadline, moved deadline cancels the old one',async()=>{
  const {env,sqlite,close}=tenantEnv();
  try{
    await seed(env);
    const db=env.NOTIFY_DB as never;
    const ends=NOW+10*DAY;
    const event={account_id:'acct-1',state:'active',ends_at:new Date(ends).toISOString()};
    const first=await applyEntitlement(db,event,ends,NOW);
    assert.deepEqual(first.scheduled.sort(),[`read_only_notice:acct-1:${ends}`,`renewal_reminder:acct-1:${ends}`]);
    const again=await applyEntitlement(db,event,ends,NOW+1000);
    assert.deepEqual(again.scheduled,[]);assert.equal(again.cancelled,0);
    const reminder=sqlite.prepare(`SELECT due_at_ms FROM notify_jobs WHERE kind='renewal_reminder'`).get() as {due_at_ms:number};
    assert.equal(reminder.due_at_ms,ends-7*DAY);
    const moved=NOW+40*DAY;
    const renewed=await applyEntitlement(db,{...event,ends_at:new Date(moved).toISOString()},moved,NOW+2000);
    assert.equal(renewed.cancelled,2);
    const pending=sqlite.prepare(`SELECT job_key FROM notify_jobs WHERE state='pending' ORDER BY job_key`).all().map(r=>r.job_key);
    assert.deepEqual(pending,[`read_only_notice:acct-1:${moved}`,`renewal_reminder:acct-1:${moved}`]);
  }finally{close();}
});

test('entitlement: a late replay of an older payment keeps the current reminders (shared sequence)',async()=>{
  const {env,sqlite,close}=tenantEnv({NOTIFY_ENTITLEMENT_WEBHOOK_SECRET:ENT_SECRET});
  try{
    await seed(env);
    // Fixture copied from entitlement-service (test/fixtures/renewal-replay-sequence.json, commit 4c872b7).
    const fixture=JSON.parse(readFileSync('test/fixtures/renewal-replay-sequence.json','utf8')) as
      {current_ends_at_after_B:string;events:Record<string,unknown>[]};
    const send=async(e:Record<string,unknown>)=>{
      const res=await handleEntitlementEvent(entitlement({...e,account_id:'acct-1'}),env as never,NOW);
      assert.equal(res.status,200);return (await res.json()) as {changed:boolean;stale?:boolean};
    };
    const jobs=()=>sqlite.prepare(`SELECT job_key,state FROM notify_jobs ORDER BY job_key`).all() as {job_key:string;state:string}[];
    for(const e of fixture.events.slice(0,3))await send(e);
    const afterB=jobs();
    const b=Date.parse(fixture.current_ends_at_after_B);
    assert.deepEqual(afterB.filter(j=>j.state==='pending'&&!j.job_key.startsWith('payment_confirmation')).map(j=>j.job_key),
      [`read_only_notice:acct-1:${b}`,`renewal_reminder:acct-1:${b}`]);
    const replay=await send(fixture.events[3]);
    assert.equal(replay.changed,false);assert.equal(replay.stale,true);
    assert.deepEqual(jobs(),afterB);
    assert.deepEqual(afterB.filter(j=>j.job_key.startsWith('payment_confirmation')).map(j=>j.job_key),
      ['payment_confirmation:CP-A','payment_confirmation:CP-B']);
    // Without payment_ref (cron, adjustment) a shorter deadline still applies.
    const cut=await send({account_id:'acct-1',state:'active',ends_at:fixture.events[1].ends_at});
    assert.equal(cut.changed,true);
  }finally{close();}
});

test('entitlement webhook is HMAC-signed and the reminder carries a payment link',async()=>{
  const {env,sqlite,close}=tenantEnv({NOTIFY_ENTITLEMENT_WEBHOOK_SECRET:ENT_SECRET});
  try{
    await seed(env);
    const ends=NOW+5*DAY;
    const body={account_id:'acct-1',state:'reminder',ends_at:new Date(ends).toISOString()};
    assert.equal((await handleEntitlementEvent(entitlement(body,'z'.repeat(40)),env as never,NOW)).status,401);
    assert.equal((await handleEntitlementEvent(entitlement(body,ENT_SECRET,Math.floor(NOW/1000)-900),env as never,NOW)).status,401);
    assert.equal((await handleEntitlementEvent(entitlement({...body,account_id:'ghost'}),env as never,NOW)).status,422);
    const ok=await handleEntitlementEvent(entitlement(body),env as never,NOW);
    assert.equal(ok.status,200);
    assert.equal(((await ok.json()) as Record<string,unknown>).changed,true);
    const replay=await handleEntitlementEvent(entitlement(body),env as never,NOW+1000);
    assert.equal(((await replay.json()) as Record<string,unknown>).changed,false);
    const {http,calls}=fakeHttp(url=>url.endsWith('/v1/payment-links')
      ?Response.json({link_url:'https://pay.test/l/abc',reference:'R1',expires_at:'2026-11-30T00:00:00Z'})
      :Response.json({id:'msg'}));
    assert.equal(await runDueJobs(env as never,env.NOTIFY_DB as never,http,NOW),1,'reminder due now (J-7 already passed)');
    assert.equal(calls[0].url,'https://payments.test/v1/payment-links');
    assert.deepEqual(JSON.parse(String(calls[0].init!.body)),{request_id:`renewal_reminder:acct-1:${ends}`,account_id:'acct-1',
      plan:'monthly',months:1,amount_xaf:5000,phone:OWNER});
    const text=JSON.parse(String(calls[1].init!.body)).text as string;
    assert.match(text,/https:\/\/pay\.test\/l\/abc/);assert.match(text,/5 000 XAF/);
    const state=sqlite.prepare(`SELECT state FROM notify_jobs WHERE kind='renewal_reminder'`).get() as {state:string};
    assert.equal(state.state,'done');
    assert.equal(await runDueJobs(env as never,env.NOTIFY_DB as never,http,NOW+60000),0);
  }finally{close();}
});

test('a priced plan leaves the amount to the payment orchestrator',async()=>{
  const {env,sqlite,close}=tenantEnv({NOTIFY_ENTITLEMENT_WEBHOOK_SECRET:ENT_SECRET});
  try{
    await seed(env);
    const settings={renewal:{default_plan:'essentiel',plans:{essentiel:{months:1}}}};
    assert.equal((await registry(env,'/v1/admin/products/eli-commerce','PUT',{...PRODUCT,settings},asAdmin)).status,200);
    const ends=NOW+5*DAY;
    assert.equal((await handleEntitlementEvent(entitlement({account_id:'acct-1',state:'reminder',ends_at:new Date(ends).toISOString()}),env as never,NOW)).status,200);
    const {http,calls}=fakeHttp(url=>url.endsWith('/v1/payment-links')
      ?Response.json({link_url:'https://pay.test/l/x',reference:'R2',expires_at:'2026-11-30T00:00:00Z',amount_xaf:1500})
      :Response.json({id:'msg'}));
    assert.equal(await runDueJobs(env as never,env.NOTIFY_DB as never,http,NOW),1);
    const sent=JSON.parse(String(calls[0].init!.body));
    assert.equal('amount_xaf' in sent,false,'no amount sent: the orchestrator computes it');
    assert.equal(sent.plan,'essentiel');assert.equal(sent.months,1);
    assert.match(JSON.parse(String(calls[1].init!.body)).text as string,/1 500 XAF/);
    const {http:mute}=fakeHttp(url=>url.endsWith('/v1/payment-links')?Response.json({link_url:'https://pay.test/l/y'}):Response.json({id:'msg'}));
    const later=ends+40*DAY;
    assert.equal((await handleEntitlementEvent(entitlement({account_id:'acct-1',state:'reminder',ends_at:new Date(later).toISOString()},
      ENT_SECRET,Math.floor((later-5*DAY)/1000)),env as never,later-5*DAY)).status,200);
    await runDueJobs(env as never,env.NOTIFY_DB as never,mute,later-5*DAY);
    const row=sqlite.prepare(`SELECT state,last_error FROM notify_jobs WHERE job_key=?`).get(`renewal_reminder:acct-1:${later}`) as {state:string;last_error:string};
    assert.deepEqual({...row},{state:'failed',last_error:'payments_amount_missing'},'no amount anywhere: fail loudly, never send a blank price');
  }finally{close();}
});

test('cron entry point is a strict no-op when the platform is disabled',async()=>{
  const {env,close}=tenantEnv({NOTIFY_TENANTS_ENABLED:'false'});
  try{
    const {http,calls}=fakeHttp();
    assert.deepEqual(await runTenantJobs(env as never,http,NOW),{created:0,ran:0});
    assert.equal(calls.length,0);
  }finally{close();}
});

test('payment confirmation: one message per payment reference, with the amount actually paid',async()=>{
  const {env,sqlite,close}=tenantEnv({NOTIFY_ENTITLEMENT_WEBHOOK_SECRET:ENT_SECRET});
  try{
    await seed(env);
    const ends=NOW+31*DAY;
    const body={account_id:'acct-1',state:'active',ends_at:new Date(ends).toISOString(),plan:'pro',months:1,payment_ref:'PAY-AB12CD'};
    assert.equal((await handleEntitlementEvent(entitlement({...body,payment_ref:'bad ref'}),env as never,NOW)).status,400);
    const first=await (await handleEntitlementEvent(entitlement(body),env as never,NOW)).json() as {scheduled:string[];changed:boolean};
    assert.ok(first.scheduled.includes('payment_confirmation:PAY-AB12CD'));assert.equal(first.changed,true);
    const replay=await (await handleEntitlementEvent(entitlement(body),env as never,NOW+1000)).json() as {changed:boolean};
    assert.equal(replay.changed,false,'a replayed event never schedules a second confirmation');
    let status='pending';
    const {http,calls}=fakeHttp(url=>url.includes('/v1/payments/')
      ?Response.json({request_id:'r',reference:'PAY-AB12CD',link_url:'https://pay.test/l/x',amount_xaf:7500,expires_at:'2026-11-18T00:00:00Z',status})
      :url.endsWith('/v1/payment-links')?Response.json({link_url:'https://pay.test/l/y',amount_xaf:7500}):Response.json({id:'msg'}));
    const job=()=>sqlite.prepare(`SELECT state,last_error FROM notify_jobs WHERE job_key='payment_confirmation:PAY-AB12CD'`).get() as {state:string;last_error:string|null};
    await runDueJobs(env as never,env.NOTIFY_DB as never,http,NOW);
    assert.deepEqual({...job()},{state:'pending',last_error:'payment_pending'},'not paid yet: retried, nothing sent');
    assert.equal(calls.filter(c=>!c.url.includes('/v1/payments/')).length,0);
    status='paid';
    await runDueJobs(env as never,env.NOTIFY_DB as never,http,NOW+DAY);
    const get=calls.filter(c=>c.url.includes('/v1/payments/')).at(-1)!;
    assert.equal(get.url,'https://payments.test/v1/payments/PAY-AB12CD');assert.equal(get.init!.method,'GET');
    const text=JSON.parse(String(calls.at(-1)!.init!.body)).text as string;
    assert.match(text,/7 500 XAF/);assert.match(text,/PAY-AB12CD/);
    assert.match(text,new RegExp(new Date(ends).toISOString().slice(0,4)));
    assert.equal(job().state,'done');
    const sends=calls.filter(c=>!c.url.includes('/v1/payments/')).length;
    await handleEntitlementEvent(entitlement(body),env as never,NOW+2*DAY);
    await runDueJobs(env as never,env.NOTIFY_DB as never,http,NOW+3*DAY);
    assert.equal(calls.filter(c=>!c.url.includes('/v1/payments/')).length,sends,'done stays done: no second confirmation');
  }finally{close();}
});

test('payment confirmation fails loudly on an unknown or unpaid reference',async()=>{
  const {env,sqlite,close}=tenantEnv({NOTIFY_ENTITLEMENT_WEBHOOK_SECRET:ENT_SECRET});
  try{
    await seed(env);
    const ends=new Date(NOW+31*DAY).toISOString();
    for(const ref of ['UNKNOWN','FAILED'])
      assert.equal((await handleEntitlementEvent(entitlement({account_id:'acct-1',state:'active',ends_at:ends,payment_ref:ref}),env as never,NOW)).status,200);
    const {http,calls}=fakeHttp(url=>url.endsWith('/UNKNOWN')?Response.json({error:{code:'unknown_reference'}},{status:404})
      :url.endsWith('/FAILED')?Response.json({reference:'FAILED',amount_xaf:5000,status:'failed'}):Response.json({id:'msg'}));
    await runDueJobs(env as never,env.NOTIFY_DB as never,http,NOW);
    const rows=sqlite.prepare(`SELECT job_key,state,last_error FROM notify_jobs WHERE kind='payment_confirmation' ORDER BY job_key`).all();
    assert.deepEqual(rows.map(r=>({...r})),[
      {job_key:'payment_confirmation:FAILED',state:'failed',last_error:'payment_failed'},
      {job_key:'payment_confirmation:UNKNOWN',state:'failed',last_error:'payments_http_404'}]);
    assert.equal(calls.filter(c=>!c.url.includes('/v1/payments/')).length,0,'nothing sent');
  }finally{close();}
});
