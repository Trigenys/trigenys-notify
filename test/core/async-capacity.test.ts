import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {persistJob,publishDue,claimDelivery,finishDelivery,type NewJob,type JobRef} from '../../src/core/async-outbox.js';
const now=Date.parse('2026-12-02T09:00:00Z');
function job(project:string,n:number,priority:JobRef['priority']='transactional'):NewJob{
  return {project,channel:'telegram',eventId:n.toString(16).padStart(64,'0'),priority,payloadHash:'a'.repeat(64),
    sealedPayload:'v1.fixture.AAAA.AAAA',createdAt:now,expiresAt:now+3600000};
}
test('atomic capacity admission rejects only new jobs, not matching replays; lanes remain isolated',async()=>{
  const {db,sqlite,close}=routingDb('0011');try{
    const limits={perProject:2,perPriority:3};
    const results=await Promise.allSettled([1,2,3].map(n=>persistJob(db,job('alpha',n),now,limits)));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,2);
    const saved=sqlite.prepare("SELECT event_id FROM notify_async_jobs WHERE project='alpha' ORDER BY event_id").all();
    const first=job('alpha',parseInt(String(saved[0].event_id),16));
    assert.deepEqual(await persistJob(db,first,now,limits),{created:false,state:'pending'});
    await assert.rejects(persistJob(db,{...first,payloadHash:'b'.repeat(64)},now,limits),/EVENT_ID_REUSED/);
    await persistJob(db,job('beta',4),now,limits);
    await assert.rejects(persistJob(db,job('gamma',5),now,limits),/ASYNC_CAPACITY_EXCEEDED/);
    await persistJob(db,job('gamma',6,'critical'),now,limits);
    const claim=await claimDelivery(db,first,now);assert.ok(claim);
    await finishDelivery(db,claim,{kind:'accepted'},now);
    await persistJob(db,job('gamma',5),now,limits);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE state IN ('pending','sending')").get()?.n,4);
  }finally{close();}
});
test('publisher rotates among projects by outstanding work, not solely FIFO age',async()=>{
  const {db,close}=routingDb('0011');try{
    for(const n of [1,2,3,4])await persistJob(db,job('alpha',n),now);
    await persistJob(db,job('beta',5),now+1);
    await persistJob(db,job('gamma',6),now+1);
    const refs:JobRef[]=[];
    const result=await publishDue(db,'transactional',{async send(ref){refs.push(ref);}},now+2,4);
    assert.equal(result.published,4);
    assert.deepEqual(refs.map(r=>r.project),['alpha','beta','gamma','alpha']);
  }finally{close();}
});
test('claims enforce per-project and per-lane concurrency without spending delivery attempts on contention',async()=>{
  const {db,sqlite,close}=routingDb('0011');try{
    const a=job('alpha',1),b=job('alpha',2),c=job('beta',3),d=job('gamma',4),e=job('gamma',5,'critical');
    for(const j of [a,b,c,d,e])await persistJob(db,j,now);
    const claims=await Promise.all([a,b,c,d].map(j=>claimDelivery(db,j,now)));
    assert.equal(claims.filter(Boolean).length,2);
    assert.equal(claims.filter(x=>x?.project==='alpha').length,1);
    const blocked=[a,b,c,d].filter((_,i)=>claims[i]===null);
    for(const j of blocked){
      const row=sqlite.prepare('SELECT attempts,state FROM notify_async_jobs WHERE project=? AND event_id=?').get(j.project,j.eventId);
      assert.deepEqual({...row},{attempts:0,state:'pending'});
    }
    const critical=await claimDelivery(db,e,now);assert.ok(critical);
    for(const claim of claims){if(claim)await finishDelivery(db,claim,{kind:'accepted'},now);}
    assert.ok(await claimDelivery(db,blocked[0],now));
  }finally{close();}
});
test('bulk has a single active claim across all projects',async()=>{
  const {db,close}=routingDb('0011');try{
    const a=job('alpha',1,'bulk'),b=job('beta',2,'bulk');
    await persistJob(db,a,now);await persistJob(db,b,now);
    const claims=await Promise.all([a,b].map(j=>claimDelivery(db,j,now)));
    assert.equal(claims.filter(Boolean).length,1);
  }finally{close();}
});

