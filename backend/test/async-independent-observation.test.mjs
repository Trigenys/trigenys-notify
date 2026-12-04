import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {summarizeObservation,inspectWorkerIssues} from '../scripts/async-independent-observation.mjs';
const config=JSON.parse(readFileSync(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
const base={observedAt:1796300000000,brokerSignals:[{queue:'notify-async-bulk-staging-dlq',code:'DLQ_NONEMPTY',value:59}]};
const diagnostic={signals:[],scheduler:{status:'inactive'},pumpActiveBoth:false};
const scheduler={ticks:[],sampledEvents:0,samplingUnknownEvents:0,retrieval:'VISIBLE_RESULTS_EXHAUSTED'};
const issues={activeIssues:0,activeOccurrences:0,resolvedIssues:0,automationEnabled:true,notificationReceipt:'NOT_VERIFIED_BY_CONFIGURATION'};
const input={first:base,second:base,diagnostic,scheduler,issues};
test('historical DLQ inventory and inactive staging are not new incidents or health certification',()=>{
 const r=summarizeObservation(input);
 assert.equal(r.status,'INACTIVE_NO_NEW_SIGNAL');assert.equal(r.dlqInventory[2].after,59);assert.equal(r.dlqInventory[2].delta,0);
 assert.equal(r.incidents.length,0);assert.equal(r.coverage,'NOT_ESTABLISHED');assert.equal(r.alertDelivery,'NOT_ESTABLISHED');
});
test('positive scheduler, worker and DLQ evidence survives incomplete observation',()=>{
 const r=summarizeObservation({...input,second:{...base,brokerSignals:[{queue:'notify-async-bulk-staging-dlq',code:'DLQ_NONEMPTY',value:60}]},
  diagnostic:{signals:[{priority:'critical',code:'SUSPECTED_OUTBOX_STALL'}],scheduler:{status:'suspected_stall'},pumpActiveBoth:true},
  scheduler:{...scheduler,retrieval:'PAGE_LIMIT_REACHED',ticks:[{status:'start_unobserved',observedOutcome:'failed',healthUnavailable:true,tickId:'private'}]},
  issues:{...issues,activeIssues:1}});
 assert.equal(r.status,'OBSERVATION_INCOMPLETE');
 assert.deepEqual(r.incidents.map(x=>x.code),['SUSPECTED_OUTBOX_STALL','DLQ_COUNT_INCREASE','SCHEDULED_PUMP_FAILURE_OBSERVED','WORKER_ISSUE_ACTIVE']);
 assert.ok(r.gaps.includes('SCHEDULER_TELEMETRY_CAPPED'));assert.doesNotMatch(JSON.stringify(r),/private/);
});
test('missing metrics and failed independent readers cannot imply recovery',()=>{
 const r=summarizeObservation({...input,second:{...base,brokerSignals:[{queue:'notify-async-bulk-staging-dlq',code:'METRICS_UNAVAILABLE'}]},scheduler:null,issues:null});
 assert.equal(r.status,'OBSERVATION_INCOMPLETE');assert.equal(r.dlqInventory[2].delta,null);
 assert.equal(r.resolution,'NOT_INFERRED_FROM_ABSENCE');assert.ok(r.gaps.includes('WORKER_ISSUE_OBSERVATION_UNAVAILABLE'));
});
test('active pump with empty telemetry and disabled issue automation are explicit gaps',()=>{
 const r=summarizeObservation({...input,diagnostic:{...diagnostic,pumpActiveBoth:true,scheduler:{status:'observing'}},issues:{...issues,automationEnabled:false}});
 assert.ok(r.gaps.includes('NO_VISIBLE_TICKS_WHILE_PUMP_ACTIVE'));assert.ok(r.gaps.includes('WORKER_ISSUE_AUTOMATION_DISABLED'));
});
test('issue adapter validates exact service, trigger, policy and uses GET only',async()=>{
 const calls=[];const a={id:'4f6ef3bf-a0d5-4000-b4cc-759b8659d485',scope:'service',service:config.name,serviceType:'workers',ansPolicyId:'cba658b912504012afeb282c8a10eeb2',triggerType:'occurrence_threshold',threshold:1,enabled:true};
 const mock=async(url,init)=>{calls.push(url);assert.equal(init.method,'GET');assert.equal(init.redirect,'manual');return Response.json({success:true,result:url.includes('/summary?')?{activeIssues:0,activeOccurrences:0,resolvedIssues:0,lastIssue:'private'}:{automation:a}});};
 const r=await inspectWorkerIssues(config,'fixture',mock);
 assert.equal(calls.length,2);assert.equal(r.automationEnabled,true);assert.doesNotMatch(JSON.stringify(r),/private|fixture/);
 a.service='production';await assert.rejects(inspectWorkerIssues(config,'fixture',mock),/UNAVAILABLE/);
});
