import test from 'node:test';
import assert from 'node:assert/strict';
import {readSchedulerEvidence} from '../scripts/async-scheduler-log-reader.mjs';
const account='28007ba3301ed34cfeb04c2a19b68e9f',service='trigenys-notify-async-staging',message='notify.async_pump_tick';
const from=1796316000000,to=from+60000;
const tickId='00000000-0000-4000-8000-000000000001';
const event=(id,phase,extra={})=>({timestamp:from+1000,$metadata:{id,account,service,message,requestId:'r1'},$workers:{scriptName:service,scriptVersion:{id:'v1'},truncated:false},source:{message,tickId,scheduledAt:from,startedAt:from+1000,phase,...(phase==='finished'?{outcome:'completed',elapsedMs:100,healthUnavailable:false,brokerObservationIncomplete:false}:{}),...extra}});
const response=rows=>Response.json({success:true,result:{run:{status:'COMPLETED',dry:true,accountId:account,timeframe:{from,to}},events:{events:rows}}});
function mock(pages){
 const calls=[];
 return {calls,http:async(url,init)=>{assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/observability/telemetry/query');assert.equal(init.method,'POST');assert.equal(init.redirect,'manual');const b=JSON.parse(init.body);assert.equal(b.dry,true);assert.deepEqual(b.parameters.filters.map(x=>[x.key,x.value]),[['$metadata.service',service],['$metadata.message',message]]);calls.push(b);return response(pages[calls.length-1]??[]);}};
}
const opts={token:'test',from,to,now:()=>to+1000,pageSize:1};
test('native cursor uses event ID, not timestamp; equal timestamps reconcile across pages',async()=>{
 const m=mock([[event('b','finished')],[event('a','started')],[]]);
 const r=await readSchedulerEvidence({...opts,http:m.http});
 assert.equal(r.pages,3);assert.equal(r.retrieval,'VISIBLE_RESULTS_EXHAUSTED');assert.equal(r.ticks[0].status,'completed');assert.equal(r.ticks[0].scriptVersion,'v1');
 assert.equal(m.calls[1].offset,'b');assert.equal(m.calls[2].offset,'a');assert.equal(r.samplingUnknownEvents,2);assert.equal(r.coverage,'NOT_ESTABLISHED');
});
test('empty and capped results cannot establish coverage',async()=>{
 const m=mock([[]]);const r=await readSchedulerEvidence({...opts,http:m.http});assert.equal(r.observedInvocations,0);assert.equal(r.coverage,'NOT_ESTABLISHED');
 const p=mock([[event('a','started')]]);const s=await readSchedulerEvidence({...opts,http:p.http,maxPages:1});assert.equal(s.retrieval,'PAGE_LIMIT_REACHED');assert.equal(s.ticks[0].status,'completion_unobserved');
});
test('wrong scope, repeated cursor, truncation and invocation identity conflict reject',async()=>{
 const e=event('a','started');
 for(const bad of [{...e,$metadata:{...e.$metadata,account:'wrong'}},{...e,$workers:{...e.$workers,truncated:true}},{...e,timestamp:to+1}]){
  await assert.rejects(readSchedulerEvidence({...opts,http:mock([[bad]]).http}),/SCOPE_OR_SHAPE/);
 }
 await assert.rejects(readSchedulerEvidence({...opts,http:mock([[e],[e]]).http}),/CURSOR_REPEATED/);
 const f=event('b','finished');f.$workers.scriptVersion.id='v2';
 await assert.rejects(readSchedulerEvidence({...opts,http:mock([[e],[f]]).http}),/INVOCATION_CONFLICT/);
});
test('invalid time window and unsuccessful response fail without returning raw data',async()=>{
 const m=mock([]);await assert.rejects(readSchedulerEvidence({...opts,from:to,http:m.http}),/INVALID_TELEMETRY_WINDOW/);assert.equal(m.calls.length,0);
 await assert.rejects(readSchedulerEvidence({...opts,http:async()=>Response.json({secret:'do not echo'},{status:403})}),/TELEMETRY_UNAVAILABLE/);
});
