import {createHash} from 'node:crypto';
import {makeTrace} from './async-open-trace.mjs';
import {makeWave} from './async-endurance.mjs';

/** Fixed, small prolonged profile. Existing short-trace limits stay unchanged.
 * The caller schedules admissions independently of consumer completion and
 * checkpoints intent before each mutation. No provider or public endpoint. */
export function makeNativeEndurancePlan(runId){
 const trace=makeTrace(runId,24);
 const slots=trace.map((refs,slot)=>({slot,refs:slot%6?refs:[...refs,...['critical','transactional'].map(priority=>({
  project:'fixture',channel:'telegram',priority,eventId:createHash('sha256').update(runId+':witness:'+slot+':'+priority).digest('hex')
 }))]}));
 return {schemaVersion:1,runId,slots,warmup:makeWave(runId,0),intervalMs:60000,maxLatenessMs:15000,
  observationMs:24*60000,activationMs:35*60000,propagationBufferMs:90000,drainMs:120000,
  measuredJobs:104,totalJobs:107,totalReferences:214,objectivesMs:{critical:30000,transactional:120000,bulk:600000}};
}

/** Native Cloudflare resource adapter. This function is self-contained so an
 * authenticated connector can call it directly with its request capability.
 * Its only inputs are a reviewed finite plan, fixed action and prior receipt;
 * it accepts no code, shell, arbitrary SQL, endpoint, credential or recipient.
 * A failed/ambiguous mutation must be reconciled, never automatically retried. */
