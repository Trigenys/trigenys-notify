import test from 'node:test';
import assert from 'node:assert/strict';
import {routingDb} from '../support/notify-db.js';
import {persistJob,type NewJob} from '../../src/core/async-outbox.js';
import {operatorReplay,type OperatorPolicy,type VerifiedOperator,type OperatorDependencies} from '../../src/core/async-operator.js';
import type {ReplayRequest} from '../../src/core/async-dlq-replay.js';
const now=Date.parse('2026-12-02T10:00:00Z');
const issuer='https://auth.example.invalid',audience='https://notify.example.invalid/ops';
const identity:VerifiedOperator={issuer,audiences:[audience],app:'trigenys-notify',subject:'user-1',organizationId:'org-1',
  roles:['operator'],scopes:['openid','org','roles'],expiresAtMs:now+60000,human:true};
const policy:OperatorPolicy={enabled:true,issuer,audience,app:'trigenys-notify',grants:[
  {organizationId:'org-1',subject:'user-1',project:'fixture',channel:'telegram',actions:['inspect','rearm']}
]};
const job:NewJob={project:'fixture',channel:'telegram',eventId:'a'.repeat(64),priority:'transactional',
  payloadHash:'b'.repeat(64),sealedPayload:'v1.fixture.AAAA.AAAA',createdAt:now,expiresAt:now+3600000};
const ref={project:job.project,channel:job.channel,eventId:job.eventId,priority:job.priority};
const input:ReplayRequest={requestId:'a'.repeat(32),sourceMessageId:'b'.repeat(32),
  sourceQueue:'notify-async-transactional-staging-dlq',body:ref,reason:'OPERATOR_VERIFIED'};
function deps(verified:VerifiedOperator=identity):OperatorDependencies{
  return {async verifyAccessToken(){return verified;},async readDlqRecord(queue,id){
    return {id,queue,sourceQueue:'notify-async-transactional-staging',body:ref};
  }};
}
test('verified scoped operator may inspect and rearm; audit actor is derived from identity',async()=>{
  const {db,sqlite,close}=routingDb('0013');try{
    await persistJob(db,job,now);
    const d=deps();
    assert.deepEqual(await operatorReplay(db,policy,d,'opaque-test','inspect',input,now),{eligible:true,state:'pending',attempts:0});
    assert.deepEqual(await operatorReplay(db,policy,d,'opaque-test','rearm',input,now),{scheduled:true,requestId:input.requestId});
    const row=sqlite.prepare('SELECT actor_id,state FROM notify_async_replay_audit').get();
    assert.match(String(row?.actor_id),/^oidc:[a-f0-9]{64}$/);assert.equal(row?.state,'scheduled');
  }finally{close();}
});
test('wrong identity, scope, audience, app, expiry, grant or disabled policy deny before broker lookup',async()=>{
  const {db,close}=routingDb('0013');try{
    const bad:VerifiedOperator[]=[
      {...identity,issuer:'https://other.invalid'},{...identity,audiences:['https://other.invalid']},
      {...identity,app:'trigenys-studio'},{...identity,subject:'user-2'},{...identity,organizationId:'org-2'},
      {...identity,human:false},{...identity,expiresAtMs:now},{...identity,roles:[]},
      {...identity,scopes:['openid','org']}
    ];
    let reads=0;
    for(const i of bad){
      const d={...deps(i),async readDlqRecord(){reads++;return null;}};
      await assert.rejects(operatorReplay(db,policy,d,'test','rearm',input,now),/OPERATOR_FORBIDDEN/);
    }
    const d={...deps(),async readDlqRecord(){reads++;return null;}};
    for(const p of [{...policy,enabled:false},{...policy,grants:[]}]){
      await assert.rejects(operatorReplay(db,p,d,'test','rearm',input,now),/OPERATOR_FORBIDDEN/);
    }
    await assert.rejects(operatorReplay(db,policy,{...d,async verifyAccessToken(){throw Error('invalid');}},'test','rearm',input,now),/OPERATOR_FORBIDDEN/);
    await assert.rejects(operatorReplay(db,policy,d,'test','rearm',{...input,body:{...ref,project:'other'}},now),/OPERATOR_FORBIDDEN/);
    assert.equal(reads,0);
  }finally{close();}
});
test('reviewer cannot rearm even with a fine-grained grant; exact broker provenance required',async()=>{
  const {db,sqlite,close}=routingDb('0013');try{
    await persistJob(db,job,now);
    const reviewer=deps({...identity,roles:['reviewer']});
    assert.equal((await operatorReplay(db,policy,reviewer,'test','inspect',input,now) as {eligible:boolean}).eligible,true);
    await assert.rejects(operatorReplay(db,policy,reviewer,'test','rearm',input,now),/OPERATOR_FORBIDDEN/);
    const record={id:input.sourceMessageId,queue:input.sourceQueue,sourceQueue:'notify-async-transactional-staging',body:ref};
    for(const r of [null,{...record,id:'c'.repeat(32)},{...record,sourceQueue:''},{...record,sourceQueue:'notify-async-critical-staging'},
      {...record,queue:'notify-async-critical-staging-dlq'},{...record,body:{...ref,eventId:'c'.repeat(64)}}]){
      await assert.rejects(operatorReplay(db,policy,{...deps(),async readDlqRecord(){return r;}},'test','rearm',input,now),/OPERATOR_FORBIDDEN/);
    }
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM notify_async_replay_audit').get()?.n,0);
  }finally{close();}
});
