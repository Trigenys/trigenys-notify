import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {persistJob,claimDelivery,finishDelivery,reconcileJobs,type JobRef,type NewJob} from '../../src/core/async-outbox.js';
import {consumeAsyncBatch,pumpAsyncOutbox,ASYNC_QUEUE_NAMES,ASYNC_PRIORITIES,type QueueMessage,type QueueBindings} from '../../src/core/async-queue-transport.js';

const epoch=Date.parse('2026-12-02T10:00:00Z');
function job(project:string,id:number,priority:JobRef['priority']):NewJob{
  return {project,channel:'telegram',eventId:id.toString(16).padStart(64,'0'),priority,
    payloadHash:'a'.repeat(64),sealedPayload:'v1.fixture.AAAA.AAAA',createdAt:epoch,expiresAt:epoch+3600000};
}
function message(ref:JobRef):QueueMessage{return {body:ref,ack(){},retry(){throw Error('UNEXPECTED_BROKER_RETRY');}};}
test('bounded burst: 300 jobs across 10 projects, duplicate transport, one lane outage, eventual recovery',async()=>{
  const {db,sqlite,close}=routingDb('0012');try{
    const jobs=Array.from({length:300},(_,i)=>job('tenant-'+i%10,i+1,ASYNC_PRIORITIES[i%3]));
    await Promise.all(jobs.map(j=>persistJob(db,j,epoch)));
    const attempted=new Map<string,number>();
    const queue:Record<JobRef['priority'],JobRef[]>={critical:[],transactional:[],bulk:[]};
    let failBulk=true,clock=epoch;
    const bindings=Object.fromEntries(ASYNC_PRIORITIES.map(p=>[p,{async send(ref:JobRef){
      if(p==='bulk'&&failBulk)throw Error('BROKER_UNAVAILABLE');
      queue[p].push(ref);
    }}])) as QueueBindings;
    const first=await pumpAsyncOutbox(db,bindings,clock,{critical:25,transactional:25,bulk:25});
    assert.equal(queue.critical.length,25);assert.equal(queue.transactional.length,25);assert.equal(queue.bulk.length,0);
    assert.equal('failed' in first.lanes[2]?first.lanes[2].failed:null,25);
    assert.equal(new Set(queue.critical.slice(0,10).map(x=>x.project)).size,10);
    async function drain(){
      // One consumer per lane in this deterministic harness. Real parallel
      // claim limits are covered separately and by a remote smoke test.
      await Promise.all(ASYNC_PRIORITIES.map(async p=>{
        const refs=queue[p].splice(0);
        for(const ref of refs){
          await consumeAsyncBatch(db,{queue:ASYNC_QUEUE_NAMES[p],messages:[message(ref),message(ref)]},async claim=>{
            const k=claim.project+'/'+claim.eventId;attempted.set(k,(attempted.get(k)??0)+1);
            return {kind:'accepted'};
          },()=>clock);
        }
      }));
    }
    await drain();failBulk=false;
    for(let i=0;i<12;i++){
      clock+=60000;
      await pumpAsyncOutbox(db,bindings,clock,{critical:25,transactional:25,bulk:25});
      await drain();
      if(attempted.size===jobs.length)break;
    }
    assert.equal(attempted.size,300);assert.ok([...attempted.values()].every(n=>n===1));
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE state='accepted' AND attempts=1 AND sealed_payload IS NULL").get()?.n,300);
  }finally{close();}
});
test('crash after claim: expired lease becomes uncertain and cannot resend',async()=>{
  const {db,sqlite,close}=routingDb('0012');try{
    const jobs=Array.from({length:10},(_,i)=>job('tenant-'+i,i+1,'critical'));
    for(const j of jobs)await persistJob(db,j,epoch);
    const claims=await Promise.all(jobs.map(j=>claimDelivery(db,j,epoch)));
    assert.equal(claims.filter(Boolean).length,2);
    const result=await reconcileJobs(db,epoch+61000);
    assert.equal(result.uncertain,2);
    for(const c of claims)if(c){
      assert.equal(await claimDelivery(db,c,epoch+62000),null);
      assert.equal(await finishDelivery(db,c,{kind:'accepted'},epoch+62000),null);
    }
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE state='uncertain' AND sealed_payload IS NULL").get()?.n,2);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE state='pending' AND attempts=0").get()?.n,8);
  }finally{close();}
});
test('admission overload: project cap remains atomic and other projects can enter',async()=>{
  const {db,sqlite,close}=routingDb('0012');try{
    const results=await Promise.allSettled(Array.from({length:150},(_,i)=>persistJob(db,job('noisy',i+1,'bulk'),epoch)));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,100);
    assert.equal(results.filter(r=>r.status==='rejected'&&String(r.reason).includes('ASYNC_CAPACITY_EXCEEDED')).length,50);
    await persistJob(db,job('quiet',151,'bulk'),epoch);
    await persistJob(db,job('quiet',152,'critical'),epoch);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE state='pending'").get()?.n,102);
  }finally{close();}
});
