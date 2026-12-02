import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {sealJobPayload,openJobPayload,fingerprintJob,persistJob,publishDue,claimDelivery,finishDelivery,reconcileJobs,
  type JobRef,type NewJob} from '../../src/core/async-outbox.js';
const now=Date.parse('2026-12-02T09:00:00Z');
const r:JobRef={project:'xeption',channel:'telegram',eventId:'a'.repeat(64),priority:'transactional'};
async function fixture(ref:JobRef=r,expiresAt=now+3600000){
  const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const hmac=await crypto.subtle.generateKey({name:'HMAC',hash:'SHA-256'},false,['sign']);
  const plain='{"recipient":"123456789","text":"sensitive test"}';
  const job:NewJob={...ref,createdAt:now,expiresAt,
    sealedPayload:await sealJobPayload(ref,expiresAt,plain,key,'test-key'),
    payloadHash:await fingerprintJob(ref,expiresAt,plain,hmac)};
  return {job,key,hmac,plain};
}
test('encrypted intake is idempotent and scoped by tenant/channel; ciphertext is bound to metadata',async()=>{
  const {db,sqlite,close}=routingDb('0010');try{
    const {job,key,plain}=await fixture();
    assert.equal(await openJobPayload(r,job.expiresAt,job.sealedPayload,key,'test-key'),plain);
    await assert.rejects(openJobPayload({...r,project:'other'},job.expiresAt,job.sealedPayload,key,'test-key'));
    await assert.rejects(openJobPayload(r,job.expiresAt+1,job.sealedPayload,key,'test-key'));
    assert.deepEqual(await persistJob(db,job,now),{created:true,state:'pending'});
    assert.deepEqual(await persistJob(db,job,now),{created:false,state:'pending'});
    await assert.rejects(persistJob(db,{...job,payloadHash:'b'.repeat(64)},now),/EVENT_ID_REUSED/);
    assert.equal((await persistJob(db,(await fixture({...r,project:'other'})).job,now)).created,true);
    assert.equal((await persistJob(db,(await fixture({...r,channel:'email'})).job,now)).created,true);
    assert.doesNotMatch(JSON.stringify(sqlite.prepare('SELECT * FROM notify_async_jobs').all()),/123456789|sensitive test/);
  }finally{close();}
});
test('failed enqueue is reconciled, priority is isolated, duplicate queue deliveries are fenced',async()=>{
  const {db,sqlite,close}=routingDb('0010');try{
    const {job}=await fixture();
    await persistJob(db,job,now);
    const messages:JobRef[]=[];
    const queue={send:async(ref:JobRef)=>{messages.push(ref);}};
    assert.deepEqual(await publishDue(db,'critical',queue,now),{published:0,failed:0});
    assert.deepEqual(await publishDue(db,'transactional',{send:async()=>{throw Error('queue unavailable');}},now),{published:0,failed:1});
    assert.deepEqual(await publishDue(db,'transactional',queue,now+59999),{published:0,failed:0});
    const results=await Promise.all([publishDue(db,'transactional',queue,now+60000),publishDue(db,'transactional',queue,now+60000)]);
    assert.equal(results.reduce((sum,x)=>sum+x.published,0),1);assert.deepEqual(messages,[r]);
    assert.deepEqual(await publishDue(db,'transactional',queue,now+360000),{published:1,failed:0});
    const claims=await Promise.all([claimDelivery(db,r,now+360001),claimDelivery(db,r,now+360001)]);
    assert.equal(claims.filter(Boolean).length,1);
    const claim=claims.find(x=>x)!;
    assert.equal(await finishDelivery(db,claim,{kind:'accepted'},now+360002),'accepted');
    assert.equal(await finishDelivery(db,claim,{kind:'retry',delayMs:1000},now+360003),null);
    assert.equal(await claimDelivery(db,r,now+360004),null);
    assert.deepEqual(await persistJob(db,job,now+360004),{created:false,state:'accepted'});
    assert.equal(sqlite.prepare('SELECT sealed_payload FROM notify_async_jobs').get()?.sealed_payload,null);
  }finally{close();}
});
test('crashed publication lease recovers; expired and ambiguous deliveries cannot resend',async()=>{
  const {db,sqlite,close}=routingDb('0010');try{
    await persistJob(db,(await fixture(r,now+120000)).job,now);
    sqlite.prepare("UPDATE notify_async_jobs SET publish_token='crashed',publish_after_ms=?").run(now+60000);
    const queue={send:async()=>{}};
    assert.equal((await publishDue(db,'transactional',queue,now+59999)).published,0);
    assert.equal((await publishDue(db,'transactional',queue,now+60000)).published,1);
    const claim=await claimDelivery(db,r,now+60000);assert.ok(claim);
    const short={...r,eventId:'b'.repeat(64)};
    await persistJob(db,(await fixture(short,now+1000)).job,now);
    assert.deepEqual(await reconcileJobs(db,now+120001),{expired:1,uncertain:1});
    assert.equal(await claimDelivery(db,r,now+120001),null);
    assert.equal(await claimDelivery(db,short,now+120001),null);
    assert.equal(await finishDelivery(db,claim,{kind:'accepted'},now+120001),null);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs WHERE sealed_payload IS NOT NULL').get()?.n,0);
  }finally{close();}
});
test('confirmed safe retry is delayed and capped at five attempts',async()=>{
  const {db,close}=routingDb('0010');try{
    await persistJob(db,(await fixture()).job,now);
    for(let i=0;i<5;i++){
      const at=now+i*2000;
      const claim=await claimDelivery(db,r,at);assert.ok(claim);assert.equal(claim.attempts,i+1);
      assert.equal(await finishDelivery(db,claim,{kind:'retry',delayMs:2000},at),i===4?'dead':'pending');
      assert.equal(await claimDelivery(db,r,at+1),null);
    }
    assert.equal(await claimDelivery(db,r,now+20000),null);
  }finally{close();}
});
