import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {persistJob,claimDelivery,finishDelivery,type NewJob} from '../../src/core/async-outbox.js';
import {compactResolvedJobs,archivedJob,hasResolvedAsyncFence,ARCHIVE_MIN_AGE_MS} from '../../src/core/async-dedup-archive.js';
const now=1796210800331,old=now-ARCHIVE_MIN_AGE_MS-86400000;
const job=(id:number):NewJob=>({project:'fixture',channel:'telegram',eventId:id.toString(16).padStart(64,'0'),priority:'transactional',payloadHash:'b'.repeat(64),sealedPayload:'v1.fixture.AAAA.AAAA',createdAt:old,expiresAt:old+3600000});
test('old resolved rows compact atomically while preserving immutable event fence',async()=>{
 const {db,sqlite,close}=routingDb('0016');try{
  const j=job(1);await persistJob(db,j,old);const claim=await claimDelivery(db,j,old);assert.ok(claim);
  await finishDelivery(db,claim,{kind:'accepted'},old+1);
  assert.deepEqual(await compactResolvedJobs(db,now),{compacted:1});
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get()?.n,0);
  assert.equal((await archivedJob(db,j.project,j.channel,j.eventId))?.state,'accepted');
  assert.equal(await hasResolvedAsyncFence(db,j.project,j.channel,j.eventId),true);
  assert.equal(await claimDelivery(db,j,now),null);
  await assert.rejects(persistJob(db,{...j,createdAt:now,expiresAt:now+3600000},now),/EVENT_ID_REUSED/);
  assert.deepEqual(await compactResolvedJobs(db,now),{compacted:0});
  assert.doesNotMatch(JSON.stringify(sqlite.prepare('SELECT * FROM notify_async_dedup_archive').all()),/AAAA|sealed_payload/);
 }finally{close();}
});
test('uncertain, active, audit-linked and recent jobs are protected',async()=>{
 const {db,sqlite,close}=routingDb('0016');try{
  for(let i=1;i<=4;i++)await persistJob(db,job(i),old);
  for(const i of [1,2,3]){
   const claim=await claimDelivery(db,job(i),old);assert.ok(claim);
   await finishDelivery(db,claim,{kind:i===2?'uncertain':'accepted'},i===3?now:old+1);
  }
  sqlite.prepare('INSERT INTO notify_async_replay_audit VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('b'.repeat(32),'notify-async-transactional-staging-dlq','c'.repeat(32),'fixture','telegram',job(1).eventId,'transactional','ops:test','OPERATOR_VERIFIED',old,'scheduled');
  assert.deepEqual(await compactResolvedJobs(db,now),{compacted:0});
  for(const i of [1,2,4])assert.throws(()=>sqlite.prepare('DELETE FROM notify_async_jobs WHERE event_id=?').run(job(i).eventId),/PROTECTED_ASYNC_JOB/);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get()?.n,4);
 }finally{close();}
});
test('legacy Telegram cannot reintroduce an archived event with refreshed timestamps',async()=>{
 const {db,close}=routingDb('0016');try{
  const j=job(1);await persistJob(db,j,old);const claim=await claimDelivery(db,j,old);assert.ok(claim);await finishDelivery(db,claim,{kind:'accepted'},old+1);await compactResolvedJobs(db,now);
  const {dispatchTelegram}=await import('../../src/core/telegram-dispatch.js');
  const key='K'.repeat(48);let calls=0;
  const env={NOTIFY_DB:db,TELEGRAM_DISPATCH_ENABLED:'true',TELEGRAM_FIXTURE_INGEST_KEY:key,TELEGRAM_BOT_TOKEN:'123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',TELEGRAM_PROJECTS_JSON:JSON.stringify({fixture:{enabled:true,botTokenSecret:'TELEGRAM_BOT_TOKEN',callbackPrefixes:['test:ack']}})};
  const req=new Request('https://notify.example/v1/dispatch/fixture/telegram',{method:'POST',headers:{'content-type':'application/json','x-notify-auth':key},body:JSON.stringify({version:1,project:'fixture',id:j.eventId,occurredAt:new Date(now).toISOString(),expiresAt:new Date(now+3600000).toISOString(),recipient:'123456789',message:{text:'fixture',buttons:[[{text:'OK',callback_data:'test:ack'}]]}})});
  const http=(async()=>{calls++;return Response.json({ok:true,result:{message_id:42}});}) as typeof fetch;
  assert.equal((await dispatchTelegram(req,env,http,now)).status,409);assert.equal(calls,0);
 }finally{close();}
});

test('preview and compaction honor the same longer retention horizon and exact boundary',async()=>{
 const {db,sqlite,close}=routingDb('0016');try{
  const {previewAsyncRetention,RETENTION_DAY_MS}=await import('../../src/core/async-retention.js');
  const cutoff=now-60*RETENTION_DAY_MS;
  const insert=sqlite.prepare(`INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,attempts,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES('fixture','telegram',?,'transactional',?,NULL,'accepted',1,?,?,?,?,?)`);
  for(const [id,updated,expiry] of [[1,cutoff,cutoff],[2,cutoff+1,cutoff],[3,cutoff,cutoff+1]]){
    insert.run(job(id).eventId,'b'.repeat(64),cutoff-3600000,expiry,cutoff-3600000,cutoff-3600000,updated);
  }
  const policy={terminalDays:60,auditDays:120};
  assert.equal((await previewAsyncRetention(db,now)).jobs.terminalCandidates,3);
  assert.equal((await previewAsyncRetention(db,now,policy)).jobs.terminalCandidates,1);
  await assert.rejects(compactResolvedJobs(db,now,50,{terminalDays:29,auditDays:90}),/INVALID_RETENTION_POLICY/);
  await assert.rejects(compactResolvedJobs(db,now,50,{terminalDays:60,auditDays:59}),/INVALID_RETENTION_POLICY/);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get()?.n,3);
  assert.deepEqual(await compactResolvedJobs(db,now,50,policy),{compacted:1});
  assert.equal((await archivedJob(db,'fixture','telegram',job(1).eventId))?.state,'accepted');
  assert.equal((await previewAsyncRetention(db,now,policy)).jobs.terminalCandidates,0);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get()?.n,2);
 }finally{close();}
});
