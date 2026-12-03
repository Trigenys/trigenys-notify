// Pure offline correlation of already retrieved staging telemetry.
// No API calls, credentials, worker changes or raw identifiers in the report.
const SERVICE='trigenys-notify-async-staging';
// Only this independently inspected historical staging version predates
// the rearm/reconciliation counters. Never infer a legacy schema from
// missing fields in a current record.
const LEGACY_VERSIONS=new Set(['6bf4f137-244b-4987-b804-fb35083075a6']);
const PHASES=['claim','rearm','reconcile','execute','finish'];
const COUNTERS=['calls','samples','invalidSamples','totalMs','maxMs'];
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const identifier=s=>typeof s==='string'&&s.length>0&&s.length<=128;
const finite=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
function validateTiming(t){
 if(t===undefined)return {status:'not_instrumented'};
 if(!t||typeof t!=='object'||Array.isArray(t)||Object.keys(t).length!==PHASES.length)return {status:'invalid_timing'};
 const phases={};let sum=0,samples=0,invalid=0;
 for(const p of PHASES){
   const x=t[p];
   if(!x||Object.keys(x).length!==COUNTERS.length||!COUNTERS.every(k=>integer(x[k]))||
      x.calls!==x.samples+x.invalidSamples||x.maxMs>x.totalMs||x.maxMs>900000||
      x.totalMs>x.samples*x.maxMs||(!x.samples&&(x.totalMs!==0||x.maxMs!==0)))return {status:'invalid_timing'};
   phases[p]=Object.fromEntries(COUNTERS.map(k=>[k,x[k]]));
   sum+=x.totalMs;samples+=x.samples;invalid+=x.invalidSamples;
 }
 if(![sum,samples,invalid].every(integer))return {status:'invalid_timing'};
 return {status:invalid?'invalid_samples':samples?'observed':'no_samples',phases,totalMeasuredMs:sum,samples,invalidSamples:invalid};
}
/** Visible samples only. A missing log is not proof of absent execution.
 * No summation across invocations or inference of historical root cause. */
export function correlateConsumerTiming(events,{from,to,version}={}){
 if(!integer(from)||!integer(to)||from>=to||to-from>3600000||!identifier(version)||!Array.isArray(events)||events.length>2000)throw Error('INVALID_EVIDENCE_INPUT');
 const groups=new Map(),seen=new Map();
 let outOfScope=0,invalidEvents=0;
 const sampling={unit:0,sampled:0,unknown:0,invalid:0};
 const legacy=LEGACY_VERSIONS.has(version);
 for(const e of events){
   const m=e?.$metadata,w=e?.$workers;
   if(m?.service!==SERVICE||w?.scriptName!==SERVICE||w?.eventType!=='queue'||w?.scriptVersion?.id!==version){outOfScope++;continue;}
   const native=m.type==='cf-worker-event',app=m.message==='notify.async_batch';
   if(!native&&!app)continue;
   if(native&&app||!identifier(m.id)||!identifier(m.requestId)||!integer(e.timestamp)||e.timestamp<from||e.timestamp>to){invalidEvents++;continue;}
   const group=groups.get(m.requestId)??{native:[],app:[],invalid:false};
   groups.set(m.requestId,group);
   if(seen.has(m.id)){group.invalid=true;seen.get(m.id).invalid=true;invalidEvents++;continue;}
   seen.set(m.id,group);
   if(w.truncated!==false){group.invalid=true;invalidEvents++;continue;}
   if(e.sampleInterval===undefined||e.sampleInterval===null)sampling.unknown++;
   else if(typeof e.sampleInterval!=='number'||!Number.isFinite(e.sampleInterval)||e.sampleInterval<1){sampling.invalid++;group.invalid=true;invalidEvents++;continue;}
   else if(e.sampleInterval===1)sampling.unit++;
   else sampling.sampled++;
   group[native?'native':'app'].push(e);
 }
 const counts={correlated:0,incomplete:0,conflicting:0,invalid:0};
 const invocations=[];
 for(const g of groups.values()){
   if(g.invalid){counts.invalid++;continue;}
   if(g.native.length>1||g.app.length>1){counts.conflicting++;continue;}
   if(g.native.length!==1||g.app.length!==1){counts.incomplete++;continue;}
   const n=g.native[0],a=g.app[0],w=n.$workers,s=a.source;
   if(!finite(w.wallTimeMs)||!finite(w.cpuTimeMs)||typeof w.outcome!=='string'||!s||s.message!=='notify.async_batch'||
     !['acked','retried','claimed','uncertain'].every(k=>integer(s[k]))||
     !['staleReconciled','contended'].every(k=>integer(s[k])||(legacy&&s[k]===undefined))){counts.invalid++;continue;}
   const timing=validateTiming(s.phaseTiming);
   // Each phase sample is rounded to an integer millisecond. Allow rounding
   // of the native wall value too; do not assume the unmeasured gap is D1.
   if(timing.status==='observed'&&timing.totalMeasuredMs>w.wallTimeMs+timing.samples/2+1)timing.status='inconsistent_wall';
   counts.correlated++;
   invocations.push({timestamp:n.timestamp,wallMs:w.wallTimeMs,cpuMs:w.cpuTimeMs,
     outcome:w.outcome==='ok'?'ok':'non_ok',acked:s.acked,retried:s.retried,claimed:s.claimed,uncertain:s.uncertain,
     staleReconciled:s.staleReconciled??null,contended:s.contended??null,timing,
     counterSchema:legacy?'LEGACY_PINNED':'CURRENT',
     interpretation:'ELAPSED_PHASE_OBSERVATIONS_NOT_ROOT_CAUSE'});
 }
 invocations.sort((a,b)=>a.timestamp-b.timestamp||a.wallMs-b.wallMs);
 return {window:{from,to},version,coverage:'VISIBLE_SAMPLE_ONLY',sampling,counts,outOfScope,invalidEvents,invocations};
}
