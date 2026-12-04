import test from 'node:test';
import assert from 'node:assert/strict';
import {readConsumerEvidence} from '../scripts/async-consumer-log-reader.mjs';
import {ACCOUNT,SERVICE} from '../scripts/async-staging-telemetry.mjs';
const from=1796318839926,to=from+30000,version='fixture-version';
const options={token:'fixture',from,to,version,now:()=>to+1000,pageSize:1};
const event=(kind,id,requestId='private-request')=>({timestamp:from+1000,$metadata:{id,account:ACCOUNT,service:SERVICE,requestId,...(kind==='native'?{type:'cf-worker-event'}:{message:'notify.async_batch'})},$workers:{scriptName:SERVICE,eventType:'queue',scriptVersion:{id:version},truncated:false,...(kind==='native'?{wallTimeMs:100,cpuTimeMs:7,outcome:'ok'}:{})},...(kind==='batch'?{source:{message:'notify.async_batch',acked:1,retried:0,claimed:1,uncertain:0,staleReconciled:0,contended:0}}:{})});
function mock(native,batch){
 const calls=[],counts={native:0,batch:0};
 return {calls,http:async(url,init)=>{
   assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT+'/workers/observability/telemetry/query');
   assert.equal(init.method,'POST');assert.equal(init.redirect,'manual');
   const b=JSON.parse(init.body);assert.equal(b.dry,true);assert.equal(b.view,'events');
   assert.deepEqual(b.timeframe,{from,to});assert.equal(b.parameters.filters[0].value,SERVICE);
   assert.equal(b.parameters.filters[1].value,'queue');
   const kind=b.parameters.filters[2].key==='$metadata.type'?'native':'batch';
   assert.equal(b.parameters.filters[2].value,kind==='native'?'cf-worker-event':'notify.async_batch');
   assert.deepEqual(b.parameters.filters[3],{key:'$workers.scriptVersion.id',operation:'eq',type:'string',value:version});
   calls.push(b);
   const rows=(kind==='native'?native:batch)[counts[kind]++]??[];
   return Response.json({success:true,result:{run:{status:'COMPLETED',dry:true,accountId:ACCOUNT,timeframe:{from,to}},events:{events:rows}}});
 }};
}
test('consumer reader joins same-time records over independent event ID cursors',async()=>{
 const m=mock([[event('native','n1')],[event('native','n2','private-second')],[]],[[event('batch','b1')],[event('batch','b2','private-second')],[]]);
 const r=await readConsumerEvidence({...options,http:m.http});
 assert.equal(r.counts.correlated,2);assert.equal(r.retrieval.status,'VISIBLE_RESULTS_EXHAUSTED');
 assert.equal(r.retrieval.native.pages,3);assert.equal(r.retrieval.batch.pages,3);
 assert.deepEqual(m.calls.map(c=>c.offset),[undefined,'n1','n2',undefined,'b1','b2']);
 assert.equal(r.coverage,'VISIBLE_SAMPLE_ONLY');assert.doesNotMatch(JSON.stringify(r),/private-/);
});
test('page caps and missing records never imply full retrieval',async()=>{
 const m=mock([[event('native','n1')]],[]);
 const r=await readConsumerEvidence({...options,http:m.http,maxPages:1});
 assert.equal(r.retrieval.status,'PAGE_LIMIT_REACHED');assert.equal(r.counts.incomplete,1);
 assert.equal(r.coverage,'VISIBLE_SAMPLE_ONLY');
});
test('scope mismatch, repeated cursor and invalid pin fail closed',async()=>{
 const bad=event('native','n1');bad.$metadata.account='foreign';
 await assert.rejects(readConsumerEvidence({...options,http:mock([[bad]],[]).http}),/TELEMETRY_SCOPE_OR_SHAPE_INVALID/);
 const n=event('native','n1');
 await assert.rejects(readConsumerEvidence({...options,http:mock([[n],[n]],[]).http}),/TELEMETRY_CURSOR_REPEATED/);
 const m=mock([],[]);await assert.rejects(readConsumerEvidence({...options,version:'',http:m.http}),/INVALID_EVIDENCE_INPUT/);
 assert.equal(m.calls.length,0);
});

