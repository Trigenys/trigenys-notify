import test from 'node:test';
import assert from 'node:assert/strict';
import {correlateConsumerTiming} from '../scripts/async-consumer-timing-evidence.mjs';
const service='trigenys-notify-async-staging',version='fixture-version',from=1000,to=2000;
const opts={from,to,version};
const p=(calls=0,samples=0,invalidSamples=0,totalMs=0,maxMs=0)=>({calls,samples,invalidSamples,totalMs,maxMs});
const timing=()=>({claim:p(2,2,0,20,15),rearm:p(),reconcile:p(),execute:p(1,1,0,0,0),finish:p(1,1,0,5,5)});
const native=(requestId='private-request',id='private-native')=>({timestamp:1500,$metadata:{service,type:'cf-worker-event',requestId,id},$workers:{scriptName:service,eventType:'queue',scriptVersion:{id:version},truncated:false,wallTimeMs:100,cpuTimeMs:7,outcome:'ok'}});
const app=(requestId='private-request',id='private-app')=>({timestamp:1500,$metadata:{service,message:'notify.async_batch',requestId,id},$workers:{scriptName:service,eventType:'queue',scriptVersion:{id:version},truncated:false},source:{message:'notify.async_batch',acked:1,retried:0,claimed:1,uncertain:0,staleReconciled:0,contended:0,phaseTiming:timing(),extra:'private-payload'}});
test('joins exact native and application records without leaking request identities or raw payloads',()=>{
 const r=correlateConsumerTiming([app(),native()],opts);
 assert.deepEqual(r.counts,{correlated:1,incomplete:0,conflicting:0,invalid:0});
 assert.equal(r.coverage,'VISIBLE_SAMPLE_ONLY');assert.equal(r.invocations[0].timing.totalMeasuredMs,25);
 assert.equal(r.invocations[0].timing.status,'observed');assert.equal(r.invocations[0].cpuMs,7);
 assert.doesNotMatch(JSON.stringify(r),/private-/);
});
test('historical, missing, duplicate and foreign deployment records never establish timing coverage',()=>{
 const old=app();delete old.source.phaseTiming;
 assert.equal(correlateConsumerTiming([old,native()],opts).invocations[0].timing.status,'not_instrumented');
 const foreign=app();foreign.$workers.scriptVersion.id='other';
 assert.equal(correlateConsumerTiming([foreign,native()],opts).counts.incomplete,1);
 assert.equal(correlateConsumerTiming([app('r','a'),app('r','b'),native('r','c')],opts).counts.conflicting,1);
 assert.equal(correlateConsumerTiming([native(),native(),app()],opts).counts.invalid,1);
 const truncated=app();truncated.$workers.truncated=true;
 assert.equal(correlateConsumerTiming([truncated,native()],opts).counts.invalid,1);
 assert.equal(correlateConsumerTiming([],opts).counts.correlated,0);
});
test('invalid phase accounting, missing samples and inconsistent wall timing remain distinct',()=>{
 const a=app();a.source.phaseTiming.claim.calls=3;
 assert.equal(correlateConsumerTiming([a,native()],opts).invocations[0].timing.status,'invalid_timing');
 const b=app();b.source.phaseTiming.claim=p(2,1,1,15,15);
 assert.equal(correlateConsumerTiming([b,native()],opts).invocations[0].timing.status,'invalid_samples');
 const c=app();c.source.phaseTiming.claim=p(2,2,0,150,90);
 assert.equal(correlateConsumerTiming([c,native()],opts).invocations[0].timing.status,'inconsistent_wall');
 const d=app();for(const k of Object.keys(d.source.phaseTiming))d.source.phaseTiming[k]=p();
 assert.equal(correlateConsumerTiming([d,native()],opts).invocations[0].timing.status,'no_samples');
 assert.throws(()=>correlateConsumerTiming([],{...opts,to:from+3600001}),/INVALID_EVIDENCE_INPUT/);
});
