import test from 'node:test';
import assert from 'node:assert/strict';
import {reconcileTicks} from '../scripts/async-scheduler-evidence.mjs';
const t=1796300000000,asOf=t+120000;
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const start=(n=1)=>({tickId:id(n),scheduledAt:t,startedAt:t+1000,phase:'started'});
const finish=(n=1,outcome='completed')=>({...start(n),phase:'finished',outcome,elapsedMs:500,healthUnavailable:false,brokerObservationIncomplete:false});
test('out-of-order and duplicated observations are reconciled; nominal duplicate invocations remain distinct',()=>{
 const f=finish(),r=reconcileTicks([f,start(),f,start(2),finish(2,'failed')],{asOf});
 assert.deepEqual(r.ticks.map(t=>t.status),['completed','failed']);
 assert.deepEqual(r.nominalTicksWithMultipleInvocations,[{scheduledAt:t,count:2}]);
 assert.equal(r.coverage,'NOT_ESTABLISHED');
});
test('unpaired, skipped and empty observations never prove a crash or healthy schedule',()=>{
 const r=reconcileTicks([start(),finish(2),{...start(3),phase:'skipped',reason:'inactive_window'}],{asOf});
 assert.deepEqual(r.ticks.map(t=>t.status),['completion_unobserved','start_unobserved','skipped']);
 assert.equal(r.ticks[1].observedOutcome,'completed');
 assert.equal(reconcileTicks([],{asOf}).coverage,'NOT_ESTABLISHED');
});
test('conflicting phases, identity and timestamps fail closed',()=>{
 assert.throws(()=>reconcileTicks([start(),{...start(),startedAt:t+2000}],{asOf}),/CONFLICT/);
 assert.throws(()=>reconcileTicks([finish(),finish(1,'failed')],{asOf}),/CONFLICT/);
 assert.throws(()=>reconcileTicks([start(),{...start(),phase:'skipped',reason:'inactive_window'}],{asOf}),/CONFLICT/);
 assert.throws(()=>reconcileTicks([{...finish(),elapsedMs:999999}],{asOf}),/INVALID/);
 assert.throws(()=>reconcileTicks([{...start(),tickId:'invalid'}],{asOf}),/INVALID/);
});
test('only allowlisted evidence is returned and pump outcome is independent of telemetry',()=>{
 const r=reconcileTicks([start(),{...finish(),healthUnavailable:true,brokerObservationIncomplete:true,raw:'private'}],{asOf});
 assert.equal(r.ticks[0].status,'completed');assert.equal(r.ticks[0].healthUnavailable,true);
 assert.doesNotMatch(JSON.stringify(r),/private|raw/);
});
