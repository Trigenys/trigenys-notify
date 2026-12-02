import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {previewAsyncRetention,RETENTION_DAY_MS} from '../../src/core/async-retention.js';
const now=Date.parse('2026-12-02T10:00:00Z'),day=RETENTION_DAY_MS;
test('retention preview protects active, uncertain, recent and audit-linked rows',async()=>{
  const {db,sqlite,close}=routingDb('0013');try{
    const insert=sqlite.prepare(`INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,attempts,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms)
      VALUES('fixture','telegram',?,'transactional',?,?,?,1,?,?,?,?,?)`);
    const add=(n:number,state:string,age:number,expiryAge=age)=>{const t=now-age*day;insert.run(n.toString(16).padStart(64,'0'),'a'.repeat(64),
      state==='pending'||state==='sending'?'v1.fixture.AAAA.AAAA':null,state,t-day,now-expiryAge*day,t,t,t);};
    add(1,'accepted',100);add(2,'dead',100);add(3,'expired',5);add(4,'uncertain',100);add(5,'pending',100);add(6,'sending',100);add(7,'accepted',100,1);
    sqlite.prepare(`INSERT INTO notify_async_replay_audit VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('b'.repeat(32),'notify-async-transactional-staging-dlq','c'.repeat(32),'fixture','telegram','2'.padStart(64,'0'),'transactional','ops:test','OPERATOR_VERIFIED',now-100*day,'scheduled');
    const result=await previewAsyncRetention(db,now);
    assert.deepEqual(result.jobs,{total:7,active:2,invariantViolations:0,terminalCandidates:1,uncertainProtected:1,auditLinkedProtected:1});
    assert.deepEqual(result.audit,{total:1,candidates:1});
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_jobs').get()?.n,7);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_replay_audit').get()?.n,1);
  }finally{close();}
});
test('empty ledger and policy floors are handled safely',async()=>{
  const {db,close}=routingDb('0013');try{
    const result=await previewAsyncRetention(db,now);
    assert.equal(result.jobs.total,0);assert.equal(result.audit.candidates,0);
    await assert.rejects(previewAsyncRetention(db,now,{terminalDays:1,auditDays:90}),/INVALID_RETENTION_POLICY/);
    await assert.rejects(previewAsyncRetention(db,now,{terminalDays:30,auditDays:1}),/INVALID_RETENTION_POLICY/);
  }finally{close();}
});
