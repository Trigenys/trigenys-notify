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
