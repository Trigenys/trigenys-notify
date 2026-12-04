import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {persistJob,sealJobPayload,fingerprintJob,type JobRef} from '../../src/core/async-outbox.js';
import {consumeAsyncBatch,pumpAsyncOutbox,parseQueueRef,ASYNC_QUEUE_NAMES,type QueueMessage} from '../../src/core/async-queue-transport.js';
const now=Date.parse('2026-12-02T09:00:00Z');
const base:JobRef={project:'xeption',channel:'telegram',eventId:'a'.repeat(64),priority:'transactional'};
async function put(db:ReturnType<typeof routingDb>['db'],ref=base,expiresAt=now+3600000){
  const encryption=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const hmac=await crypto.subtle.generateKey({name:'HMAC',hash:'SHA-256'},false,['sign']);
  const payload='synthetic payload';
  await persistJob(db,{...ref,createdAt:now,expiresAt,
    sealedPayload:await sealJobPayload(ref,expiresAt,payload,encryption,'test-key'),
    payloadHash:await fingerprintJob(ref,expiresAt,payload,hmac)},now);
}
function message(body:unknown){
  const actions:string[]=[];
  const msg:QueueMessage={body,ack(){actions.push('ack');},retry(opts){actions.push('retry:'+opts?.delaySeconds);}};
  return {msg,actions};
}
test('priority queues are isolated and publish references without payload',async()=>{
  const {db,close}=routingDb('0010');try{
    const critical={...base,eventId:'b'.repeat(64),priority:'critical' as const};
    const bulk={...base,eventId:'c'.repeat(64),priority:'bulk' as const};
    for(const r of [base,critical,bulk])await put(db,r);
    const sent:JobRef[]=[];
    const send=async(r:JobRef)=>{sent.push(r);};
    const result=await pumpAsyncOutbox(db,{critical:{send},transactional:{send},bulk:{send:async()=>{throw Error('unavailable');}}},now);
    assert.deepEqual(sent.sort((a,b)=>a.eventId.localeCompare(b.eventId)),[base,critical]);
    assert.deepEqual(result.lanes.map(x=>'failed' in x?x.failed:null),[0,0,1]);
    const second=await pumpAsyncOutbox(db,{critical:{send},transactional:{send},bulk:{send}},now+60000);
    assert.equal(sent.at(-1)?.priority,'bulk');assert.equal(second.lanes.length,3);
  }finally{close();}
});
test('concurrent duplicate queue deliveries invoke executor once and acknowledge after durable state',async()=>{
  const {db,sqlite,close}=routingDb('0010');try{
    await put(db);
    const a=message(base),b=message(base);
    let calls=0;
    const exec=async()=>{calls++;return {kind:'accepted' as const};};
    await Promise.all([a,b].map(m=>consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[m.msg]},exec,()=>now)));
    assert.equal(calls,1);assert.deepEqual(a.actions,['ack']);assert.deepEqual(b.actions,['ack']);
    assert.equal(sqlite.prepare('SELECT state FROM notify_async_jobs').get()?.state,'accepted');
  }finally{close();}
});
test('ambiguous failure is terminal and never replayed; invalid references retry for DLQ',async()=>{
  const {db,sqlite,close}=routingDb('0010');try{
    await put(db);
    const wrong=message({...base,priority:'critical'}),invalid=message({...base,text:'unexpected'}),good=message(base);
    let calls=0;const exec=async()=>{calls++;throw Error('network');};
    await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[wrong.msg,invalid.msg,good.msg]},exec,()=>now);
    assert.deepEqual(wrong.actions,['retry:60']);assert.deepEqual(invalid.actions,['retry:60']);assert.deepEqual(good.actions,['ack']);
    const replay=message(base);
    await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[replay.msg]},exec,()=>now);
    assert.equal(calls,1);assert.deepEqual(replay.actions,['ack']);
    assert.equal(sqlite.prepare('SELECT state FROM notify_async_jobs').get()?.state,'uncertain');
    assert.equal(parseQueueRef({...base,channel:'unknown'}),null);
  }finally{close();}
});
test('safe retry is persisted before ack; early duplicate cannot bypass delay',async()=>{
  const {db,close}=routingDb('0010');try{
    await put(db);let calls=0;
    const first=message(base),early=message(base),due=message(base);
    const exec=async()=>{calls++;return {kind:'retry' as const,delayMs:5000};};
    await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[first.msg]},exec,()=>now);
    await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[early.msg]},exec,()=>now+1000);
    assert.equal(calls,1);assert.deepEqual(first.actions,['ack']);assert.deepEqual(early.actions,['ack']);
    await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[due.msg]},async()=>{calls++;return {kind:'accepted'};},()=>now+5000);
    assert.equal(calls,2);assert.deepEqual(due.actions,['ack']);
  }finally{close();}
});
test('database outage retries the broker message without invoking provider',async()=>{
  const badDb={prepare(){throw Error('db unavailable');},async batch(){throw Error('db unavailable');}};
  const m=message(base);
  let calls=0;
  await consumeAsyncBatch(badDb,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[m.msg]},async()=>{calls++;return {kind:'accepted'};},()=>now);
  assert.deepEqual(m.actions,['retry:60']);assert.equal(calls,0);
});

