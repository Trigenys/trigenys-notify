import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {persistJob,publishDue,claimDelivery,finishDelivery,type NewJob} from '../../src/core/async-outbox.js';
import {inspectReplay,scheduleReplay,type ReplayRequest} from '../../src/core/async-dlq-replay.js';
const now=Date.parse('2026-12-02T10:00:00Z');
const job:NewJob={project:'fixture',channel:'telegram',eventId:'a'.repeat(64),priority:'transactional',
  payloadHash:'b'.repeat(64),sealedPayload:'v1.fixture.AAAA.AAAA',createdAt:now,expiresAt:now+3600000};
const input:ReplayRequest={requestId:'a'.repeat(32),sourceQueue:'notify-async-transactional-staging-dlq',
  sourceMessageId:'b'.repeat(32),body:{project:job.project,channel:job.channel,eventId:job.eventId,priority:job.priority},
  reason:'BROKER_RECOVERED'};
const authorized=async()=> 'ops:test';
test('verified pending work can be rearmed once, without resetting its attempts',async()=>{
  const {db,sqlite,close}=routingDb('0013');try{
    await persistJob(db,job,now);
    const c=await claimDelivery(db,job,now);assert.ok(c);
    await finishDelivery(db,c,{kind:'retry',delayMs:1000},now);
    const sent:unknown[]=[];
    await publishDue(db,'transactional',{async send(r){sent.push(r);}},now+1000,1);
    assert.equal(sent.length,1);
    assert.deepEqual(await inspectReplay(db,input,authorized,now+2000),{eligible:true,state:'pending',attempts:1});
    assert.deepEqual(await scheduleReplay(db,input,authorized,now+2000),{scheduled:true,requestId:input.requestId});
    assert.deepEqual(await scheduleReplay(db,input,authorized,now+3000),{scheduled:true,requestId:input.requestId});
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_replay_audit').get()?.n,1);
    assert.equal(sqlite.prepare('SELECT publish_after_ms FROM notify_async_jobs').get()?.publish_after_ms,now+2000);
    await assert.rejects(scheduleReplay(db,{...input,requestId:'c'.repeat(32)},authorized,now+3000),/REPLAY_REQUEST_CONFLICT/);
    await publishDue(db,'transactional',{async send(r){sent.push(r);}},now+2000,1);
    assert.equal(sent.length,2);
    assert.equal(sqlite.prepare('SELECT attempts FROM notify_async_jobs').get()?.attempts,1);
    const audit=JSON.stringify(sqlite.prepare('SELECT * FROM notify_async_replay_audit').all());
    assert.doesNotMatch(audit,/AAAA|sealed_payload|payload_hash/);
  }finally{close();}
});
test('authorization, source lane and request identity are mandatory',async()=>{
  const {db,sqlite,close}=routingDb('0013');try{
    await persistJob(db,job,now);
    await assert.rejects(scheduleReplay(db,input,async()=>null,now),/REPLAY_FORBIDDEN/);
    await assert.rejects(inspectReplay(db,input,async()=>null,now),/REPLAY_FORBIDDEN/);
    await assert.rejects(scheduleReplay(db,{...input,sourceQueue:'notify-async-critical-staging-dlq'},authorized,now),/REPLAY_INVALID_REFERENCE/);
    await assert.rejects(scheduleReplay(db,{...input,body:{...job}},authorized,now),/REPLAY_INVALID_REFERENCE/);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_replay_audit').get()?.n,0);
    await scheduleReplay(db,input,authorized,now);
    await assert.rejects(scheduleReplay(db,input,async()=> 'ops:other',now),/REPLAY_REQUEST_CONFLICT/);
  }finally{close();}
});
test('terminal, leased, expired, future-due and absent jobs cannot be rearmed',async()=>{
  for(const mode of ['accepted','uncertain','dead','sending','expired','future','publish-lease','missing'] as const){
    const {db,sqlite,close}=routingDb('0013');try{
      if(mode!=='missing')await persistJob(db,job,now);
      if(mode==='accepted'||mode==='uncertain'||mode==='dead'||mode==='sending'||mode==='future'){
        const c=await claimDelivery(db,job,now);assert.ok(c);
        if(mode==='future')await finishDelivery(db,c,{kind:'retry',delayMs:60000},now);
        else if(mode!=='sending')await finishDelivery(db,c,{kind:mode},now);
      }
      if(mode==='publish-lease')sqlite.prepare("UPDATE notify_async_jobs SET publish_token='lease'").run();
      const t=mode==='expired'?job.expiresAt:now+1;
      assert.equal((await inspectReplay(db,input,authorized,t)).eligible,false,mode);
      await assert.rejects(scheduleReplay(db,input,authorized,t),/REPLAY_NOT_ELIGIBLE/);
      assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_replay_audit').get()?.n,0);
    }finally{close();}
  }
});
