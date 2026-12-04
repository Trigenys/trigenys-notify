import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {makeNativeEndurancePlan} from './async-native-endurance.mjs';
import {readConsumerEvidence} from './async-consumer-log-reader.mjs';
import {readSchedulerEvidence} from './async-scheduler-log-reader.mjs';
import {qualifyScheduledEndurance} from './async-scheduled-endurance-evidence.mjs';
import {assertTraceHeadroom} from './async-usage.mjs';

/** Offline replay of captured native responses, scoped ledger and independent
 * teardown. No network, activation, provider transport or credential access. */
export async function replayScheduledEndurance(artifact){
 const capture=artifact.telemetry,{from,to,version}=capture,indices={};
 assert.equal(version,artifact.provenance.activeVersion);
 assert.equal(from,artifact.window.start-90000);
 assert.equal(to,artifact.cleanup.observedAt);
 async function http(url,options){
  assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/28007ba3301ed34cfeb04c2a19b68e9f/workers/observability/telemetry/query');
  const body=JSON.parse(options.body),filters=body.parameters.filters;
  assert.deepEqual(body.timeframe,{from,to});
  const kind=filters.some(f=>f.key==='$metadata.message'&&f.value==='notify.async_pump_tick')?'scheduler':filters.some(f=>f.key==='$metadata.message'&&f.value==='notify.async_batch')?'consumerBatch':'consumerNative';
  const index=indices[kind]??0,pages=capture.captures[kind].pages;
  assert.ok(index<pages.length,'unexpected replay page');
  assert.equal(body.offset,index?pages[index-1].result.events.events.at(-1).$metadata.id:undefined);
  indices[kind]=index+1;
  return {ok:true,json:async()=>structuredClone(pages[index])};
 }
 const consumerEvidence=await readConsumerEvidence({version,token:'offline-captured-response',from,to,http,now:()=>capture.retrievedAt});
 const schedulerEvidence=await readSchedulerEvidence({token:'offline-captured-response',from,to,http,now:()=>capture.retrievedAt});
 const events=kind=>capture.captures[kind].pages.flatMap(p=>p.result.events.events);
 for(const kind of Object.keys(capture.captures)){
  const ids=new Set(),pages=capture.captures[kind].pages;
  assert.ok(pages.length>0&&pages.length<=10);
  assert.equal(pages.at(-1).result.events.events.length,0,'explicit empty terminal page required');
  for(const p of pages){
   assert.equal(p.success,true);assert.equal(p.result.run.status,'COMPLETED');assert.equal(p.result.run.dry,true);
   assert.equal(p.result.run.accountId,'28007ba3301ed34cfeb04c2a19b68e9f');assert.deepEqual(p.result.run.timeframe,{from,to});
  }
  for(const e of events(kind)){
   assert.equal(e.$metadata.service,'trigenys-notify-async-staging');assert.equal(e.$metadata.account,'28007ba3301ed34cfeb04c2a19b68e9f');
   assert.equal(e.$workers.scriptName,'trigenys-notify-async-staging');assert.equal(e.$workers.scriptVersion.id,version);assert.equal(e.$workers.truncated,false);
   assert.ok(e.timestamp>=from&&e.timestamp<=to);assert.ok(!ids.has(e.$metadata.id));ids.add(e.$metadata.id);
  }
 }
 const native=events('nativeScheduled');
 assert.ok(native.length>=25);assert.ok(native.every(e=>e.$workers.eventType==='scheduled'&&e.$metadata.type==='cf-worker-event'&&e.$workers.outcome==='ok'));
 const invocations=new Map(native.map(e=>[e.$metadata.requestId,e]));assert.equal(invocations.size,native.length);
 for(const e of events('slots')){
  assert.equal(e.source.message,'notify.async_endurance_slot');
  const invocation=invocations.get(e.$metadata.requestId);assert.ok(invocation);
  assert.equal(invocation.$workers.event.scheduledTime*1000,e.source.scheduledAt);
 }
 assert.equal(schedulerEvidence.retrieval,'VISIBLE_RESULTS_EXHAUSTED');assert.equal(schedulerEvidence.observedInvocations,native.length);
 assert.ok(schedulerEvidence.ticks.every(t=>t.status==='completed'&&!t.healthUnavailable));assert.equal(schedulerEvidence.nominalTicksWithMultipleInvocations.length,0);
 // Broker timestamp availability is reported separately; external queue
 // snapshots and the terminal ledger establish drain, never an invented age.
 assert.ok(events('consumerBatch').every(e=>['claim','rearm','reconcile','finish','ack','retry'].every(k=>e.source.failures?.[k]===0)&&e.source.uncertain===0));
 const {brokerFinal,readback,cleanup}=artifact;
 assert.equal(brokerFinal.globalActive,0);assert.equal(brokerFinal.abortCount,0);
 assert.equal(readback.enabled,'false');assert.equal(readback.schedules.length,0);assert.equal(readback.urls.enabled,false);assert.equal(readback.urls.previews_enabled,false);assert.equal(readback.latestDeployment,cleanup.deployment);
 for(const lane of ['critical','transactional','bulk'])assert.equal(brokerFinal.metrics[lane].backlog_count,0);
 assert.deepEqual(['critical','transactional','bulk'].map(p=>brokerFinal.metrics[p+'_dlq'].backlog_count),[2,2,59]);
 assertTraceHeadroom(artifact.usage.after);
 const result=qualifyScheduledEndurance(makeNativeEndurancePlan(artifact.window.runId),{
  window:artifact.window,slotEvents:events('slots').map(e=>e.source),publisherReports:events('publisher').map(e=>e.source).filter(e=>e.lanes),
  rows:artifact.rows,consumerEvidence,observedAt:artifact.observedAt,cleanup
 });
 assert.deepEqual(result,artifact.result,'persisted result differs from replay');
 return {result,consumerEvidence,schedulerEvidence,nativeScheduledInvocations:native.length,
  brokerObservationIncompleteTicks:schedulerEvidence.ticks.filter(t=>t.brokerObservationIncomplete).length};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const path=process.argv[2]??new URL('../../docs/evidence/ntf09-prolonged-native-20261204.json',import.meta.url);
 const report=await replayScheduledEndurance(JSON.parse(await readFile(path,'utf8')));
 console.log(JSON.stringify({result:report.result,consumerPairs:report.consumerEvidence.counts.correlated,nativeScheduledInvocations:report.nativeScheduledInvocations}));
}