test('noncritical admission cannot consume the reserved critical project capacity',async()=>{
  const {db,close}=routingDb('0016');try{
    const limits={perProject:4,perPriority:10,criticalReserve:1};
    for(let i=1;i<=3;i++)await persistJob(db,job('alpha',i,'bulk'),now,limits);
    await assert.rejects(persistJob(db,job('alpha',4,'transactional'),now,limits),/ASYNC_CAPACITY_EXCEEDED/);
    assert.equal((await persistJob(db,job('alpha',5,'critical'),now,limits)).created,true);
    await assert.rejects(persistJob(db,job('alpha',6,'critical'),now,limits),/ASYNC_CAPACITY_EXCEEDED/);
  }finally{close();}
});

test('quiet project is not penalized for future deferrals or expired unpublished work',async()=>{
  const {db,sqlite,close}=routingDb('0016');try{
    for(let i=1;i<=8;i++)await persistJob(db,job('alpha',i,'bulk'),now);
    await persistJob(db,job('beta',1,'bulk'),now+1); // same ID, different tenant
    await persistJob(db,job('gamma',1,'bulk'),now+1);
    for(let i=2;i<=5;i++)await persistJob(db,job('beta',i,'bulk'),now+1);
    sqlite.prepare("UPDATE notify_async_jobs SET due_at_ms=?,publish_after_ms=? WHERE project='beta' AND event_id<>?").run(now+120000,now+120000,job('beta',1).eventId);
    await persistJob(db,{...job('gamma',2,'bulk'),expiresAt:now+10},now);
    sqlite.prepare("UPDATE notify_async_jobs SET publish_after_ms=? WHERE project='gamma' AND event_id=?").run(now+300000,job('gamma',2).eventId);
    const refs:JobRef[]=[];
    assert.deepEqual(await publishDue(db,'bulk',{async send(r){refs.push(r);}},now+20,4),{published:4,failed:0});
    assert.deepEqual(refs.map(r=>r.project),['alpha','beta','gamma','alpha']);
    assert.equal(refs.filter(r=>r.eventId===job('alpha',1).eventId).length,3);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE project='beta' AND due_at_ms>? AND publish_token IS NOT NULL").get(now+20)?.n,0);
  }finally{close();}
});
test('noisy tenant saturation preserves quiet tenant admission and critical reserve',async()=>{
  const {db,sqlite,close}=routingDb('0016');try{
    const limits={perProject:100,perPriority:1000,criticalReserve:10};
    for(let i=1;i<=90;i++)await persistJob(db,job('alpha',i,'bulk'),now,limits);
    await assert.rejects(persistJob(db,job('alpha',91,'bulk'),now,limits),/ASYNC_CAPACITY_EXCEEDED/);
    for(const project of ['beta','gamma'])for(let i=1;i<=2;i++)await persistJob(db,job(project,i,'bulk'),now,limits);
    assert.equal((await persistJob(db,job('alpha',91,'critical'),now,limits)).created,true);
    const refs:JobRef[]=[];
    await publishDue(db,'bulk',{async send(r){refs.push(r);}},now,6);
    assert.deepEqual(refs.map(r=>r.project),['alpha','beta','gamma','alpha','beta','gamma']);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notify_async_jobs WHERE project='alpha' AND priority='critical'").get()?.n,1);
  }finally{close();}
});

test('publisher pressure query can use existing active project/lane partial index',async()=>{
  const {db,close}=routingDb('0016');try{
    for(const [project,n] of [['alpha',1],['alpha',2],['beta',1]] as const)await persistJob(db,job(project,n,'bulk'),now);
    let selectionSql='';
    const observedDb={...db,prepare(sql:string){
      if(sql.includes('candidate.rowid')&&sql.includes('active.project=candidate.project'))selectionSql=sql;
      return db.prepare(sql);
    }};
    const refs:JobRef[]=[];
    assert.deepEqual(await publishDue(observedDb,'bulk',{async send(r){refs.push(r);}},now,2),{published:2,failed:0});
    assert.deepEqual(refs.map(r=>r.project),['alpha','beta']);
    assert.ok(selectionSql);
    const plan=await db.prepare('EXPLAIN QUERY PLAN '+selectionSql).bind('bulk',now,'plan-only',now+60000).all<{detail:string}>();
    assert.ok(plan.results.some(r=>r.detail.includes('active')&&r.detail.includes('idx_notify_async_active_project_lane')),JSON.stringify(plan.results));
  }finally{close();}
});
