/** Pure gate over independently acquired native logs, ledger and teardown.
 * It never produces measurements or qualifies a partially observed campaign. */
export function qualifyScheduledEndurance(plan,{window,slotEvents,publisherReports,rows,consumerEvidence,observedAt,cleanup}={}){
 const need=(ok,code)=>{if(!ok)throw Error(code);};
 need(window?.runId===plan.runId&&window.start%60000===0&&window.stop===window.start+27*60000&&Number.isSafeInteger(observedAt)&&observedAt>=window.start+24*60000,'SCHEDULED_ENDURANCE_WINDOW');
 need(Array.isArray(slotEvents)&&Array.isArray(publisherReports)&&Array.isArray(rows),'SCHEDULED_ENDURANCE_EVIDENCE');
 need(!slotEvents.some(e=>e.runId!==plan.runId||e.status==='aborted'),'SCHEDULED_ENDURANCE_ABORTED');
 const slots=[];
 for(let slot=-1;slot<24;slot++){
  const expected=slot===-1?3:plan.slots[slot].refs.length,status=slot===-1?'warmup':'admitted';
  const events=slotEvents.filter(e=>e.slot===slot&&e.status===status);
  need(events.length>0,'SCHEDULED_ENDURANCE_MISSING_SLOT');
  const e=events.reduce((a,b)=>a.startedAt<b.startedAt?a:b),planned=window.start+slot*60000;
  need(e.nominalMinute===planned&&Number.isSafeInteger(e.scheduledAt)&&e.scheduledAt>=planned&&e.scheduledAt<planned+60000&&Number.isSafeInteger(e.startedAt)&&e.startedAt>=e.scheduledAt&&e.startedAt-e.scheduledAt<=15000&&e.jobs===expected&&e.created+e.existing===expected&&e.canPump===true,'SCHEDULED_ENDURANCE_ARRIVAL');
  slots.push({slot,nominalMinute:planned,plannedAt:e.scheduledAt,startedAt:e.startedAt,latenessMs:e.startedAt-e.scheduledAt,jobs:expected,created:e.created,existing:e.existing});
 }
 need(observedAt>=slots.find(s=>s.slot===0).plannedAt+24*60000,'SCHEDULED_ENDURANCE_OBSERVATION_TOO_SHORT');
 let published=0;
 for(const report of publisherReports){
  need(report.lanes?.length===3,'SCHEDULED_ENDURANCE_PUBLISHER');
  for(const p of ['critical','transactional','bulk']){const lanes=report.lanes.filter(l=>l.priority===p);need(lanes.length===1&&Number.isSafeInteger(lanes[0].published)&&lanes[0].published>=0&&lanes[0].failed===0&&!lanes[0].error,'SCHEDULED_ENDURANCE_PUBLISHER');published+=lanes[0].published;}
 }
 need(published===107,'SCHEDULED_ENDURANCE_PUBLICATIONS');
 const refs=[...plan.warmup,...plan.slots.flatMap(s=>s.refs)],seen=new Set(),groups={};
 need(rows.length===107,'SCHEDULED_ENDURANCE_LEDGER_COUNT');
 for(const r of rows){
  const ref=refs.find(f=>f.project===r.project&&f.channel===r.channel&&f.eventId===r.event_id&&f.priority===r.priority),key=r.project+':'+r.channel+':'+r.event_id;
  need(ref&&!seen.has(key)&&r.owned===1&&r.state==='accepted'&&r.attempts===1&&r.scrubbed===1&&r.token_cleared===1&&r.publish_cleared===1&&r.delivery_deadline_ms===null&&r.expires_at_ms===window.stop,'SCHEDULED_ENDURANCE_LEDGER');seen.add(key);
  const slot=plan.warmup.some(f=>f.eventId===r.event_id)?-1:plan.slots.find(s=>s.refs.some(f=>f.eventId===r.event_id)).slot,planned=slots.find(s=>s.slot===slot).plannedAt;
  need(Number.isSafeInteger(r.created_at_ms)&&r.created_at_ms>=planned&&r.created_at_ms-planned<=15000&&r.updated_at_ms>=r.created_at_ms&&r.updated_at_ms<=observedAt,'SCHEDULED_ENDURANCE_CREATION');
  if(slot<0)continue;
  const elapsed=r.updated_at_ms-planned;need(elapsed<=plan.objectivesMs[r.priority],'SCHEDULED_ENDURANCE_LATENCY');(groups[r.project+':'+r.priority]??=[]).push(elapsed);
 }
 const ce=consumerEvidence;
 need(ce?.retrieval?.status==='VISIBLE_RESULTS_EXHAUSTED'&&ce.counts?.correlated>0&&ce.counts.incomplete===0&&ce.counts.conflicting===0&&ce.counts.invalid===0&&ce.invalidEvents===0&&ce.outOfScope===0,'SCHEDULED_ENDURANCE_CONSUMER_COVERAGE');
 need(ce.invocations.every(i=>i.outcome==='ok'&&i.timing.status==='observed'&&i.retried===0&&i.contended===0&&i.staleReconciled===0)&&ce.invocations.reduce((n,i)=>n+i.acked,0)===214&&ce.invocations.reduce((n,i)=>n+i.claimed,0)===107,'SCHEDULED_ENDURANCE_CONSUMER_OUTCOME');
 need(cleanup?.disabled===true&&cleanup?.cronRemoved===true&&cleanup?.activeJobs===0&&cleanup?.sourceCounts&&Object.values(cleanup.sourceCounts).every(n=>n===0)&&cleanup?.dlqUnchanged===true&&cleanup?.publicUrls===false,'SCHEDULED_ENDURANCE_TEARDOWN');
 return {status:'PROLONGED_SCHEDULED_ENDURANCE_PASS',runId:plan.runId,nominalStart:window.start,observedThrough:observedAt,observationMs:observedAt-window.start,slots:24,missedSlots:0,measuredJobs:104,warmupJobs:3,acceptedOnce:107,publishedJobs:107,ackedReferences:214,maxArrivalLatenessMs:Math.max(...slots.map(s=>s.latenessMs)),slotEvidence:slots,
  groups:Object.entries(groups).map(([group,values])=>{values.sort((a,b)=>a-b);return {group,count:values.length,p50Ms:values[Math.ceil(values.length*.5)-1],p95Ms:values[Math.ceil(values.length*.95)-1],maxMs:values.at(-1)};}),sampling:ce.sampling,interpretation:'FINITE_NATIVE_SYNTHETIC_PROFILE; NO REAL_PROVIDER_DELIVERY_OR_POPULATION_SLA'};
}