test('contention retries promptly, retains the durable row, and spends no delivery attempt',async()=>{
  const {db,sqlite,close}=routingDb('0016');try{
    const {claimDelivery,finishDelivery}=await import('../../src/core/async-outbox.js');
    const first={...base,priority:'critical' as const},second={...first,eventId:'b'.repeat(64)};
    await put(db,first);await put(db,second);
    const hold=await claimDelivery(db,first,now);assert.ok(hold);
    sqlite.prepare("UPDATE notify_async_jobs SET publish_after_ms=? WHERE event_id=?").run(now+300000,second.eventId);
    const blocked=message(second);let calls=0;
    const exec=async()=>{calls++;return {kind:'accepted' as const};};
    await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.critical,messages:[blocked.msg]},exec,()=>now);
    assert.deepEqual(blocked.actions,['retry:2']);assert.equal(calls,0);
    const row=sqlite.prepare('SELECT state,attempts,publish_after_ms FROM notify_async_jobs WHERE event_id=?').get(second.eventId);
    assert.deepEqual({...row},{state:'pending',attempts:0,publish_after_ms:now+5000});
    await finishDelivery(db,hold,{kind:'accepted'},now+1000);
    const retry=message(second);
    await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.critical,messages:[retry.msg]},exec,()=>now+2000);
    assert.deepEqual(retry.actions,['ack']);assert.equal(calls,1);
  }finally{close();}
});
test('live topology does not consume staging queues',async()=>{
  const {db,close}=routingDb('0016');try{
    const {PRODUCTION_QUEUE_NAMES}=await import('../../src/core/async-queue-transport.js');
    await put(db);const wrong=message(base),right=message(base);let calls=0;
    const exec=async()=>{calls++;return {kind:'accepted' as const};};
    await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[wrong.msg]},exec,()=>now,PRODUCTION_QUEUE_NAMES);
    assert.deepEqual(wrong.actions,['retry:60']);assert.equal(calls,0);
    await consumeAsyncBatch(db,{queue:PRODUCTION_QUEUE_NAMES.transactional,messages:[right.msg]},exec,()=>now,PRODUCTION_QUEUE_NAMES);
    assert.deepEqual(right.actions,['ack']);assert.equal(calls,1);
  }finally{close();}
});

