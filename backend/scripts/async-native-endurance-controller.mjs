/** Host-side controller. Progress is synchronous and never awaited: a UI
 * handoff must not suspend the independent arrival clock. The request port
 * still owns a strict finite native resource adapter; no remote code server. */
export async function runNativeEnduranceCampaign(j,port,{now=Date.now,wait=ms=>new Promise(r=>setTimeout(r,ms)),onProgress=()=>{},checkpoint=async()=>{}}={}){
 const need=(ok,code)=>{if(!ok)throw Error(code);};
 const progress=value=>{const pending=onProgress(value);need(!pending||typeof pending.then!=='function','ASYNC_PROGRESS_CALLBACK_FORBIDDEN');};
 need(j.latestObservation?.active===0&&j.latestObservation.rows?.length===3&&j.latestObservation.rows.every(r=>r.state==='accepted'&&r.attempts===1&&r.scrubbed===1),'WARMUP_NOT_VERIFIED');
 need(typeof port.step==='function'&&typeof port.usage==='function','INVALID_CONTROLLER_PORT');
 j.state.startedAt=now()+5000;
 need(j.state.startedAt+j.plan.observationMs+j.plan.drainMs<j.state.deadline,'INSUFFICIENT_CAMPAIGN_WINDOW');
 j.phase='MEASURED_RUNNING';j.slots=[];j.observations=[];j.operationTimings=[];
 const until=async t=>{while(now()<t)await wait(Math.min(20000,t-now()));};
 const step=async(action,slot)=>{const started=now();const result=await port.step(action,slot);j.operationTimings.push({action,slot:slot??null,startedAt:started,completedAt:now()});return result;};
 function validate(d){
  const expected=[...j.plan.warmup,...j.plan.slots.slice(0,j.slots.length).flatMap(s=>s.refs)];
  need(d.rows.length===expected.length&&d.rows.every(r=>expected.some(f=>f.project===r.project&&f.eventId===r.event_id&&f.priority===r.priority)),'CAMPAIGN_ROW_SCOPE_OR_COUNT');
  for(const r of d.rows){
   const warm=j.plan.warmup.some(f=>f.eventId===r.event_id),n=warm?null:j.plan.slots.find(s=>s.refs.some(f=>f.eventId===r.event_id))?.slot,receipt=warm?j.warmup:j.slots[n];
   need(receipt&&['pending','sending','accepted'].includes(r.state)&&r.owned===1&&r.expires_at_ms===j.state.deadline&&r.created_at_ms===receipt.startedAt&&Number.isInteger(r.attempts)&&r.attempts>=0&&r.attempts<=1,'CAMPAIGN_LEDGER_INVARIANT');
   if(r.state==='accepted')need(r.attempts===1&&r.scrubbed===1&&r.token_cleared===1&&r.publish_cleared===1&&r.delivery_deadline_ms===null&&r.updated_at_ms>=r.created_at_ms&&r.updated_at_ms<=d.observedAt,'CAMPAIGN_TERMINAL_INVARIANT');
   if(!warm)need((r.state==='accepted'?r.updated_at_ms:d.observedAt)-receipt.plannedAt<=j.plan.objectivesMs[r.priority],'CAMPAIGN_LATENCY_OBJECTIVE');
  }
 }
 async function observe(){
  const d=await step('observe');validate(d);j.latestObservation=d;
  const s={observedAt:d.observedAt,status:d.status,found:d.rows.length,accepted:d.rows.filter(r=>r.state==='accepted').length,active:d.active,sourceCounts:Object.fromEntries(Object.entries(d.metrics).map(([p,m])=>[p,m.backlog_count])),cost:d.cost};
  j.observations.push(s);await checkpoint(j);return s;
 }
 await checkpoint(j);progress({phase:j.phase,start:j.state.startedAt,end:j.state.startedAt+j.plan.observationMs});
 for(let slot=0;slot<24;slot++){
  await until(j.state.startedAt+slot*60000);
  const d=await step('admit',slot);need(d.status==='SLOT_PUBLISHED','SLOT_RECEIPT_INVALID');
  const {rows,metrics,active,flag,...receipt}=d;j.slots.push({...receipt,previousRowsCount:rows.length});await checkpoint(j);
  progress({phase:'SLOT_ADMITTED',slot:slot+1,slots:24,measuredJobs:j.slots.reduce((n,s)=>n+s.admitted,0),latenessMs:d.startLatenessMs});
  await until(j.state.startedAt+slot*60000+20000);const a=await observe();progress({phase:'LEDGER_OBSERVATION',slot:slot+1,...a});
  await until(j.state.startedAt+slot*60000+45000);const b=await observe();
  if(slot%6===5){const u=await port.usage();progress({phase:'BUDGET_VERIFIED',slot:slot+1,totals:u.totals});}
  progress({phase:'SLOT_OBSERVED',slot:slot+1,accepted:b.accepted,active:b.active,sourceCounts:b.sourceCounts});
 }
 await until(j.state.startedAt+j.plan.observationMs);let last=await observe();
 const end=Math.min(j.state.deadline-10000,now()+j.plan.drainMs);
 while((last.active>0||Object.values(last.sourceCounts).some(n=>n!==0))&&now()<end){await until(now()+5000);last=await observe();}
 need(last.accepted===107&&last.active===0&&Object.values(last.sourceCounts).every(n=>n===0),'FINAL_DRAIN_NOT_ESTABLISHED');
 j.observations.push(j.latestObservation);await port.usage();j.cleanup=await step('disable');
 need(j.cleanup.status==='DRAINED_AND_DISABLED'&&j.cleanup.disabled===true,'FINAL_DISABLE_UNVERIFIED');
 j.phase='COMPLETED_PENDING_OFFLINE_VALIDATION';await checkpoint(j);progress({phase:j.phase,slots:j.slots.length,accepted:last.accepted,disabled:true});return j;
}
