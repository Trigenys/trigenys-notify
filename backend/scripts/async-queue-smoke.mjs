import {migrationStatements} from './migration-statements.mjs';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {readFile,readdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';

// Isolated workerd broker and D1; all credentials and destinations are synthetic.
const key='I'.repeat(48),quietKey='Q'.repeat(48);
const names={critical:'notify-async-critical-staging',transactional:'notify-async-transactional-staging',bulk:'notify-async-bulk-staging'};
const producers=Object.fromEntries(Object.entries(names).map(([p,queueName])=>['NOTIFY_ASYNC_'+p.toUpperCase(),{queueName}]));
const consumers=Object.fromEntries(Object.values(names).map(queue=>[queue,{maxBatchSize:5,maxBatchTimeout:1,maxRetries:0,deadLetterQueue:queue+'-dlq'}]));
const received=[],outboundDiagnostics=[];
const modules=[{type:'ESModule',path:resolve('.wrangler-dry-run/index.js')},
  ...(await readdir('.wrangler-dry-run')).filter(f=>f.endsWith('.html')).map(f=>({type:'Text',path:resolve('.wrangler-dry-run',f)}))];
const mf=new Miniflare(convertV4MiniflareOptions({
  modulesRoot:resolve('.wrangler-dry-run'),modules,
  compatibilityDate:'2026-10-20',compatibilityFlags:['nodejs_compat'],
  d1Databases:{NOTIFY_DB:'async-smoke'},
  queueProducers:producers,queueConsumers:consumers,
  bindings:{
    NOTIFY_ASYNC_ENABLED:'true',NOTIFY_ASYNC_QUEUE_ENV:'staging',NOTIFY_ASYNC_TELEGRAM_PROJECTS_JSON:JSON.stringify({fixture:true,'fixture-quiet-a':true}),
    NOTIFY_ASYNC_KEYRING_JSON:JSON.stringify({active:'test',encryption:{test:Buffer.alloc(32,1).toString('base64')},fingerprint:Buffer.alloc(32,2).toString('base64')}),
    TELEGRAM_DISPATCH_ENABLED:'true',TELEGRAM_FIXTURE_INGEST_KEY:key,TELEGRAM_FIXTURE_QUIET_A_INGEST_KEY:quietKey,
    TELEGRAM_FIXTURE_BOT_TOKEN:'123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
    TELEGRAM_PROJECTS_JSON:JSON.stringify({fixture:{enabled:true,botTokenSecret:'TELEGRAM_FIXTURE_BOT_TOKEN',
      callbackPrefixes:['test:ack'],limits:{perHour:60,perRecipientPerHour:10}},'fixture-quiet-a':{enabled:true,botTokenSecret:'TELEGRAM_FIXTURE_BOT_TOKEN',callbackPrefixes:['test:ack'],limits:{perHour:60,perRecipientPerHour:10}}})
  },
  outboundService:async(request)=>{
    const url=new URL(request.url);
    // Capture synthetic fixture routing for assertions outside the adapter's catch boundary.
    const body=await request.json();
    outboundDiagnostics.push({host:url.hostname,pathMatches:decodeURIComponent(url.pathname)==='/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef/sendMessage',method:request.method});
    received.push(body);
    if(!outboundDiagnostics.at(-1).pathMatches||request.method!=='POST')return Response.json({ok:false},{status:400});
    if(body.text==='fixture ambiguous')return Response.json({ok:false},{status:502});
    return Response.json({ok:true,result:{message_id:42}});
  }
}));
try{
  const db=await mf.getD1Database('NOTIFY_DB');
  for(const file of (await readdir('migrations')).filter(f=>f.endsWith('.sql')).sort()){
    const statements=migrationStatements(await readFile('migrations/'+file,'utf8'));
    await db.batch(statements.map(s=>db.prepare(s)));
  }
  const event=(id,text)=>({version:1,project:'fixture',id,occurredAt:new Date().toISOString(),
    expiresAt:new Date(Date.now()+300000).toISOString(),recipient:'123456789',
    message:{text,buttons:[[{text:'OK',callback_data:'test:ack'}]]}});
  const base='http://localhost/v2/dispatch/fixture/telegram';
  const post=(e,auth=key)=>mf.dispatchFetch(base,{method:'POST',headers:{'x-notify-auth':auth,'content-type':'application/json'},body:JSON.stringify(e)});
  const status=async(id)=>{
    const r=await mf.dispatchFetch(base+'/'+id,{headers:{'x-notify-auth':key}});
    assert.equal(r.status,200);return r.json();
  };
  async function waitState(id,expected){
    const end=Date.now()+15000;let current;
    do{current=await status(id);if(current.state===expected)return current;
      if(['accepted','uncertain','dead','expired'].includes(current.state))break;
      await sleep(100);}while(Date.now()<end);
    if(current?.state!==expected){
      const receipt=await db.prepare('SELECT state,attempts FROM notify_telegram_deliveries WHERE project=?1 AND event_id=?2').bind('fixture',id).first();
      console.error('Synthetic queue diagnostics',JSON.stringify({state:current?.state,receipt,outboundDiagnostics,receivedCount:received.length}));
    }
    assert.equal(current?.state,expected,'broker did not settle job');
  }
  const good=event('a'.repeat(64),'fixture success');
  assert.equal((await post(good,'wrong')).status,401);
  const intake=await post(good);
  assert.equal(intake.status,202,await intake.clone().text());
  assert.equal((await intake.json()).acceptance,'durable_intake');
  await waitState(good.id,'accepted');
  const producer=await mf.getQueueProducer('NOTIFY_ASYNC_TRANSACTIONAL');
  const ref={project:'fixture',channel:'telegram',eventId:good.id,priority:'transactional'};
  await producer.send(ref);await producer.send(ref);
  assert.equal((await post(good)).status,202);
  const bad=event('b'.repeat(64),'fixture ambiguous');
  assert.equal((await post(bad)).status,202);
  await waitState(bad.id,'uncertain');
  await producer.send({...ref,eventId:bad.id});
  await sleep(2200);
  assert.equal(received.filter(x=>x.text==='fixture success').length,1);
  assert.equal(received.filter(x=>x.text==='fixture ambiguous').length,1);
  assert.deepEqual(received[0].reply_markup.inline_keyboard,good.message.buttons);
  assert.ok(outboundDiagnostics.every(x=>x.host==='api.telegram.org'&&x.pathMatches&&x.method==='POST'));
  const rows=await db.prepare("SELECT state,sealed_payload FROM notify_async_jobs ORDER BY event_id").all();
  assert.deepEqual(rows.results.map(x=>[x.state,x.sealed_payload]),[['accepted',null],['uncertain',null]]);
  // Qualify archive triggers and legacy/v2 fences under actual workerd D1.
  const old=Date.now()-31*86400000;
  await db.batch([
    db.prepare("UPDATE notify_async_jobs SET created_at_ms=?1,expires_at_ms=?2,updated_at_ms=?2 WHERE project='fixture' AND event_id=?3").bind(old-1000,old,good.id),
    db.prepare("DELETE FROM notify_telegram_deliveries WHERE project='fixture' AND event_id=?1").bind(good.id),
    db.prepare("DELETE FROM notify_async_jobs WHERE project='fixture' AND event_id=?1 AND state='accepted'").bind(good.id)
  ]);
  const archived=await status(good.id);
  assert.equal(archived.archived,true);assert.equal(archived.state,'accepted');
  const refreshed=event(good.id,'fixture success');
  assert.equal((await post(refreshed)).status,409);
  const legacy=await mf.dispatchFetch('http://localhost/v1/dispatch/fixture/telegram',{method:'POST',headers:{'x-notify-auth':key,'content-type':'application/json'},body:JSON.stringify(refreshed)});
  assert.equal(legacy.status,409);
  assert.equal(received.length,2);
  await assert.rejects(db.prepare("DELETE FROM notify_async_jobs WHERE project='fixture' AND event_id=?1").bind(bad.id).run(),/PROTECTED_ASYNC_JOB/);
  // Real routed v2 requests, distinct credentials, shared event identity.
  const quietBase='http://localhost/v2/dispatch/fixture-quiet-a/telegram',sharedId='c'.repeat(64);
  const primary=event(sharedId,'fixture tenant primary'),quiet={...primary,project:'fixture-quiet-a',message:{...primary.message,text:'fixture tenant quiet'}};
  const submitQuiet=(body,auth=quietKey)=>mf.dispatchFetch(quietBase,{method:'POST',headers:{'x-notify-auth':auth,'content-type':'application/json'},body:JSON.stringify(body)});
  const quietStatus=(auth=quietKey)=>mf.dispatchFetch(quietBase+'/'+sharedId,{headers:{'x-notify-auth':auth}});
  assert.equal((await submitQuiet(quiet,key)).status,401);
  assert.equal((await submitQuiet(primary)).status,400);
  assert.equal((await post(primary)).status,202);
  assert.equal((await quietStatus()).status,404);
  assert.equal((await submitQuiet(quiet)).status,202);
  assert.equal((await quietStatus(key)).status,401);
  assert.equal((await mf.dispatchFetch(base+'/'+sharedId,{headers:{'x-notify-auth':quietKey}})).status,401);
  await waitState(sharedId,'accepted');
  const quietDeadline=Date.now()+15000;
  let quietState;
  do{const response=await quietStatus();assert.equal(response.status,200);quietState=await response.json();if(quietState.state==='accepted')break;await sleep(100);}while(Date.now()<quietDeadline);
  assert.equal(quietState.state,'accepted');
  assert.equal((await post(primary)).status,202);
  assert.equal((await submitQuiet(quiet)).status,202);
  await producer.send({...ref,eventId:sharedId});await producer.send({...ref,project:'fixture-quiet-a',eventId:sharedId});
  await sleep(2200);
  assert.equal(received.filter(x=>x.text==='fixture tenant primary').length,1);
  assert.equal(received.filter(x=>x.text==='fixture tenant quiet').length,1);
  const sharedRows=(await db.prepare("SELECT project,state,attempts,sealed_payload FROM notify_async_jobs WHERE event_id=?1 ORDER BY project").bind(sharedId).all()).results;
  assert.deepEqual(sharedRows.map(x=>[x.project,x.state,x.attempts,x.sealed_payload]),[['fixture','accepted',1,null],['fixture-quiet-a','accepted',1,null]]);
  console.log('Authenticated multi-tenant v2 smoke passed: distinct keys, cross-tenant denial, shared event ID, duplicate replay fenced, two synthetic provider calls.');
  console.log('Async broker + D1 smoke passed: authenticated intake, queue consumption, callbacks, duplicate suppression and ambiguous outcome; zero real sends.');
}finally{await mf.dispose();}


// Exercise the exact isolated staging scheduled handler through workerd, not
// a direct pump call. No public route, actual Cloudflare cron or provider.
const {build}=await import('esbuild');
const bundle=await build({entryPoints:['src/async-staging.ts'],bundle:true,
  platform:'neutral',format:'esm',write:false});
assert.equal(bundle.outputFiles.length,1);
// Exercise the inactive handler directly using its actual bundled code.
const stagingHandler=(await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;
const originalWarn=console.warn;
try{
 const logs=[];console.warn=(...args)=>logs.push(args);
 for(const [value,reason] of [['false','disabled'],['until:'+(Date.now()-1000),'expired'],['until:bad','invalid_window']]){
   let retry=null;
   await stagingHandler.queue({queue:names.critical,messages:[{body:'fixture-not-logged'}],retryAll:options=>{retry=options;}},{NOTIFY_ASYNC_STAGING_ENABLED:value});
   assert.deepEqual(retry,{delaySeconds:60});
   assert.deepEqual(logs.at(-1),['notify.async_staging_inactive',{queue:names.critical,batchSize:1,reason,retryDelaySeconds:60}]);
 }
 assert.ok(!JSON.stringify(logs).includes('fixture-not-logged'));
}finally{console.warn=originalWarn;}

// Assert invocation-level evidence from the exact bundled handler. Use
// intentionally failing D1 and non-network queue doubles; the separate
// workerd tests below qualify actual native scheduled execution.
const originalInfo=console.info;
try{
 const ticks=[];console.info=(message,fields)=>{if(message==='notify.async_pump_tick')ticks.push(fields);};
 const scheduledTime=Date.now(),event={scheduledTime,cron:'* * * * *'};
 await stagingHandler.scheduled(event,{NOTIFY_ASYNC_STAGING_ENABLED:'false'});
 assert.equal(ticks.length,1);assert.equal(ticks[0].phase,'skipped');assert.equal(ticks[0].scheduledAt,scheduledTime);
 const badDb={prepare(){throw Error('fixture-sensitive-raw-error');}};
 const queue={async send(){throw Error('unexpected send');}};
 await assert.rejects(stagingHandler.scheduled(event,{NOTIFY_ASYNC_STAGING_ENABLED:'until:'+(Date.now()+60000),
   NOTIFY_DB:badDb,NOTIFY_ASYNC_CRITICAL:queue,NOTIFY_ASYNC_TRANSACTIONAL:queue,NOTIFY_ASYNC_BULK:queue}),/STAGING_ASYNC_PUMP_FAILED/);
 assert.equal(ticks.length,3);assert.equal(ticks[1].phase,'started');assert.equal(ticks[2].phase,'finished');
 assert.equal(ticks[2].outcome,'failed');assert.equal(ticks[1].tickId,ticks[2].tickId);
 assert.notEqual(ticks[0].tickId,ticks[1].tickId);assert.ok(ticks[2].elapsedMs>=0);
 assert.ok(!JSON.stringify(ticks).includes('fixture-sensitive-raw-error'));
 console.log('Scheduler invocation evidence smoke passed: distinct IDs, skipped and failed ticks, no raw error.');
}finally{console.info=originalInfo;}

const scheduler=new Miniflare(convertV4MiniflareOptions({
  modules:true,script:bundle.outputFiles[0].text,
  compatibilityDate:'2026-10-20',compatibilityFlags:['nodejs_compat'],
  d1Databases:{NOTIFY_DB:'async-scheduler-smoke'},
  queueProducers:producers,queueConsumers:consumers,
  bindings:{NOTIFY_ASYNC_STAGING_ENABLED:'until:'+(Date.now()+30*60*1000)},
  outboundService:async()=>{throw Error('UNEXPECTED_PROVIDER_CALL');}
}));
try{
  const db=await scheduler.getD1Database('NOTIFY_DB');
  for(const file of (await readdir('migrations')).filter(f=>f.endsWith('.sql')).sort()){
    await db.batch(migrationStatements(await readFile('migrations/'+file,'utf8')).map(s=>db.prepare(s)));
  }
  const now=Date.now();
  // Only synthetic data; the isolated executor intentionally ignores the
  // contents. The SQL constraints still enforce payload lifetime.
  const fixtures=[
    {id:'1'.repeat(64),lane:'critical',state:'pending',expires:now+300000,attempts:0},
    {id:'2'.repeat(64),lane:'transactional',state:'pending',expires:now+300000,attempts:0},
    {id:'3'.repeat(64),lane:'bulk',state:'pending',expires:now+300000,attempts:0},
    {id:'4'.repeat(64),lane:'critical',state:'pending',expires:now-1000,attempts:0},
    {id:'5'.repeat(64),lane:'critical',state:'sending',expires:now+300000,attempts:1}
  ];
  for(const f of fixtures){
    await db.prepare(`INSERT INTO notify_async_jobs
      (project,channel,event_id,priority,payload_hash,sealed_payload,state,attempts,created_at_ms,expires_at_ms,
       due_at_ms,publish_after_ms,delivery_token,delivery_deadline_ms,updated_at_ms)
      VALUES ('fixture','telegram',?1,?2,?3,?4,?5,?6,?7,?8,?7,?7,?9,?10,?7)`)
      .bind(f.id,f.lane,'a'.repeat(64),'v1.test.AAAA.AAAA',f.state,f.attempts,
        now-10000,f.expires,f.state==='sending'?'abandoned-test-claim':null,
        f.state==='sending'?now-1000:null).run();
  }
  const rows=()=>db.prepare('SELECT event_id,state,attempts,sealed_payload,delivery_token FROM notify_async_jobs ORDER BY event_id').all();
  const before=(await rows()).results;
  assert.equal(before.filter(x=>x.state==='pending').length,4);
  assert.equal(before.filter(x=>x.state==='sending').length,1);
  // No producer.send(), dispatchAsyncTelegram() or direct pump invocation.
  const worker=await scheduler.getWorker();
  const run=async()=>{
    const result=await worker.scheduled({cron:'* * * * *'});
    assert.equal(result.outcome,'ok');
  };
  await run();
  const deadline=Date.now()+20000;
  let observed;
  do{
    observed=(await rows()).results;
    if(observed.every(x=>['accepted','expired','uncertain'].includes(x.state)))break;
    await sleep(100);
  }while(Date.now()<deadline);
  assert.deepEqual(observed.map(x=>[x.state,x.attempts,x.sealed_payload,x.delivery_token]),[
    ['accepted',1,null,null],['accepted',1,null,null],['accepted',1,null,null],
    ['expired',0,null,null],['uncertain',1,null,null]
  ]);
  await run();
  await sleep(1200);
  assert.deepEqual((await rows()).results,observed,'second scheduled invocation must not replay terminal jobs');
  console.log('Scheduled recovery smoke passed: real workerd handler, missing publications recovered in all three lanes, expired job scrubbed, stale claim fenced, repeated tick safe.');
  // Accelerated six-wave endurance on the same real workerd staging executor.
  // This is not remote timing or a native DLQ metric qualification.
  const {runEndurance,LANES}=await import('./async-endurance.mjs');
  const ports=Object.fromEntries(await Promise.all(LANES.map(async p=>[p,await scheduler.getQueueProducer('NOTIFY_ASYNC_'+p.toUpperCase())])));
  const active=async()=>Number((await db.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE state IN ('pending','sending')").first()).n);
  const ready=async()=>{assert.equal(await active(),0);};
  // Exercise consumer-side reconciliation through the actual local broker,
  // independently of the scheduled pump. Both fixtures are synthetic.
  const staleId='d'.repeat(64),dueId='e'.repeat(64),reconcileAt=Date.now();
  await db.batch([staleId,dueId].map((id,i)=>db.prepare(`INSERT INTO notify_async_jobs
    (project,channel,event_id,priority,payload_hash,sealed_payload,state,attempts,created_at_ms,expires_at_ms,
     due_at_ms,publish_after_ms,delivery_token,delivery_deadline_ms,updated_at_ms)
    VALUES('fixture','telegram',?1,'bulk',?1,'v1.test.AAAA.AAAA',?2,?3,?4,?5,?4,?4,?6,?7,?4)`)
    .bind(id,i===0?'sending':'pending',i===0?1:0,reconcileAt-10000,reconcileAt+120000,
      i===0?'abandoned-local-consumer-claim':null,i===0?reconcileAt-1000:null)));
  const readReconciliation=async()=>(await db.prepare(`SELECT event_id,state,attempts,sealed_payload,delivery_token,delivery_deadline_ms
    FROM notify_async_jobs WHERE project='fixture' AND channel='telegram' AND event_id IN (?1,?2) ORDER BY event_id`)
    .bind(staleId,dueId).all()).results;
  const beforeReconciliation=await readReconciliation();
  assert.deepEqual(beforeReconciliation.map(r=>[r.state,r.attempts]),[['sending',1],['pending',0]]);
  await ports.bulk.send({project:'fixture',channel:'telegram',priority:'bulk',eventId:dueId});
  let reconciled;const reconcileDeadline=Date.now()+15000;
  do{
    reconciled=await readReconciliation();
    if(reconciled.length===2&&reconciled[0].state==='uncertain'&&reconciled[1].state==='accepted')break;
    await sleep(100);
  }while(Date.now()<reconcileDeadline);
  assert.deepEqual(reconciled.map(r=>[r.state,r.attempts,r.sealed_payload,r.delivery_token,r.delivery_deadline_ms]),
    [['uncertain',1,null,null,null],['accepted',1,null,null,null]]);
  // Repeated references must not reopen an ambiguous or accepted delivery.
  for(const id of [staleId,dueId])await ports.bulk.send({project:'fixture',channel:'telegram',priority:'bulk',eventId:id});
  await sleep(2200);
  assert.deepEqual(await readReconciliation(),reconciled);
  await ready();
  console.log('notify.local_reconciliation_evidence '+JSON.stringify({schema:1,scope:'LOCAL_SYNTHETIC',
    abandonedUncertain:Number(reconciled[0].state==='uncertain'),pendingAccepted:Number(reconciled[1].state==='accepted'),
    attemptsUnchanged:reconciled.every(r=>r.attempts===1),payloadsScrubbed:reconciled.every(r=>r.sealed_payload===null),
    tokensCleared:reconciled.every(r=>r.delivery_token===null&&r.delivery_deadline_ms===null),
    duplicatesUnchanged:true,activeAfter:await active()}));
  console.log('Consumer reconciliation smoke passed: real local workerd queue, expired Bulk lease fenced, pending job accepted once, duplicate references leave terminal ledger unchanged; no scheduler or provider.');
  const report=await runEndurance({
    preflight:async()=>{await ready();return {};},
    assertReady:ready,
    seed:async(refs,deadline)=>{
      const at=Date.now();
      await db.batch(refs.map(r=>db.prepare("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES('fixture','telegram',?1,?2,?3,'v1.test.AAAA.AAAA','pending',?4,?5,?4,?4,?4)").bind(r.eventId,r.priority,'a'.repeat(64),at,deadline)));
    },
    publish:async refs=>{
      await Promise.all(LANES.map(async p=>{
        for(const ref of refs.filter(r=>r.priority===p)){await ports[p].send(ref);await ports[p].send(ref);}
      }));
    },
    observe:async refs=>(await db.prepare("SELECT event_id,priority,state,attempts,updated_at_ms,sealed_payload IS NULL AS scrubbed FROM notify_async_jobs WHERE event_id IN ("+refs.map(()=>'?').join(',')+")").bind(...refs.map(r=>r.eventId)).all()).results,
    // Local emulator does not establish real broker/DLQ telemetry. The remote
    // adapter must enforce all six native metrics; do not substitute this stub.
    assertNoNewDlq:async()=>{},
    drained:async()=>{if(await active()!==0)return false;await sleep(1200);return await active()===0;}
  },{mode:'local'});
  assert.equal(report.jobs,111);assert.equal(report.references,222);assert.equal(report.waves.length,6);
  // Same event ID in different projects is legal. A reference must retain
  // its tenant identity across the real broker and D1 composite key.
  const at=Date.now(),tenants=['fixture-noisy','fixture-quiet-a','fixture-quiet-b','fixture-denied'];
  const shared='f'.repeat(64);
  const refs=tenants.flatMap(project=>Array.from({length:project==='fixture-noisy'?6:1},(_,i)=>({
    project,channel:'telegram',priority:'bulk',eventId:i===0?shared:(i+100).toString(16).padStart(64,'0')
  })));
  await db.batch(refs.map(r=>db.prepare("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES(?1,'telegram',?2,'bulk',?2,'v1.test.AAAA.AAAA','pending',?3,?4,?3,?3,?3)").bind(r.project,r.eventId,at,at+120000)));
  await run(); // actual staging scheduled handler publishes at most ten Bulk jobs
  const multiRows=async()=>(await db.prepare("SELECT project,event_id,state,attempts,sealed_payload FROM notify_async_jobs WHERE project IN (?1,?2,?3,?4) ORDER BY project,event_id").bind(...tenants).all()).results;
  const stop=Date.now()+20000;let multi;
  do{multi=await multiRows();if(multi.length===refs.length&&multi.every(r=>['accepted','dead'].includes(r.state)))break;await sleep(100);}while(Date.now()<stop);
  assert.equal(multi.length,9);
  assert.ok(multi.every(r=>r.attempts===1&&r.sealed_payload===null&&r.state===(r.project==='fixture-denied'?'dead':'accepted')));
  assert.equal(multi.filter(r=>r.event_id===shared).length,4);
  for(const r of refs)await ports.bulk.send(r);
  await sleep(2200);
  assert.deepEqual(await multiRows(),multi);
  console.log('Multi-tenant staging smoke passed: 8 accepted, one explicitly denied, shared event ID isolated, repeated refs fenced; no real provider.');


  // Reuse the finite independent arrival driver through the real local
  // scheduled handler and workerd broker, with no external provider.
  const {runOpenTrace}=await import('./async-open-trace.mjs');
  const traceReport=await runOpenTrace({
    preflight:async()=>{await ready();return {};},
    seed:async(refs,{startedAt,deadline})=>{
      await db.batch(refs.map(r=>db.prepare("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES(?1,'telegram',?2,'bulk',?2,'v1.test.AAAA.AAAA','pending',?3,?4,?3,?3,?3)").bind(r.project,r.eventId,startedAt,deadline)));
    },
    pump:run,
    observe:async refs=>(await db.prepare("SELECT project,channel,event_id,priority,state,attempts,created_at_ms,expires_at_ms,updated_at_ms,payload_hash=event_id AS owned,sealed_payload IS NULL AS scrubbed,delivery_token IS NULL AS tokenCleared,publish_token IS NULL AS publishCleared,delivery_deadline_ms FROM notify_async_jobs WHERE event_id IN ("+refs.map(()=>'?').join(',')+")").bind(...refs.map(r=>r.eventId)).all()).results,
    // Local emulator does not establish native DLQ telemetry.
    assertNoNewDlq:async()=>{},
    drained:async()=>{if(await active()!==0)return false;await sleep(1200);return await active()===0;}
  },{slots:24,intervalMs:1500,maxLatenessMs:1000,pumpIntervalMs:500,budgetMs:120000});
  assert.equal(traceReport.qualified,true,JSON.stringify(traceReport));
  assert.equal(traceReport.acceptedJobs,96);assert.equal(traceReport.admittedJobs,96);assert.equal(traceReport.slots.length,24);assert.equal(traceReport.missedSlots+traceReport.cancelledSlots+traceReport.failedSlots,0);
  assert.deepEqual(traceReport.tenants.map(t=>t.count),[72,12,12]);
  console.log('Finite local open trace passed (not remote native Cron/DLQ qualification): '+JSON.stringify(traceReport));

  console.log('Accelerated local endurance (not remote): '+JSON.stringify(report));

}finally{await scheduler.dispose();}

// A missing schema makes a real workerd invocation fail if it reaches D1.
// With no valid time window it must return without touching D1 or queues.
for(const [mode,value,expectSuccess] of [
  ['manual-only','true',true],
  ['expired','until:'+(Date.now()-1000),true],
  ['too-far','until:'+(Date.now()+60*60*1000),true],
  ['malformed','until:bad',true],
  ['disabled','false',true],
  ['active-with-missing-schema','until:'+(Date.now()+30*60*1000),false]
]){
  const isolated=new Miniflare(convertV4MiniflareOptions({
    modules:true,script:bundle.outputFiles[0].text,
    compatibilityDate:'2026-10-20',compatibilityFlags:['nodejs_compat'],
    d1Databases:{NOTIFY_DB:'scheduler-window-'+mode},
    queueProducers:producers,queueConsumers:consumers,
    bindings:{NOTIFY_ASYNC_STAGING_ENABLED:value},
    outboundService:async()=>{throw Error('UNEXPECTED_PROVIDER_CALL');}
  }));
  try{
    const worker=await isolated.getWorker();
    let successful=false;
    try{successful=(await worker.scheduled({cron:'* * * * *'})).outcome==='ok';}catch{}
    assert.equal(successful,expectSuccess,'scheduled activation/failure: '+mode);
     if(mode==='active-with-missing-schema'){
       // Recover the same real workerd instance rather than replace the handler.
       const db=await isolated.getD1Database('NOTIFY_DB');
       for(const file of (await readdir('migrations')).filter(f=>f.endsWith('.sql')).sort()){
         await db.batch(migrationStatements(await readFile('migrations/'+file,'utf8')).map(s=>db.prepare(s)));
       }
       const at=Date.now(),id='9'.repeat(64);
       await db.prepare("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES('fixture','telegram',?1,'critical',?1,'v1.test.AAAA.AAAA','pending',?2,?3,?2,?2,?2)").bind(id,at,at+120000).run();
       assert.equal((await worker.scheduled({cron:'* * * * *'})).outcome,'ok');
       const read=()=>db.prepare("SELECT state,attempts,sealed_payload FROM notify_async_jobs WHERE event_id=?1").bind(id).first();
       let row;const deadline=Date.now()+20000;
       do{row=await read();if(row?.state==='accepted')break;await sleep(100);}while(Date.now()<deadline);
       assert.deepEqual({...row},{state:'accepted',attempts:1,sealed_payload:null});
       assert.equal((await worker.scheduled({cron:'* * * * *'})).outcome,'ok');
       await sleep(1200);
       assert.deepEqual(await read(),row);
       console.log('Scheduled failure/recovery smoke passed: same real workerd handler recovers after D1 schema restoration; one acceptance, no replay.');
     }
  }finally{await isolated.dispose();}
}
console.log('Scheduled window smoke passed: manual-only, expired, invalid, oversized and disabled windows inert; active D1 failure observable.');