export async function nativeEnduranceStep(input,request){
 const require=(ok,code)=>{if(!ok)throw Error(code);};
 const {plan,action,state={},slot}=input??{};
 require(plan?.schemaVersion===1&&/^[a-f0-9]{32}$/.test(plan.runId)&&plan.intervalMs===60000&&plan.maxLatenessMs===15000&&
  plan.observationMs===1440000&&plan.activationMs===2100000&&plan.propagationBufferMs===90000&&plan.drainMs===120000&&
  plan.measuredJobs===104&&plan.totalJobs===107&&plan.totalReferences===214&&plan.slots?.length===24&&plan.warmup?.length===3,'INVALID_NATIVE_PLAN');
 const projects=['fixture','fixture-noisy','fixture-quiet-a','fixture-quiet-b'],lanes=['critical','transactional','bulk'];
 const all=[...plan.warmup,...plan.slots.flatMap(s=>s.refs)];
 require(all.length===107&&new Set(all.map(r=>r.eventId)).size===107&&all.every(r=>projects.includes(r.project)&&r.channel==='telegram'&&lanes.includes(r.priority)&&/^[a-f0-9]{64}$/.test(r.eventId))&&
  plan.slots.every((s,i)=>s.slot===i&&s.refs.length===(i%6?4:6)&&s.refs.filter(r=>r.priority==='bulk').length===4)&&
  JSON.stringify(plan.objectivesMs)===JSON.stringify({critical:30000,transactional:120000,bulk:600000}),'INVALID_NATIVE_PLAN');
 require(['inspect','activate','warmup','admit','observe','disable','reconcile'].includes(action),'INVALID_NATIVE_ACTION');
 const account='28007ba3301ed34cfeb04c2a19b68e9f',database='6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad';
 const base='/accounts/'+account,w=base+'/workers/scripts/trigenys-notify-async-staging',d1=base+'/d1/database/'+database+'/query';
 const ids={critical:'68219d148849479bbb2f5d79dc42c885',transactional:'fde8a896f94843f59c24fd72f509bdeb',bulk:'fa8f9ba1ae7f4d6f8283c1e93abbd2b8'};
 const dlqs={critical:['71f01ea33531443ca73346577192aa60',2],transactional:['519446e33a0843cea37b63b1c9c23db9',2],bulk:['892d486101e24d45afccfdbdc4489560',59]};
 const cost={rowsRead:0,rowsWritten:0,queries:0};
 const call=async(method,path,body)=>{const r=await request({method,path,...(body===undefined?{}:{body})});require(r?.success===true,'NATIVE_API_FAILURE');return r.result;};
 const get=path=>call('GET',path);
 async function query(sql,params=[]){
  const rows=await call('POST',d1,{sql,params});
  require(rows?.length===1&&rows[0].success===true&&Array.isArray(rows[0].results),'NATIVE_D1_UNKNOWN');
  cost.queries++;for(const key of ['rows_read','rows_written'])require(Number.isSafeInteger(rows[0].meta?.[key])&&rows[0].meta[key]>=0,'NATIVE_D1_COST_UNKNOWN');
  cost.rowsRead+=rows[0].meta.rows_read;cost.rowsWritten+=rows[0].meta.rows_written;return rows[0];
 }
 const scope=JSON.stringify(all.map(r=>r.project+':'+r.eventId));
 const scoped="channel='telegram' AND (project||':'||event_id) IN (SELECT value FROM json_each(?1))";
 const at=Date.now();
 const [settings,deployments,cron,urls]=await Promise.all([get(w+'/settings'),get(w+'/deployments'),get(w+'/schedules'),get(w+'/subdomain')]);
 const bindings=settings.bindings,flag=bindings?.find(b=>b.name==='NOTIFY_ASYNC_STAGING_ENABLED')?.text,deployment=deployments.deployments?.[0];
 require(bindings?.length===5&&new Set(bindings.map(b=>b.name)).size===5&&bindings.some(b=>b.name==='NOTIFY_DB'&&b.type==='d1'&&b.id===database)&&
  bindings.some(b=>b.name==='NOTIFY_ASYNC_STAGING_ENABLED'&&b.type==='plain_text')&&lanes.every(p=>bindings.some(b=>b.name==='NOTIFY_ASYNC_'+p.toUpperCase()&&b.type==='queue'&&b.queue_name==='notify-async-'+p+'-staging'))&&
  cron.schedules?.length===0&&urls.enabled===false&&urls.previews_enabled===false,'NATIVE_ISOLATION_DRIFT');
 require(typeof deployment?.id==='string'&&deployment.versions?.length===1&&deployment.versions[0].percentage===100,'NATIVE_DEPLOYMENT_UNKNOWN');
 const pin={id:deployment.id,version:deployment.versions[0].version_id};
 if(action!=='inspect'&&action!=='activate')require(pin.id===state.deployment?.id&&pin.version===state.deployment?.version,'NATIVE_DEPLOYMENT_DRIFT');
 if(action!=='inspect'&&action!=='activate')require(flag===state.lease&&/^until:[0-9]{13}$/.test(flag)&&at<Number(flag.slice(6)),'NATIVE_LEASE_DRIFT');
 const metrics={};
 for(const p of lanes){
  const [source,dead]=await Promise.all([get(base+'/queues/'+ids[p]+'/metrics'),get(base+'/queues/'+dlqs[p][0]+'/metrics')]);
  require(Number.isSafeInteger(source.backlog_count)&&source.backlog_count>=0&&Number.isSafeInteger(dead.backlog_count),'NATIVE_METRICS_UNKNOWN');
  require(dead.backlog_count===dlqs[p][1],'NATIVE_DLQ_DRIFT');metrics[p]=source;
 }
 const active=(await query("SELECT count(*) AS active FROM notify_async_jobs WHERE state IN ('pending','sending')")).results[0]?.active;
 const rows=(await query('SELECT project,channel,event_id,priority,payload_hash,event_id=payload_hash AS owned,state,attempts,created_at_ms,expires_at_ms,updated_at_ms,sealed_payload IS NULL AS scrubbed,publish_token IS NULL AS publish_cleared,delivery_token IS NULL AS token_cleared,delivery_deadline_ms FROM notify_async_jobs WHERE '+scoped,[scope])).results;
 require(Number.isSafeInteger(active)&&active>=0&&rows.every(r=>all.some(f=>f.project===r.project&&f.channel===r.channel&&f.eventId===r.event_id&&f.priority===r.priority)&&r.owned===1),'NATIVE_LEDGER_SCOPE');
 require(active===rows.filter(r=>r.state==='pending'||r.state==='sending').length,'NATIVE_FOREIGN_ACTIVE_WORK');
 const snapshot={observedAt:Date.now(),flag,deployment:pin,metrics,active,rows,cost};
 if(action==='inspect'){
  require(flag==='false'&&active===0&&lanes.every(p=>metrics[p].backlog_count===0)&&rows.length===0,'NATIVE_STAGING_NOT_IDLE');
  const collisions=await query('SELECT event_id FROM notify_async_jobs WHERE event_id IN (SELECT value FROM json_each(?1)) UNION ALL SELECT event_id FROM notify_async_dedup_archive WHERE event_id IN (SELECT value FROM json_each(?1))',[JSON.stringify(all.map(r=>r.eventId))]);
  require(collisions.results.length===0,'NATIVE_ID_COLLISION');
  const policies={critical:{concurrency:2,wait:1000},transactional:{concurrency:2,wait:2000},bulk:{concurrency:1,wait:5000}};
  for(const p of lanes){const q=await get(base+'/queues/'+ids[p]);require(q.queue_name==='notify-async-'+p+'-staging'&&q.settings?.delivery_paused===false&&q.settings?.delivery_delay===0&&q.producers?.length===1&&q.producers[0].script==='trigenys-notify-async-staging'&&q.consumers?.length===1&&q.consumers[0].script==='trigenys-notify-async-staging'&&q.consumers[0].dead_letter_queue==='notify-async-'+p+'-staging-dlq'&&q.consumers[0].settings?.max_concurrency===policies[p].concurrency&&q.consumers[0].settings?.max_retries===3&&q.consumers[0].settings?.max_wait_time_ms===policies[p].wait,'NATIVE_QUEUE_POLICY_DRIFT');}
  return {...snapshot,status:'PREFLIGHT_PASS'};
 }
 if(action==='activate'){
  require(flag==='false'&&active===0&&rows.length===0&&lanes.every(p=>metrics[p].backlog_count===0)&&pin.id===state.initialDeployment?.id&&pin.version===state.initialDeployment?.version,'NATIVE_ACTIVATION_DRIFT');
  const lease='until:'+(Date.now()+plan.activationMs),form=new FormData();
  form.append('settings',new Blob([JSON.stringify({bindings:bindings.map(b=>b.name==='NOTIFY_ASYNC_STAGING_ENABLED'?{...b,text:lease}:b)})],{type:'application/json'}));
  await call('PATCH',w+'/settings',form);
  const [s,d]=await Promise.all([get(w+'/settings'),get(w+'/deployments')]);
  require(s.bindings?.find(b=>b.name==='NOTIFY_ASYNC_STAGING_ENABLED')?.text===lease,'NATIVE_ACTIVATION_UNKNOWN');
  const version=d.deployments?.[0];require(version?.versions?.length===1&&version.versions[0].percentage===100,'NATIVE_DEPLOYMENT_UNKNOWN');
  return {...snapshot,status:'ACTIVATED',lease,activatedAt:Date.now(),deployment:{id:version.id,version:version.versions[0].version_id}};
 }
 if(action==='observe')return {...snapshot,status:'OBSERVED'};
 if(action==='disable'){
  require(active===0&&lanes.every(p=>metrics[p].backlog_count===0),'NATIVE_NOT_DRAINED');
  const form=new FormData();form.append('settings',new Blob([JSON.stringify({bindings:bindings.map(b=>b.name==='NOTIFY_ASYNC_STAGING_ENABLED'?{...b,text:'false'}:b)})],{type:'application/json'}));
  await call('PATCH',w+'/settings',form);const s=await get(w+'/settings');
  require(s.bindings?.find(b=>b.name==='NOTIFY_ASYNC_STAGING_ENABLED')?.text==='false','NATIVE_DISABLE_UNKNOWN');
  return {...snapshot,status:'DRAINED_AND_DISABLED',disabled:true,dlqUnchanged:true};
 }
 if(action==='reconcile'){
  // Recovery never removes a tombstone or replays an ambiguous publication.
  // Only owned pending rows can expire; sending claims remain observable.
  require(state.aborted===true||Date.now()>=Number(state.deadline),'NATIVE_RECOVERY_TOO_EARLY');
  await query("UPDATE notify_async_jobs SET state='expired',sealed_payload=NULL,publish_token=NULL,updated_at_ms=?2 WHERE "+scoped+" AND state='pending' AND payload_hash=event_id",[scope,Date.now()]);
  return {...snapshot,status:'OWNED_PENDING_RECONCILED_REOBSERVE_REQUIRED'};
 }
 let refs,plannedAt;
 if(action==='warmup'){
  require(rows.length===0&&Date.now()>=state.activatedAt+plan.propagationBufferMs,'NATIVE_WARMUP_NOT_READY');
  refs=plan.warmup;plannedAt=Date.now();
 }else{
  require(Number.isInteger(slot)&&slot>=0&&slot<24&&Number.isSafeInteger(state.startedAt)&&Number.isSafeInteger(state.deadline),'NATIVE_SLOT_INVALID');
  plannedAt=state.startedAt+slot*plan.intervalMs;
  require(at>=plannedAt&&at-plannedAt<=plan.maxLatenessMs,'NATIVE_ARRIVAL_MISSED');
  refs=plan.slots[slot].refs;
  const previous=[...plan.warmup,...plan.slots.slice(0,slot).flatMap(s=>s.refs)];
  require(rows.length===previous.length&&previous.every(f=>rows.some(r=>r.project===f.project&&r.event_id===f.eventId)),'NATIVE_PREVIOUS_SLOT_UNKNOWN');
 }
 require(refs.every(r=>!rows.some(x=>x.event_id===r.eventId)),'NATIVE_SLOT_ALREADY_STARTED');
 require(Number.isSafeInteger(state.deadline)&&state.deadline>Date.now()+60000&&state.deadline<Number(flag.slice(6)),'NATIVE_DEADLINE_INVALID');
 // Exact existing persistJob conditional INSERT and current capacity limits.
 const intake=`INSERT INTO notify_async_jobs
    (project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms)
    SELECT ?1,?2,?3,?4,?5,?6,'pending',?7,?8,?9,?9,?9
    WHERE (SELECT count(*) FROM notify_async_jobs WHERE project=?1 AND state IN ('pending','sending'))<?10
      AND (SELECT count(*) FROM notify_async_jobs WHERE priority=?4 AND state IN ('pending','sending'))<?11
    ON CONFLICT(project,channel,event_id) DO NOTHING RETURNING state`;
 const startedAt=at;
 for(const r of refs){
  const result=await query(intake,[r.project,r.channel,r.eventId,r.priority,r.eventId,'v1.test.AAAA.AAAA',startedAt,state.deadline,startedAt,r.priority==='critical'?100:90,1000]);
  require(result.results.length===1&&result.results[0].state==='pending','NATIVE_ADMISSION_REFUSED');
 }
 const selection=`UPDATE notify_async_jobs SET publish_token=?3,publish_after_ms=?4,updated_at_ms=?2
      WHERE rowid=(SELECT candidate.rowid FROM notify_async_jobs AS candidate WHERE candidate.priority=?1 AND candidate.state='pending'
        AND candidate.channel='telegram' AND (candidate.project||':'||candidate.event_id) IN (SELECT value FROM json_each(?5))
        AND candidate.due_at_ms<=?2 AND candidate.publish_after_ms<=?2 AND candidate.expires_at_ms>?2
        ORDER BY (SELECT count(*) FROM notify_async_jobs AS active
          WHERE active.project=candidate.project AND active.priority=candidate.priority
          AND active.state IN ('pending','sending')
          AND (active.state='sending' OR (active.state='pending' AND active.due_at_ms<=?2
            AND active.expires_at_ms>?2 AND active.publish_after_ms>?2))),
          candidate.due_at_ms,candidate.created_at_ms,candidate.rowid LIMIT 1)
      RETURNING project,channel,event_id,priority`;
 const publications=[];
 for(const p of lanes)for(let i=0;i<(p==='bulk'?4:1);i++){
  const stamp=Date.now(),token=plan.runId+':'+(action==='warmup'?'warmup':slot)+':'+p+':'+i;
  const found=(await query(selection,[p,stamp,token,stamp+60000,scope])).results;
  require(found.length<=1,'NATIVE_SELECTION_UNKNOWN');if(!found.length)break;
  const r=found[0];require(refs.some(x=>x.project===r.project&&x.eventId===r.event_id&&x.priority===r.priority),'NATIVE_UNEXPECTED_OLD_PUBLICATION');
  const ref={project:r.project,channel:'telegram',eventId:r.event_id,priority:p};
  await call('POST',base+'/queues/'+ids[p]+'/messages/batch',{messages:[{content_type:'json',body:ref},{content_type:'json',body:ref}]});
  await query("UPDATE notify_async_jobs SET publish_token=NULL,publish_after_ms=?5 WHERE project=?1 AND channel=?2 AND event_id=?3 AND state='pending' AND publish_token=?4",[r.project,'telegram',r.event_id,token,Date.now()+300000]);
  publications.push(ref);
 }
 require(publications.length===refs.length,'NATIVE_PUBLICATION_INCOMPLETE');
 return {...snapshot,status:action==='warmup'?'WARMUP_PUBLISHED':'SLOT_PUBLISHED',slot:action==='warmup'?null:slot,plannedAt,startedAt,
  completedAt:Date.now(),startLatenessMs:startedAt-plannedAt,admitted:refs.length,references:refs.length*2,publications};
}