test('abandoned bulk claim cannot block the lane after its lease; no scheduler or replay needed',async()=>{
  const {db,sqlite,close}=routingDb('0016');try{
    const {claimDelivery,finishDelivery}=await import('../../src/core/async-outbox.js');
    const a={...base,priority:'bulk' as const},b={...a,eventId:'b'.repeat(64)},other={...base,priority:'critical' as const,eventId:'c'.repeat(64)};
    for(const r of [a,b,other])await put(db,r);
    const held=await claimDelivery(db,a,now),otherHeld=await claimDelivery(db,other,now);assert.ok(held);assert.ok(otherHeld);
    let calls=0;const exec=async()=>{calls++;return {kind:'accepted' as const};};
    const early=message(b);early.msg.attempts=3;
    let elapsed=0;const timingClock=()=>{elapsed+=11;return elapsed;};
    const before=await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.bulk,messages:[early.msg]},exec,()=>now+1000,ASYNC_QUEUE_NAMES,timingClock);
    assert.deepEqual(early.actions,['retry:61']);assert.equal(calls,0);assert.equal(before.contended,1);assert.equal(before.staleReconciled,0);
    const due=message(b),old=message(a);
    assert.ok(before.phaseTiming);
    assert.deepEqual(before.phaseTiming.reconcile,{calls:1,samples:1,invalidSamples:0,totalMs:11,maxMs:11});
    assert.equal(before.phaseTiming.execute.calls,0);
    const after=await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.bulk,messages:[due.msg,old.msg]},exec,()=>now+62000,ASYNC_QUEUE_NAMES,timingClock);
    assert.deepEqual(due.actions,['ack']);assert.deepEqual(old.actions,['ack']);assert.equal(calls,1);assert.equal(after.staleReconciled,1);
    assert.ok(after.phaseTiming);
    assert.deepEqual(after.phaseTiming.reconcile,{calls:1,samples:1,invalidSamples:0,totalMs:11,maxMs:11});
    assert.equal(after.phaseTiming.execute.calls,1);
    assert.equal(after.phaseTiming.finish.calls,1);
    assert.equal(await finishDelivery(db,held,{kind:'accepted'},now+63000),null);
    const rows=sqlite.prepare('SELECT event_id,state,attempts,sealed_payload FROM notify_async_jobs ORDER BY event_id').all();
    assert.deepEqual(rows.map(x=>[x.state,x.attempts,x.sealed_payload===null]),[['uncertain',1,true],['accepted',1,true],['sending',1,false]]);
  }finally{close();}
});
test('consumer reports bounded failure phase without raw exceptions or blind resend',async()=>{
  const {db,sqlite,close}=routingDb('0016');try{
    await put(db);const m=message(base);
    const broken={...db,prepare(sql:string){if(sql.includes('SET state=?6,due_at_ms=?7'))throw Error('private-failure-data');return db.prepare(sql);}};
    let calls=0;const report=await consumeAsyncBatch(broken,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[m.msg]},async()=>{calls++;return {kind:'accepted'};},()=>now);
    assert.equal(report.failures.finish,1);assert.equal(report.failures.claim,0);assert.deepEqual(m.actions,['retry:60']);assert.equal(calls,1);
    assert.doesNotMatch(JSON.stringify(report),/private-failure-data/);
    assert.equal(sqlite.prepare('SELECT state FROM notify_async_jobs').get()?.state,'sending');
    const duplicate=message(base);await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[duplicate.msg]},async()=>{calls++;return {kind:'accepted'};},()=>now+1000);assert.equal(calls,1);
  }finally{close();}
});


test('optional staging phase timings measure awaits without exposing job identity or changing delivery',async()=>{
  const {db,close}=routingDb('0016');try{
    await put(db);const m=message(base);let t=0;
    const report=await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[m.msg]},async()=>({kind:'accepted'}),()=>now,ASYNC_QUEUE_NAMES,()=>{t+=7;return t;});
    assert.deepEqual(m.actions,['ack']);assert.equal(report.acked,1);
    assert.ok(report.phaseTiming);
    for(const phase of ['claim','execute','finish'] as const)assert.deepEqual(report.phaseTiming[phase],{calls:1,samples:1,invalidSamples:0,totalMs:7,maxMs:7});
    assert.deepEqual(report.phaseTiming.rearm,{calls:0,samples:0,invalidSamples:0,totalMs:0,maxMs:0});
    assert.deepEqual(report.phaseTiming.reconcile,report.phaseTiming.rearm);
    assert.doesNotMatch(JSON.stringify(report),new RegExp(base.eventId));
    const replay=message(base);
    const plain=await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[replay.msg]},async()=>{throw Error('unexpected execute');},()=>now);
    assert.equal('phaseTiming' in plain,false);assert.deepEqual(replay.actions,['ack']);
  }finally{close();}
});
test('failed and invalid timing observations never suppress durable failure or acknowledgement',async()=>{
  const {db,close}=routingDb('0016');try{
    await put(db);const m=message(base);
    const report=await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[m.msg]},async()=>({kind:'accepted'}),()=>now,ASYNC_QUEUE_NAMES,()=>{throw Error('private-timer');});
    assert.deepEqual(m.actions,['ack']);assert.ok(report.phaseTiming);
    assert.deepEqual(report.phaseTiming.finish,{calls:1,samples:0,invalidSamples:1,totalMs:0,maxMs:0});
    assert.doesNotMatch(JSON.stringify(report),/private-timer/);
    const badDb={prepare(){throw Error('private-db');},async batch(){throw Error('private-db');}};
    const bad=message(base);let t=0;
    const failed=await consumeAsyncBatch(badDb,{queue:ASYNC_QUEUE_NAMES.transactional,messages:[bad.msg]},async()=>{throw Error('unexpected execute');},()=>now,ASYNC_QUEUE_NAMES,()=>{t+=11;return t;});
    assert.deepEqual(bad.actions,['retry:60']);assert.equal(failed.failures.claim,1);
    assert.ok(failed.phaseTiming);assert.deepEqual(failed.phaseTiming.claim,{calls:1,samples:1,invalidSamples:0,totalMs:11,maxMs:11});
    assert.doesNotMatch(JSON.stringify(failed),/private-db/);
  }finally{close();}
});
