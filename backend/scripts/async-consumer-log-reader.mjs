import {readStagingTelemetry} from './async-staging-telemetry.mjs';
import {correlateConsumerTiming} from './async-consumer-timing-evidence.mjs';
// Report visible evidence quality, never certify a hosted campaign from logs alone.
// A phase with zero calls is absent, not a measured zero-duration phase.
const phases=['claim','rearm','reconcile','execute','finish'];
const timingStates=['not_instrumented','invalid_timing','invalid_samples','no_samples','inconsistent_wall','observed'];
function describeVisibleEvidence(report,retrieval){
 const timing=Object.fromEntries(timingStates.map(state=>[state,0]));
 const phaseCoverage=Object.fromEntries(phases.map(phase=>[phase,{observedInvocations:0,zeroDurationInvocations:0}]));
 let nonOk=0;
 for(const invocation of report.invocations){
   timing[invocation.timing.status]++;
   if(invocation.outcome!=='ok')nonOk++;
   if(invocation.timing.status!=='observed')continue;
   for(const phase of phases){
     const x=invocation.timing.phases[phase];
     if(x.samples>0){
       phaseCoverage[phase].observedInvocations++;
       if(x.totalMs===0)phaseCoverage[phase].zeroDurationInvocations++;
     }
   }
 }
 const limitations=[];
 if(retrieval.status!=='VISIBLE_RESULTS_EXHAUSTED')limitations.push('PAGE_LIMIT_REACHED');
 if(!report.counts.correlated)limitations.push('NO_CORRELATED_INVOCATIONS');
 if(report.counts.incomplete||report.counts.conflicting||report.counts.invalid||report.invalidEvents||report.outOfScope)limitations.push('INCOMPLETE_OR_INVALID_CORRELATION');
 if(nonOk)limitations.push('NON_OK_INVOCATIONS');
 if(timingStates.some(state=>state!=='observed'&&timing[state]>0))limitations.push('MISSING_OR_INVALID_TIMING');
 if(phases.some(phase=>phaseCoverage[phase].observedInvocations===0))limitations.push('PHASE_COVERAGE_INCOMPLETE');
 if(report.sampling.unknown||report.sampling.sampled||report.sampling.invalid)limitations.push('SAMPLING_UNCERTAINTY');
 return {scope:'VISIBLE_SAMPLE_ONLY',status:limitations.length?'LIMITED_VISIBLE_EVIDENCE':'VISIBLE_PHASE_EVIDENCE_PRESENT',
   timing,phaseCoverage,nonOk,limitations,campaignQualification:'NOT_ESTABLISHED_BY_TELEMETRY'};
}
// No activation or execution capability. Report retrieval separately from
// correlation, instrumentation coverage and historical causal inference.
export async function readConsumerEvidence({version,token,from,to,http=fetch,now=Date.now,pageSize=100,maxPages=10}={}){
 if(typeof version!=='string'||!version||version.length>128)throw Error('INVALID_EVIDENCE_INPUT');
 const common={version,token,from,to,http,now,pageSize,maxPages};
 const native=await readStagingTelemetry({...common,kind:'consumerNative'});
 const batch=await readStagingTelemetry({...common,kind:'consumerBatch'});
 const report=correlateConsumerTiming([...native.records,...batch.records],{from,to,version});
 const retrieval={
   native:{pages:native.pages,events:native.records.length,status:native.retrieval},
   batch:{pages:batch.pages,events:batch.records.length,status:batch.retrieval},
   status:native.retrieval==='VISIBLE_RESULTS_EXHAUSTED'&&batch.retrieval==='VISIBLE_RESULTS_EXHAUSTED'?'VISIBLE_RESULTS_EXHAUSTED':'PAGE_LIMIT_REACHED'
 };
 return {...report,retrievedAt:now(),retrieval,visibleEvidence:describeVisibleEvidence(report,retrieval)};
}
