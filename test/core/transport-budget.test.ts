import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {reserveTransport,releaseTransport,cleanupTransportAttempts} from '../../src/core/transport-budget.js';
import {persistJob,claimDelivery,finishDelivery,type NewJob} from '../../src/core/async-outbox.js';
const now=1796210800331;
const env={NOTIFY_TRANSPORT_BUDGET_ENABLED:'true',NOTIFY_TRANSPORT_BUDGET_JSON:JSON.stringify({
  waha:{perMinute:3,perHour:5,maxInFlight:2},smtp:{perMinute:3,perHour:5,maxInFlight:1}
})};
test('atomic transport leases and rolling windows share capacity across projects',async()=>{
  const {db,sqlite,close}=routingDb('0015');try{
    const r=await Promise.all(['alpha','beta','gamma'].map(p=>reserveTransport(db,env,'waha',p,now)));
    const allowed=r.filter(x=>x.allowed);
    assert.equal(allowed.length,2);
    const mail=await reserveTransport(db,env,'smtp','alpha',now);assert.ok(mail.allowed);
    assert.equal((await reserveTransport(db,env,'smtp','beta',now)).allowed,false);
    for(const x of r)if(x.allowed)await releaseTransport(db,x.id);
    const third=await reserveTransport(db,env,'waha','gamma',now);assert.ok(third.allowed);
    assert.equal((await reserveTransport(db,env,'waha','alpha',now)).allowed,false);
    await releaseTransport(db,third.id);
    const later=await reserveTransport(db,env,'waha','alpha',now+60001);assert.ok(later.allowed);
    await cleanupTransportAttempts(db,now+3600001);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_transport_attempts').get()?.n,1);
  }finally{close();}
});
test('disabled path requires no schema; invalid enabled policy fails closed',async()=>{
  assert.deepEqual(await reserveTransport(undefined,{},'smtp','alpha',now),{allowed:true,id:null});
  await assert.rejects(reserveTransport(undefined,env,'smtp','alpha',now),/TRANSPORT_BUDGET_UNAVAILABLE/);
  await assert.rejects(reserveTransport(undefined,{...env,NOTIFY_TRANSPORT_BUDGET_JSON:'{}'},'smtp','alpha',now),/TRANSPORT_BUDGET_INVALID/);
});
test('local capacity deferrals do not exhaust attempts and expired work is never resurrected',async()=>{
  const {db,sqlite,close}=routingDb('0015');try{
    const job:NewJob={project:'fixture',channel:'telegram',eventId:'a'.repeat(64),priority:'transactional',
      payloadHash:'b'.repeat(64),sealedPayload:'v1.fixture.AAAA.AAAA',createdAt:now,expiresAt:now+300000};
    await persistJob(db,job,now);
    for(let i=0;i<8;i++){
      const claim=await claimDelivery(db,job,now+i*1000);assert.ok(claim);assert.equal(claim.attempts,1);
      assert.equal(await finishDelivery(db,claim,{kind:'defer',delayMs:1000},now+i*1000),'pending');
    }
    const claim=await claimDelivery(db,job,now+8000);assert.ok(claim);
    assert.equal(await finishDelivery(db,claim,{kind:'retry',delayMs:1000},now+8000),'pending');
    const last=await claimDelivery(db,job,now+9000);assert.ok(last);assert.equal(last.attempts,2);
    assert.equal(await finishDelivery(db,last,{kind:'defer',delayMs:300000},now+9000),'expired');
    const row=sqlite.prepare('SELECT attempts,state,sealed_payload FROM notify_async_jobs').get();
    assert.deepEqual({...row},{attempts:1,state:'expired',sealed_payload:null});
  }finally{close();}
});