test('foreign version cannot consume or pass a pinned telemetry page',async()=>{
 const foreign=event('native','n1');foreign.$workers.scriptVersion.id='other-version';
 await assert.rejects(readConsumerEvidence({...options,http:mock([[foreign]],[]).http}),/TELEMETRY_SCOPE_OR_SHAPE_INVALID/);
 const m=mock([],[[{...event('batch','b1'),$workers:{...event('batch','b1').$workers,scriptVersion:{id:'other-version'}}}]]);
 await assert.rejects(readConsumerEvidence({...options,http:m.http}),/TELEMETRY_SCOPE_OR_SHAPE_INVALID/);
});

test('empty retrieval is explicitly limited and never a successful qualification',async()=>{
 const r=await readConsumerEvidence({...options,http:mock([[]],[[]]).http});
 assert.equal(r.retrieval.status,'VISIBLE_RESULTS_EXHAUSTED');
 assert.equal(r.visibleEvidence.status,'LIMITED_VISIBLE_EVIDENCE');
 assert.deepEqual(r.visibleEvidence.limitations,['NO_CORRELATED_INVOCATIONS','PHASE_COVERAGE_INCOMPLETE']);
 assert.equal(r.visibleEvidence.campaignQualification,'NOT_ESTABLISHED_BY_TELEMETRY');
});
const phase=(calls=1,totalMs=0)=>({calls,samples:calls,invalidSamples:0,totalMs,maxMs:totalMs});
function instrumentedBatch(id='b1',requestId='private-request'){
 const a=event('batch',id,requestId);
 a.source.phaseTiming={claim:phase(1,5),rearm:phase(0),reconcile:phase(0),execute:phase(),finish:phase(1,3)};
 return a;
}
test('missing phase coverage, zero-duration observations and uncertain sampling are distinct',async()=>{
 const a=instrumentedBatch(),n=event('native','n1');
 const r=await readConsumerEvidence({...options,http:mock([[n],[]],[[a],[]]).http});
 const e=r.visibleEvidence;
 assert.equal(e.timing.observed,1);
 assert.deepEqual(e.phaseCoverage.execute,{observedInvocations:1,zeroDurationInvocations:1});
 assert.deepEqual(e.phaseCoverage.reconcile,{observedInvocations:0,zeroDurationInvocations:0});
 assert.deepEqual(e.limitations,['PHASE_COVERAGE_INCOMPLETE','SAMPLING_UNCERTAINTY']);
 assert.equal(e.campaignQualification,'NOT_ESTABLISHED_BY_TELEMETRY');
});
test('all visible phases do not certify a campaign even with unit sampling',async()=>{
 const a=instrumentedBatch(),n=event('native','n1');
 a.source.phaseTiming.rearm=phase(1,3);a.source.phaseTiming.reconcile=phase(1,4);
 a.sampleInterval=1;n.sampleInterval=1;
 const r=await readConsumerEvidence({...options,http:mock([[n],[]],[[a],[]]).http});
 assert.equal(r.visibleEvidence.status,'VISIBLE_PHASE_EVIDENCE_PRESENT');
 assert.deepEqual(r.visibleEvidence.limitations,[]);
 assert.equal(r.visibleEvidence.campaignQualification,'NOT_ESTABLISHED_BY_TELEMETRY');
 assert.doesNotMatch(JSON.stringify(r),/private-/);
});
test('invalid phase timing and failed native invocation cannot be interpreted as positive evidence',async()=>{
 const a=instrumentedBatch(),n=event('native','n1');
 a.source.phaseTiming.claim.calls=2;n.$workers.outcome='exception';
 a.sampleInterval=1;n.sampleInterval=1;
 const r=await readConsumerEvidence({...options,http:mock([[n],[]],[[a],[]]).http,maxPages:1});
 assert.equal(r.counts.correlated,1);assert.equal(r.visibleEvidence.timing.invalid_timing,1);
 assert.equal(r.visibleEvidence.nonOk,1);
 assert.deepEqual(r.visibleEvidence.limitations,['PAGE_LIMIT_REACHED','NON_OK_INVOCATIONS','MISSING_OR_INVALID_TIMING','PHASE_COVERAGE_INCOMPLETE']);
 assert.equal(r.visibleEvidence.phaseCoverage.claim.observedInvocations,0);
});
