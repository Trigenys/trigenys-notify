// Pure reducer of already scoped, normalized invocation logs. No Cloudflare
// mutation, external alert, inference of missing invocations or job replay.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const epoch=n=>Number.isSafeInteger(n)&&n>0;
function normalize(e,asOf){
 if(!e||typeof e.tickId!=='string'||!uuid.test(e.tickId)||!epoch(e.startedAt)||e.startedAt>asOf||
    !(e.scheduledAt===null||epoch(e.scheduledAt)&&e.scheduledAt<=asOf))throw Error('INVALID_TICK_EVIDENCE');
 const base={tickId:e.tickId,scheduledAt:e.scheduledAt,startedAt:e.startedAt,phase:e.phase};
 if(e.phase==='started')return base;
 if(e.phase==='skipped'&&e.reason==='inactive_window')return {...base,reason:e.reason};
 if(e.phase==='finished'&&['completed','failed'].includes(e.outcome)&&Number.isSafeInteger(e.elapsedMs)&&e.elapsedMs>=0&&
   e.elapsedMs<=asOf-e.startedAt&&typeof e.healthUnavailable==='boolean'&&typeof e.brokerObservationIncomplete==='boolean')
   return {...base,outcome:e.outcome,elapsedMs:e.elapsedMs,healthUnavailable:e.healthUnavailable,brokerObservationIncomplete:e.brokerObservationIncomplete};
 throw Error('INVALID_TICK_EVIDENCE');
}
export function reconcileTicks(events,{asOf=Date.now()}={}){
 if(!Array.isArray(events)||events.length>5000||!epoch(asOf))throw Error('INVALID_TICK_WINDOW');
 const groups=new Map();
 for(const raw of events){
  const e=normalize(raw,asOf);
  let g=groups.get(e.tickId);
  if(!g){g=new Map();groups.set(e.tickId,g);}
  for(const old of g.values())if(old.startedAt!==e.startedAt||old.scheduledAt!==e.scheduledAt)throw Error('TICK_EVIDENCE_CONFLICT');
  const prior=g.get(e.phase);
  if(prior&&JSON.stringify(prior)!==JSON.stringify(e))throw Error('TICK_EVIDENCE_CONFLICT');
  g.set(e.phase,e);
 }
 const ticks=[];
 for(const [tickId,g] of groups){
  const first=g.values().next().value,s=g.get('started'),f=g.get('finished'),k=g.get('skipped');
  if(k&&(s||f))throw Error('TICK_EVIDENCE_CONFLICT');
  const status=k?'skipped':s&&f?f.outcome:s?'completion_unobserved':'start_unobserved';
  ticks.push({tickId,scheduledAt:first.scheduledAt,startedAt:first.startedAt,status,
    ...(f?{observedOutcome:f.outcome,elapsedMs:f.elapsedMs,healthUnavailable:f.healthUnavailable,brokerObservationIncomplete:f.brokerObservationIncomplete}:{})});
 }
 ticks.sort((a,b)=>a.startedAt-b.startedAt||a.tickId.localeCompare(b.tickId));
 const nominal=new Map();
 for(const t of ticks)if(t.scheduledAt!==null)nominal.set(t.scheduledAt,(nominal.get(t.scheduledAt)||0)+1);
 return {asOf,observedInvocations:ticks.length,ticks,nominalTicksWithMultipleInvocations:[...nominal].filter(([,n])=>n>1).map(([scheduledAt,count])=>({scheduledAt,count})).sort((a,b)=>a.scheduledAt-b.scheduledAt),
   coverage:'NOT_ESTABLISHED',qualification:'OBSERVED_INVOCATIONS_ONLY'};
}