export function summarizeNativeEndurance(plan,{state,slots,observations,cleanup}={}){
 const fail=code=>{throw Error(code);};
 if(!state||!Array.isArray(slots)||slots.length!==24||!Array.isArray(observations)||!observations.length)fail('NATIVE_ENDURANCE_INCOMPLETE');
 for(let i=0;i<24;i++){
  const s=slots[i],at=state.startedAt+i*plan.intervalMs;
  if(s.status!=='SLOT_PUBLISHED'||s.slot!==i||s.plannedAt!==at||s.startedAt<at||s.startedAt-at>plan.maxLatenessMs||s.admitted!==plan.slots[i].refs.length||s.references!==2*s.admitted)fail('NATIVE_ENDURANCE_ARRIVAL_FAILURE');
 }
 const last=observations.at(-1),all=[...plan.warmup,...plan.slots.flatMap(s=>s.refs)],seen=new Set();
 if(last.observedAt<state.startedAt+plan.observationMs||last.rows?.length!==all.length||last.active!==0||!Object.values(last.metrics).every(m=>m.backlog_count===0))fail('NATIVE_ENDURANCE_DRAIN_FAILURE');
 const groups={};
 for(const row of last.rows){
  const r=all.find(f=>f.project===row.project&&f.eventId===row.event_id&&f.channel===row.channel&&f.priority===row.priority);
  const key=row.project+':'+row.channel+':'+row.event_id;
  if(!r||seen.has(key)||row.state!=='accepted'||row.attempts!==1||row.owned!==1||row.scrubbed!==1||row.publish_cleared!==1||row.token_cleared!==1||row.delivery_deadline_ms!==null||row.expires_at_ms!==state.deadline)fail('NATIVE_ENDURANCE_LEDGER_FAILURE');
  seen.add(key);
  const slot=plan.slots.find(s=>s.refs.some(f=>f.eventId===r.eventId));
  if(!slot)continue;
  const admission=slots[slot.slot],latency=row.updated_at_ms-admission.plannedAt;
  if(row.created_at_ms!==admission.startedAt||latency<0||latency>plan.objectivesMs[r.priority]||row.updated_at_ms>last.observedAt)fail('NATIVE_ENDURANCE_LATENCY_FAILURE');
  (groups[r.project+':'+r.priority]??=[]).push(latency);
 }
 if(cleanup?.disabled!==true||cleanup?.dlqUnchanged!==true)fail('NATIVE_ENDURANCE_CLEANUP_FAILURE');
 return {status:'PROLONGED_NATIVE_ENDURANCE_PASS',runId:plan.runId,startedAt:state.startedAt,observedThrough:last.observedAt,
  observationMs:last.observedAt-state.startedAt,slots:24,missedSlots:0,failedSlots:0,measuredJobs:104,warmupJobs:3,references:214,
  groups:Object.entries(groups).map(([group,values])=>{values.sort((a,b)=>a-b);return {group,count:values.length,p50Ms:values[Math.ceil(values.length*.5)-1],p95Ms:values[Math.ceil(values.length*.95)-1],maxMs:values.at(-1)};}),
  interpretation:'FINITE_SYNTHETIC_WARMED_PROFILE_NOT_REAL_PROVIDER_DELIVERY_OR_POPULATION_CAPACITY'};
}
