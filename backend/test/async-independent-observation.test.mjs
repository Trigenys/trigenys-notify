import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {summarizeObservation,inspectWorkerIssues,observeOnce} from '../scripts/async-independent-observation.mjs';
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

test('integrated independent observation composes actual readers with bounded two-sample interval',async()=>{
 let time=1796370000000;const calls=[];const names=['critical','transactional','bulk'].flatMap(p=>['notify-async-'+p+'-staging','notify-async-'+p+'-staging-dlq']);
 const queues=names.map((queue_name,i)=>({queue_name,queue_id:(i+1).toString(16).padStart(32,'0')}));
 const a={id:'4f6ef3bf-a0d5-4000-b4cc-759b8659d485',scope:'service',service:config.name,serviceType:'workers',ansPolicyId:'cba658b912504012afeb282c8a10eeb2',triggerType:'occurrence_threshold',threshold:1,enabled:true};
 const reply=result=>Response.json({success:true,result});
 const http=async(url,init)=>{
   const u=new URL(url);calls.push({path:u.pathname,method:init.method??'GET'});assert.equal(u.hostname,'api.cloudflare.com');assert.equal(init.redirect,'manual');
   if(u.pathname.endsWith('/d1/database/6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad/query')){
    assert.equal(init.method,'POST');assert.match(JSON.parse(init.body).sql,/^SELECT /);return reply([{success:true,results:[]}]);
   }
   if(u.pathname.endsWith('/telemetry/query')){
    const b=JSON.parse(init.body);assert.equal(b.dry,true);assert.equal(init.method,'POST');
    return reply({run:{status:'COMPLETED',dry:true,accountId:config.account_id,timeframe:b.timeframe},events:{events:[]}});
   }
   assert.equal(init.method??'GET','GET');
   if(u.pathname.endsWith('/settings'))return reply({bindings:[{name:'NOTIFY_DB',type:'d1',id:config.d1_databases[0].database_id},{name:'NOTIFY_ASYNC_STAGING_ENABLED',type:'plain_text',text:'false'}]});
   if(u.pathname.endsWith('/schedules'))return reply({schedules:[]});
   if(u.pathname.endsWith('/queues'))return reply(queues);
   if(u.pathname.endsWith('/metrics'))return reply({backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0});
   if(u.pathname.endsWith('/summary'))return reply({activeIssues:0,activeOccurrences:0,resolvedIssues:0});
   if(u.pathname.endsWith('/automations/'+a.id))return reply({automation:a});
   throw Error('unexpected path');
 };
 const r=await observeOnce({config,token:'fixture',http,clock:()=>time,wait:async ms=>{assert.equal(ms,30000);time+=ms;}});
 assert.equal(r.status,'INACTIVE_NO_NEW_SIGNAL');assert.equal(r.observedAt,1796370030000);assert.equal(r.gaps.length,0);assert.equal(r.ticks.observed,0);
 assert.equal(calls.filter(c=>c.method==='POST').length,3);assert.equal(calls.length,23);
 const n=calls.length;await assert.rejects(observeOnce({config:{...config,account_id:'f'.repeat(32)},token:'fixture',http}),/INVALID_STAGING_CONFIG/);
 assert.equal(calls.length,n);
});
