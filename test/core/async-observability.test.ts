import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {persistJob,claimDelivery,finishDelivery,type NewJob,type JobRef} from '../../src/core/async-outbox.js';
import {readAsyncHealth,logAsyncHealth,logBrokerHealth,HEALTH_WINDOW_MS} from '../../src/core/async-observability.js';
const now=Date.parse('2026-12-02T10:00:00Z');
const job=(n:number,priority:JobRef['priority']='transactional',createdAt=now-180000):NewJob=>({
  project:'private-project',channel:'telegram',eventId:n.toString(16).padStart(64,'0'),priority,
  payloadHash:'a'.repeat(64),sealedPayload:'v1.fixture.AAAA.AAAA',createdAt,expiresAt:createdAt+3600000});
test('empty database returns all lanes and no false alarms',async()=>{
  const {db,close}=routingDb('0012');try{
    const h=await readAsyncHealth(db,now);
    assert.equal(h.lanes.length,3);assert.equal(h.signals.length,0);
    assert.ok(h.lanes.every(l=>l.pending===0&&l.meanAcceptanceAgeMs===null));
  }finally{close();}
});
test('health distinguishes due backlog, stale claims, recent terminal states and historical tombstones',async()=>{
  const {db,close,sqlite}=routingDb('0012');try{
    const due=job(1,'critical'),stale=job(2),uncertain=job(3,'bulk'),accepted=job(4,'bulk'),old=job(5,'bulk'),expired=job(6,'critical');
    for(const j of [due,stale,uncertain,accepted,old,expired])await persistJob(db,j,j.createdAt);
    const sc=await claimDelivery(db,stale,now-120000);assert.ok(sc);
    const uc=await claimDelivery(db,uncertain,now-10000);assert.ok(uc);await finishDelivery(db,uc,{kind:'uncertain'},now-9000);
    const ac=await claimDelivery(db,accepted,now-8000);assert.ok(ac);await finishDelivery(db,ac,{kind:'accepted'},now-7000);
    sqlite.prepare("UPDATE notify_async_jobs SET state='dead',sealed_payload=NULL,updated_at_ms=? WHERE event_id=?").run(now-HEALTH_WINDOW_MS-1,old.eventId);
    sqlite.prepare("UPDATE notify_async_jobs SET expires_at_ms=? WHERE event_id=?").run(now-1,expired.eventId);
    const h=await readAsyncHealth(db,now);
    const c=h.lanes.find(l=>l.priority==='critical')!,t=h.lanes.find(l=>l.priority==='transactional')!,b=h.lanes.find(l=>l.priority==='bulk')!;
    assert.equal(c.due,1);assert.equal(c.expiredPending,1);assert.equal(c.oldestDueAgeMs,180000);
    assert.equal(t.staleClaims,1);assert.equal(b.uncertain,1);assert.equal(b.accepted,1);assert.equal(b.dead,0);
    assert.equal(b.meanAcceptanceAgeMs,173000);
    assert.deepEqual(h.signals.map(s=>s.code),['BACKLOG_AGE','EXPIRED_PENDING','STALE_CLAIM','UNCERTAIN_OUTCOME']);
    assert.doesNotMatch(JSON.stringify(h),/private-project|fixture\.AAAA/);
  }finally{close();}
});
test('logs health and failure without raw exception or confidential fields',async()=>{
  const {db,close}=routingDb('0012');try{
    await persistJob(db,job(1,'critical'),now-180000);
    const entries:unknown[][]=[];const logger={info(...a:unknown[]){entries.push(a);},warn(...a:unknown[]){entries.push(a);}};
    assert.ok(await logAsyncHealth(db,now,logger));
    assert.equal(entries[0][0],'notify.async_health');assert.equal(entries[1][0],'notify.async_health_signal');
    const unavailable={prepare(){throw Error('SECRET TOKEN');},async batch(){throw Error('SECRET TOKEN');}};
    assert.equal(await logAsyncHealth(unavailable,now,logger),null);
    assert.equal(entries[2][0],'notify.async_health_unavailable');
    assert.doesNotMatch(JSON.stringify(entries),/SECRET TOKEN|private-project|fixture\.AAAA/);
  }finally{close();}
});

test('native broker sampling distinguishes delayed, unknown and unavailable lanes',async()=>{
  const entries:unknown[][]=[];const logger={info(...a:unknown[]){entries.push(a);},warn(...a:unknown[]){entries.push(a);}};
  const send=async()=>{};
  const h=await logBrokerHealth({
    critical:{send,metrics:async()=>({backlogCount:3,backlogBytes:300,oldestMessageTimestamp:new Date(now-31000)})},
    transactional:{send,metrics:async()=>({backlogCount:1,backlogBytes:100})},
    bulk:{send}
  },now,logger);
  assert.deepEqual(h.signals.map(s=>s.code),['BROKER_BACKLOG_AGE','BROKER_AGE_UNKNOWN','BROKER_METRICS_UNAVAILABLE']);
  assert.equal(entries[0][0],'notify.broker_health');
  assert.equal(entries[1][0],'notify.broker_health_signal');
});
