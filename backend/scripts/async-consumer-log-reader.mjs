import {readStagingTelemetry} from './async-staging-telemetry.mjs';
import {correlateConsumerTiming} from './async-consumer-timing-evidence.mjs';
// No activation or execution capability. Report retrieval separately from
// correlation, instrumentation coverage and historical causal inference.
export async function readConsumerEvidence({version,token,from,to,http=fetch,now=Date.now,pageSize=100,maxPages=10}={}){
 if(typeof version!=='string'||!version||version.length>128)throw Error('INVALID_EVIDENCE_INPUT');
 const common={version,token,from,to,http,now,pageSize,maxPages};
 const native=await readStagingTelemetry({...common,kind:'consumerNative'});
 const batch=await readStagingTelemetry({...common,kind:'consumerBatch'});
 const report=correlateConsumerTiming([...native.records,...batch.records],{from,to,version});
 return {...report,retrievedAt:now(),retrieval:{
   native:{pages:native.pages,events:native.records.length,status:native.retrieval},
   batch:{pages:batch.pages,events:batch.records.length,status:batch.retrieval},
   status:native.retrieval==='VISIBLE_RESULTS_EXHAUSTED'&&batch.retrieval==='VISIBLE_RESULTS_EXHAUSTED'?'VISIBLE_RESULTS_EXHAUSTED':'PAGE_LIMIT_REACHED'
 }};
}
