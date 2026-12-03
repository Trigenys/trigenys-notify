import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {expectedNames,inspectBroker} from './async-broker-health.mjs';
import {inspectUsage,inspectAccountDay,assertTraceHeadroom} from './async-usage.mjs';
import {makeTrace} from './async-open-trace.mjs';
import {LANES,runEndurance,makeWave,WAVE_TOTAL} from './async-endurance.mjs';

const ACCOUNT='28007ba3301ed34cfeb04c2a19b68e9f';
const DATABASE='6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad';
const FLAG='NOTIFY_ASYNC_STAGING_ENABLED';
const WINDOW=18*60000;
const require=(condition,code)=>{if(!condition)throw Error(code);};
const bindingNames=[FLAG,'NOTIFY_DB',...LANES.map(p=>'NOTIFY_ASYNC_'+p.toUpperCase())];
const sourceName=p=>'notify-async-'+p+'-staging';

export function validateScope(config){
 expectedNames(config);
 require(config.account_id===ACCOUNT&&config.d1_databases?.length===1&&
 config.d1_databases[0].binding==='NOTIFY_DB'&&config.d1_databases[0].database_id===DATABASE,'WRONG_STAGING_SCOPE');
}
export function validateBindings(bindings,flag){
 require(Array.isArray(bindings)&&bindings.length===bindingNames.length&&
 new Set(bindings.map(b=>b.name)).size===bindingNames.length&&bindingNames.every(n=>bindings.some(b=>b.name===n)),'BINDING_DRIFT');
 require(bindings.some(b=>b.name==='NOTIFY_DB'&&b.type==='d1'&&b.id===DATABASE),'D1_DRIFT');
 require(bindings.some(b=>b.name===FLAG&&b.type==='plain_text'&&b.text===flag),'FLAG_DRIFT');
 for(const p of LANES)require(bindings.some(b=>b.name==='NOTIFY_ASYNC_'+p.toUpperCase()&&b.type==='queue'&&b.queue_name===sourceName(p)),'QUEUE_BINDING_DRIFT');
}
export function nativeCounts(report,{requireAge=true}={}){
 require(report.queues?.length===6&&new Set(report.queues.map(q=>q.name)).size===6,'METRICS_INCOMPLETE');
 for(const p of LANES)for(const dlq of [false,true]){
   const q=report.queues.find(x=>x.name===sourceName(p)+(dlq?'-dlq':''));
   require(q&&q.priority===p&&q.dlq===dlq&&!q.unavailable&&Number.isSafeInteger(q.count)&&q.count>=0,'METRICS_INCOMPLETE');
   require(!requireAge||dlq||q.count===0||(Number.isSafeInteger(q.oldestAgeMs)&&q.oldestAgeMs>=0),'METRICS_AGE_UNKNOWN');
 }
 return Object.fromEntries(report.queues.map(q=>[q.name,q.count]));
}
export function checkDlq(current,baseline){
 for(const p of LANES){const name=sourceName(p)+'-dlq';require(current[name]===baseline[name],'DLQ_CHANGED');}
}
/** Re-read only transient age gaps; missing counters and DLQ drift remain hard stops.
 * Every successful counter observation is checked against the baseline, including
 * observations with missing age. No publications or state writes in this helper. */
export async function readQualificationCounts(inspect,{baseline=null,wait=sleep,onGap=()=>{}}={}){
 for(let attempt=0;attempt<3;attempt++){
   const report=await inspect();
   const counts=nativeCounts(report,{requireAge:false});
   if(baseline)checkDlq(counts,baseline);
   try{return nativeCounts(report);}
   catch(e){
     if(e.message!=='METRICS_AGE_UNKNOWN')throw e;
     await onGap({attempt:attempt+1,queues:report.queues.filter(q=>!q.dlq&&q.count>0&&q.oldestAgeMs===null).map(q=>({name:q.name,count:q.count}))});
     if(attempt===2)throw e;
     await wait(1000);
   }
 }
 throw Error('METRICS_AGE_UNKNOWN');
}
export function createRemote(config,token,{http=fetch,now=Date.now,wait=sleep,onMetricGap=()=>{},trace=null}={}){
 validateScope(config);require(typeof token==='string'&&token.trim(),'EXISTING_CREDENTIAL_REQUIRED');
 const base='https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT;
 const worker='/workers/scripts/'+config.name;
 let lease=null, baseline=null, queues=null, initial=null, initialDeployment=null, activeDeployment=null;
 const owned=new Map();
 const traceRefs=trace?makeTrace(trace.runId,trace.slots):null;
 const traceExpected=traceRefs?new Map(traceRefs.flat().map(r=>[r.eventId,r])):null;
 if(trace)require(typeof trace.publishDue==='function'&&typeof trace.expectedDeployment?.id==='string'&&typeof trace.expectedDeployment?.version==='string'&&trace.expectedDlq&&Object.keys(trace.expectedDlq).length===3&&LANES.every(p=>Number.isSafeInteger(trace.expectedDlq[p])&&trace.expectedDlq[p]>=0),'TRACE_PIN_REQUIRED');
 let traceSlot=0,ambiguousWrite=false;const traceSent=new Set();
 async function request(path,method='GET',body){
   const form=body instanceof FormData;
   const r=await http(base+path,{method,headers:{Authorization:'Bearer '+token,accept:'application/json',...(!form&&body?{'content-type':'application/json'}:{})},redirect:'manual',signal:AbortSignal.timeout(12000),...(body?{body:form?body:JSON.stringify(body)}:{})});
   require(r.ok,'CLOUDFLARE_HTTP_FAILURE');
   const b=await r.json();require(b.success===true,'CLOUDFLARE_API_FAILURE');return b.result;
 }
 async function query(sql,params=[]){
   const r=await request('/d1/database/'+DATABASE+'/query','POST',{sql,params});
   require(Array.isArray(r)&&r.length===1&&r[0].success===true&&Array.isArray(r[0].results),'D1_QUERY_FAILED');
   return r[0].results;
 }
 async function traceWrite(path,method,body){
   try{return await request(path,method,body);}catch(e){ambiguousWrite=true;throw e;}
 }
 async function traceQuery(sql,params){
   require(params.length<=100,'TRACE_SQL_BOUND');
   const r=await traceWrite('/d1/database/'+DATABASE+'/query','POST',{sql,params});
   if(!(Array.isArray(r)&&r.length===1&&r[0].success===true&&Array.isArray(r[0].results))){ambiguousWrite=true;throw Error('D1_QUERY_FAILED');}
   return r[0].results;
 }
 async function active(){
   const r=await query("SELECT count(*) AS n FROM notify_async_jobs WHERE state IN ('pending','sending')");
   require(r.length===1&&Number.isSafeInteger(r[0].n)&&r[0].n>=0,'D1_COUNT_UNKNOWN');return r[0].n;
 }
 const inspect=()=>inspectBroker(config,token,http,now);
 async function counts(){return readQualificationCounts(inspect,{baseline,wait,onGap:onMetricGap});}
 // Cleanup can establish zero backlog without a nonzero message's age.
 // Never accept missing or invalid counters as zero.
 async function cleanupCounts(){return nativeCounts(await inspect(),{requireAge:false});}
 const empty=c=>LANES.every(p=>c[sourceName(p)]===0);
 async function settings(flag){
   const [s,c,u]=await Promise.all([request(worker+'/settings'),request(worker+'/schedules'),request(worker+'/subdomain')]);
   validateBindings(s.bindings,flag);
   require(Array.isArray(c.schedules)&&c.schedules.length===0&&u.enabled===false&&u.previews_enabled===false,'ISOLATION_DRIFT');
   return s.bindings;
 }
 async function deployment(){
   const d=(await request(worker+'/deployments')).deployments?.[0];
   require(d&&typeof d.id==='string'&&d.versions?.length===1&&d.versions[0].percentage===100&&typeof d.versions[0].version_id==='string','DEPLOYMENT_UNKNOWN');
   return {id:d.id,version:d.versions[0].version_id};
 }
 const sameDeployment=(a,b)=>a&&b&&a.id===b.id&&a.version===b.version;
 async function discover(){
   const wanted=expectedNames(config),found=new Map();
   for(let page=1;page<=20;page++){
     const list=await request('/queues?page='+page+'&per_page=100');
     require(Array.isArray(list),'QUEUE_LIST_UNKNOWN');
     for(const q of list)if(wanted.includes(q.queue_name)){
       require(!found.has(q.queue_name)&&/^[a-f0-9]{32}$/.test(q.queue_id),'QUEUE_ID_UNKNOWN');found.set(q.queue_name,q.queue_id);
     }
     if(list.length<100)break;
   }
   require(found.size===6&&new Set(found.values()).size===6,'QUEUE_TOPOLOGY_INCOMPLETE');return found;
 }
 async function patch(bindings){
   const body=new FormData();
   body.append('settings',new Blob([JSON.stringify({bindings})],{type:'application/json'}));
   await request(worker+'/settings','PATCH',body);
 }
 async function traceGuard(){
   require(sameDeployment(initialDeployment,trace.expectedDeployment),'TRACE_DEPLOYMENT_PIN_MISMATCH');
   for(const p of LANES)require(baseline[sourceName(p)+'-dlq']===trace.expectedDlq[p],'TRACE_DLQ_PIN_MISMATCH');
   for(const p of LANES){
     const q=await request('/queues/'+queues.get(sourceName(p)));
     const policy=config.queues.consumers.find(c=>c.queue===sourceName(p));
     require(q.queue_name===sourceName(p)&&q.settings?.delivery_paused!==true&&q.settings?.delivery_delay===0&&
       q.consumers?.length===1&&q.producers?.length===1&&q.consumers[0].script===config.name&&q.producers[0].script===config.name&&
       q.consumers[0].dead_letter_queue===policy.dead_letter_queue&&
       q.consumers[0].settings?.max_concurrency===policy.max_concurrency&&q.consumers[0].settings?.max_retries===policy.max_retries,'TRACE_QUEUE_DRIFT');
   }
   const account=await inspectAccountDay(config,token,http,now());assertTraceHeadroom(account);return account;
 }
 async function plan(){
   initial=await settings('false');initialDeployment=await deployment();
   queues=await discover();
   baseline=await counts();
   require(empty(baseline)&&await active()===0,'STAGING_NOT_IDLE');
   const account=trace?await traceGuard():null;
   return {baseline,deployment:initialDeployment,usage:await inspectUsage(config,token,http,now()),jobs:trace?traceExpected.size:111,references:trace?traceExpected.size:222,windowMs:WINDOW,...(trace?{account}: {})};
 }
 async function enable(){
   require(initial&&baseline&&queues&&!lease,'PLAN_REQUIRED');
   // Re-read immediately before mutation; never overwrite unrelated bindings.
   if(trace)await traceGuard();
   const latest=await settings('false');
   require(sameDeployment(initialDeployment,await deployment()),'DEPLOYMENT_DRIFT');
   const current=await counts();checkDlq(current,baseline);
   require(empty(current)&&await active()===0,'STAGING_NOT_IDLE');
   lease='until:'+(now()+WINDOW);
   // Record intent before PATCH so a lost response can be reconciled in cleanup.
   try{await patch(latest.map(b=>b.name===FLAG?{...b,text:lease}:b));}catch(e){if(trace)ambiguousWrite=true;throw e;}
   await settings(lease);activeDeployment=await deployment();
 }
 async function assertLease(){
   require(lease&&now()<Number(lease.slice(6)),'LEASE_EXPIRED');await settings(lease);
   require(sameDeployment(activeDeployment,await deployment()),'DEPLOYMENT_DRIFT');
 }
 async function assertReady(){
   await assertLease();const c=await counts();checkDlq(c,baseline);
   require(empty(c)&&await active()===0,'STAGING_NOT_DRAINED');
 }
 async function seed(refs,deadline){
   require(!trace,'TRACE_PORT_REQUIRED');
   await assertLease();
   require(refs.length<=18&&owned.size+refs.length<=111&&deadline<Number(lease.slice(6))&&deadline>now(),'FIXTURE_BUDGET');
   for(const r of refs)require(r.project==='fixture'&&r.channel==='telegram'&&LANES.includes(r.priority)&&/^[a-f0-9]{64}$/.test(r.eventId)&&!owned.has(r.eventId),'INVALID_FIXTURE');
   // Bound SQL variables below D1's 100-parameter limit. Precheck all IDs
   // before seeding; register intent before each insert to handle lost replies.
   const ids=refs.map(r=>r.eventId),slots=ids.map(()=>'?').join(',');
   const collision=await query("SELECT event_id FROM notify_async_jobs WHERE project='fixture' AND channel='telegram' AND event_id IN ("+slots+") UNION ALL SELECT event_id FROM notify_async_dedup_archive WHERE project='fixture' AND channel='telegram' AND event_id IN ("+slots+")",[...ids,...ids]);
   require(collision.length===0,'FIXTURE_COLLISION');
   const at=now();
   for(let i=0;i<refs.length;i+=4){
     const chunk=refs.slice(i,i+4);
     for(const r of chunk)owned.set(r.eventId,{...r,at,deadline});
     await query("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES "+chunk.map(()=>"('fixture','telegram',?,?,?,'v1.test.AAAA.AAAA','pending',?,?,?,?,?)").join(','),chunk.flatMap(r=>[r.eventId,r.priority,r.eventId,at,deadline,at,at,at]));
   }
 }
 async function publish(refs){
   require(!trace,'TRACE_PORT_REQUIRED');
   await assertLease();
   for(const p of LANES){
     const lane=refs.filter(r=>r.priority===p);
     require(lane.every(r=>owned.has(r.eventId)),'UNOWNED_FIXTURE');
     // One bounded batch per lane; intentionally duplicate each reference.
     await request('/queues/'+queues.get(sourceName(p))+'/messages/batch','POST',{messages:lane.flatMap(r=>[r,r].map(body=>({content_type:'json',body})))});
   }
 }
 async function observe(refs){
   await assertLease();
   return query("SELECT event_id,priority,state,attempts,updated_at_ms,sealed_payload IS NULL AS scrubbed FROM notify_async_jobs WHERE project='fixture' AND channel='telegram' AND event_id IN ("+refs.map(()=>'?').join(',')+")",refs.map(r=>r.eventId));
 }
 const traceCheck=signal=>require(trace&&!signal?.aborted,'TRACE_CANCELLED');
 async function traceSeed(refs,{startedAt,deadline,signal}){
   traceCheck(signal);await assertLease();traceCheck(signal);
   require(traceSlot<traceRefs.length&&Array.isArray(refs)&&refs.length===4&&
      refs.every((r,i)=>{const f=traceRefs[traceSlot][i];return r.eventId===f.eventId&&r.project===f.project&&r.channel==='telegram'&&r.priority==='bulk'&&!owned.has(r.eventId);})&&
      Number.isSafeInteger(startedAt)&&startedAt<=now()&&Number.isSafeInteger(deadline)&&deadline>now()&&deadline<Number(lease.slice(6)),'INVALID_TRACE_FIXTURE');
   const keys=refs.map(r=>r.eventId),slots=keys.map(()=>'?').join(',');
   const collision=await query("SELECT event_id FROM notify_async_jobs WHERE event_id IN ("+slots+") UNION ALL SELECT event_id FROM notify_async_dedup_archive WHERE event_id IN ("+slots+")",[...keys,...keys]);
   require(collision.length===0,'FIXTURE_COLLISION');traceCheck(signal);
   for(const r of refs)owned.set(r.eventId,{...r,at:startedAt,deadline});
   await traceQuery("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES "+refs.map(()=>"(?, 'telegram',?,'bulk',?,'v1.test.AAAA.AAAA','pending',?,?,?,?,?)").join(','),refs.flatMap(r=>[r.project,r.eventId,r.eventId,startedAt,deadline,startedAt,startedAt,startedAt]));
   traceSlot++;
 }
 async function traceObserve(refs,signal){
   traceCheck(signal);await assertLease();traceCheck(signal);
   require(Array.isArray(refs)&&refs.length<=traceExpected.size&&new Set(refs.map(r=>r.eventId)).size===refs.length&&refs.every(r=>owned.get(r.eventId)?.project===r.project),'UNOWNED_FIXTURE');
   const rows=[];
   for(let i=0;i<refs.length;i+=40){const chunk=refs.slice(i,i+40);traceCheck(signal);
     rows.push(...await query("SELECT project,channel,event_id,priority,state,attempts,created_at_ms,expires_at_ms,updated_at_ms,payload_hash=event_id AS owned,sealed_payload IS NULL AS scrubbed,delivery_token IS NULL AS tokenCleared,publish_token IS NULL AS publishCleared,delivery_deadline_ms FROM notify_async_jobs WHERE channel='telegram' AND ("+chunk.map(()=>"(project=? AND event_id=?)").join(' OR ')+")",chunk.flatMap(r=>[r.project,r.eventId])));
   }
   return rows;
 }
 async function tracePump(signal){
   traceCheck(signal);await assertLease();traceCheck(signal);
   if(!owned.size)return;
   // Snapshot allowed identities. No selection UPDATE can claim another
   // project's row, even if an unexpected concurrent writer appears.
   const scope=JSON.stringify([...owned.values()].map(r=>r.project+':'+r.eventId));
   const db={prepare(sql){
     const select=sql.startsWith('UPDATE notify_async_jobs SET publish_token=?3')&&sql.includes("candidate.priority=?1 AND candidate.state='pending'")&&sql.endsWith('RETURNING project,channel,event_id,priority');
     const finish=sql.startsWith('UPDATE notify_async_jobs SET publish_token=NULL,publish_after_ms=?5')&&sql.includes("WHERE project=?1 AND channel=?2 AND event_id=?3 AND state='pending' AND publish_token=?4");
     require(select||finish,'TRACE_SQL_SCOPE');
     return {bind(...params){return {first:async()=>{
       require(select&&params.length===4&&params[0]==='bulk','TRACE_SQL_SCOPE');traceCheck(signal);
       const bounded=sql.replace("candidate.priority=?1 AND candidate.state='pending'","candidate.priority=?1 AND candidate.state='pending' AND candidate.channel='telegram' AND (candidate.project||':'||candidate.event_id) IN (SELECT value FROM json_each(?5))");
       const rows=await traceQuery(bounded,[...params,scope]);require(rows.length<=1,'TRACE_SQL_SCOPE');
       const r=rows[0];if(r)require(owned.get(r.event_id)?.project===r.project&&r.channel==='telegram'&&r.priority==='bulk','UNOWNED_SELECTION');return r??null;
     },run:async()=>{
       // Complete the already selected lease even after cancellation, never
       // abandon an acknowledged publication's bookkeeping.
       require(finish&&params.length===5&&owned.get(params[2])?.project===params[0]&&params[1]==='telegram','TRACE_SQL_SCOPE');return traceQuery(sql,params);
     }};}};
   }};
   const producer={async send(r){
     traceCheck(signal);require(owned.get(r.eventId)?.project===r.project&&r.channel==='telegram'&&r.priority==='bulk'&&!traceSent.has(r.eventId),'TRACE_SEND_SCOPE');
     // Register intent before the request. Never retry an ambiguous enqueue.
     traceSent.add(r.eventId);await traceWrite('/queues/'+queues.get(sourceName('bulk'))+'/messages','POST',{content_type:'json',body:r});
   }};
   const result=await trace.publishDue(db,'bulk',producer,now(),4);
   require(Number.isInteger(result?.published)&&result.published>=0&&result.published<=4&&result.failed===0&&!ambiguousWrite,'TRACE_PUBLICATION_FAILED');
 }
 const tracePort=trace?{preflight:async signal=>{traceCheck(signal);await assertReady();return baseline;},seed:traceSeed,pump:tracePump,observe:traceObserve,
   assertNoNewDlq:async(b,signal)=>{traceCheck(signal);await assertLease();checkDlq(await counts(),b);},
   drained:async signal=>{traceCheck(signal);return empty(await counts())&&await active()===0;}}:null;
 const port={preflight:async()=>{await assertReady();return baseline;},assertReady,seed,publish,observe,
   assertNoNewDlq:async()=>checkDlq(await counts(),baseline),
   drained:async()=>empty(await counts())&&await active()===0};
 async function cleanup(){
   if(!lease)return {notActivated:true};
   if(trace){require(!ambiguousWrite,'TRACE_AMBIGUOUS_WRITE_OPERATOR_RECONCILIATION_REQUIRED');require(sameDeployment(activeDeployment,await deployment()),'DEPLOYMENT_DRIFT');}
   // Never touch unrelated rows or replay/purge references. If a claim is
   // in flight, leave the timed lease to drain and report incomplete cleanup.
   const s=await request(worker+'/settings');
   const current=s.bindings.find(b=>b.name===FLAG)?.text;
   if(current==='false'&&owned.size===0){lease=null;return {disabled:true,owned:0};}
   validateBindings(s.bindings,lease);
   const fixtures=[...owned.values()];
   if(trace)await settings(lease);
   for(let i=0;i<fixtures.length;i+=12){
     const chunk=fixtures.slice(i,i+12);
     const predicates=chunk.map(()=>trace?"(project=? AND event_id=? AND payload_hash=? AND created_at_ms=? AND expires_at_ms=? AND priority=?)":"(event_id=? AND payload_hash=? AND created_at_ms=? AND expires_at_ms=? AND priority=?)").join(' OR ');
     await (trace?traceQuery:query)("UPDATE notify_async_jobs SET state='expired',sealed_payload=NULL,publish_token=NULL,updated_at_ms=? WHERE "+(trace?"":"project='fixture' AND ")+"channel='telegram' AND state='pending' AND attempts=0 AND ("+predicates+")",[now(),...chunk.flatMap(r=>[...(trace?[r.project]:[]),r.eventId,r.eventId,r.at,r.deadline,r.priority])]);
   }
   const end=now()+30000;
   let c=await cleanupCounts(),n=await active();
   while((!empty(c)||n!==0)&&now()<end){await wait(2000);c=await cleanupCounts();n=await active();}
   require(empty(c)&&n===0,'CLEANUP_DRAIN_INCOMPLETE_TIMED_LEASE_REMAINS');
   if(trace){
     for(let i=0;i<fixtures.length;i+=40){const chunk=fixtures.slice(i,i+40);
       const rows=await query("SELECT project,event_id,priority,created_at_ms,expires_at_ms,state,attempts,payload_hash=event_id AS owned,sealed_payload IS NULL AS scrubbed,publish_token IS NULL AS publishCleared,delivery_token IS NULL AS tokenCleared,delivery_deadline_ms FROM notify_async_jobs WHERE channel='telegram' AND ("+chunk.map(()=>"(project=? AND event_id=?)").join(' OR ')+")",chunk.flatMap(r=>[r.project,r.eventId]));
       require(rows.length===chunk.length&&new Set(rows.map(r=>r.event_id)).size===chunk.length&&rows.every(r=>{const f=owned.get(r.event_id);return f&&r.project===f.project&&r.priority===f.priority&&r.created_at_ms===f.at&&r.expires_at_ms===f.deadline&&r.owned===1&&r.scrubbed===1&&r.publishCleared===1&&r.tokenCleared===1&&r.delivery_deadline_ms===null&&['accepted','expired','uncertain','dead'].includes(r.state);}), 'TRACE_CLEANUP_LEDGER_MISMATCH');
     }
   }
   const latest=await settings(lease);
   if(trace)require(sameDeployment(activeDeployment,await deployment()),'DEPLOYMENT_DRIFT');
   try{await patch(latest.map(b=>b.name===FLAG?{...b,text:'false'}:b));}catch(e){if(trace)ambiguousWrite=true;throw e;}
   await settings('false');
   c=await cleanupCounts();n=await active();
   require(empty(c)&&n===0,'CLEANUP_READBACK_FAILED');
   lease=null;
   return {disabled:true,owned:owned.size,active:n,counts:c,dlqUnchanged:LANES.every(p=>c[sourceName(p)+'-dlq']===baseline[sourceName(p)+'-dlq'])};
 }
 // Read-only recovery of known deterministic run IDs. A terminal ledger
 // cannot reconstruct publication timestamps or prove broker latency.
 async function inspectRun(runId){
   const expected=Array.from({length:WAVE_TOTAL+1},(_,wave)=>makeWave(runId,wave).map(r=>({...r,wave}))).flat();
   const current=await request(worker+'/settings');
   const value=current.bindings?.find(b=>b.name===FLAG)?.text;
   require(value==='false'||value==='true'||typeof value==='string'&&/^until:[0-9]{13}$/.test(value),'FLAG_UNKNOWN');
   await settings(value);
   const rows=[];
   for(let i=0;i<expected.length;i+=50){
     const chunk=expected.slice(i,i+50);
     rows.push(...await query("SELECT event_id,priority,state,attempts,payload_hash=event_id AS owned,sealed_payload IS NULL AS scrubbed FROM notify_async_jobs WHERE project='fixture' AND channel='telegram' AND event_id IN ("+chunk.map(()=>'?').join(',')+")",chunk.map(r=>r.eventId)));
   }
   require(new Set(rows.map(r=>r.event_id)).size===rows.length&&rows.every(r=>r.owned===1&&expected.some(x=>x.eventId===r.event_id&&x.priority===r.priority)&&['pending','sending','accepted','expired','dead','uncertain'].includes(r.state)&&Number.isInteger(r.attempts)&&r.attempts>=0&&(r.scrubbed===0||r.scrubbed===1)),'RUN_LEDGER_MISMATCH');
   const waves=Array.from({length:WAVE_TOTAL+1},(_,wave)=>{
     const refs=expected.filter(r=>r.wave===wave),found=rows.filter(r=>refs.some(x=>x.eventId===r.event_id));
     const states=Object.fromEntries(['pending','sending','accepted','expired','dead','uncertain'].map(state=>[state,found.filter(r=>r.state===state).length]));
     return {wave,expected:refs.length,found:found.length,states,acceptedOnceScrubbed:found.filter(r=>r.state==='accepted'&&r.attempts===1&&r.scrubbed===1).length,duplicateAttempts:found.filter(r=>r.attempts>1).length};
   });
   return {runId,observedAt:now(),flag:value,deployment:await deployment(),active:await active(),counts:await cleanupCounts(),waves,found:rows.length,qualification:'NOT_ESTABLISHED_BY_LEDGER'};
 }
 // Checkpoints carry no credentials. Attach only in an exclusive operator
 // window, with an observed, unexpired lease and an identical deployment.
 function snapshot(){require(lease&&baseline&&activeDeployment,'CHECKPOINT_UNAVAILABLE');return {lease,baseline:{...baseline},activeDeployment:{...activeDeployment}};}
 async function attach(cp){
   require(!trace,'TRACE_NOT_RESUMABLE');
   require(!lease&&cp&&typeof cp.lease==='string'&&/^until:[0-9]{13}$/.test(cp.lease)&&cp.activeDeployment&&cp.baseline,'CHECKPOINT_INVALID');
   require(Number(cp.lease.slice(6))>now()&&Number(cp.lease.slice(6))-now()<=WINDOW,'LEASE_EXPIRED');
   require(Object.keys(cp.baseline).length===6,'BASELINE_INVALID');
   for(const p of LANES){require(cp.baseline[sourceName(p)]===0&&Number.isSafeInteger(cp.baseline[sourceName(p)+'-dlq'])&&cp.baseline[sourceName(p)+'-dlq']>=0,'BASELINE_INVALID');}
   await settings(cp.lease);
   require(sameDeployment(cp.activeDeployment,await deployment()),'DEPLOYMENT_DRIFT');
   lease=cp.lease;baseline={...cp.baseline};activeDeployment={...cp.activeDeployment};
   queues=await discover();await assertReady();
 }
 return {plan,enable,port,tracePort,cleanup,inspectRun,snapshot,attach,usage:()=>inspectUsage(config,token,http,now())};
}
async function main(){
 const args=process.argv.slice(2);
 const diagnostic=args.includes('--diagnostic-warmed');
 const inspectOnly=args.length===2&&args[0]==='--inspect-run';
 require(inspectOnly||args.length===0||args.length===(diagnostic?3:2)&&new Set(args).size===args.length&&args.includes('--execute')&&args.includes('--budget-reviewed'),'EXPLICIT_EXECUTE_AND_BUDGET_REVIEW_REQUIRED');
 const config=JSON.parse(await readFile(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
 const adapter=createRemote(config,process.env.CLOUDFLARE_API_TOKEN,{onMetricGap:gap=>console.log(JSON.stringify({metricAgeGap:gap}))});
 if(inspectOnly){console.log(JSON.stringify(await adapter.inspectRun(args[1]),null,2));return;}
 const plan=await adapter.plan();console.log(JSON.stringify({plan,analytics:'adaptive usage; not account headroom or invoice'}));
 if(!args.length)return;
 const runId=randomUUID().replaceAll('-','');
 console.log(JSON.stringify({runStarted:{runId,startedAt:Date.now(),expectedJobs:111,expectedReferences:222}}));
 let report,cleanup,phase='activation';
 try{await adapter.enable();phase='qualification';report=await runEndurance(adapter.port,{runId,warmupPolicy:diagnostic?'diagnostic-warmed':'strict',onWave:item=>console.log(JSON.stringify({runId,waveEvidence:item}))});}
 catch(e){console.error(JSON.stringify({runId,phase,reason:/^[A-Z_0-9]{1,80}$/.test(e?.message??'')?e.message:'CONTROL_PLANE_FAILURE'}));throw e;}
 finally{try{cleanup=await adapter.cleanup();console.log(JSON.stringify({runId,cleanup}));}catch(e){console.error(JSON.stringify({runId,phase:'cleanup',reason:/^[A-Z_0-9]{1,80}$/.test(e?.message??'')?e.message:'CLEANUP_CONTROL_PLANE_FAILURE'}));throw e;}}
 require(cleanup.disabled===true&&cleanup.dlqUnchanged===true,'CLEANUP_NOT_QUALIFIED');
 console.log(JSON.stringify({report,usageAfter:await adapter.usage()}));
 if(!report.qualified)process.exitCode=2;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{await main();}catch{console.error('NOTIFY_ENDURANCE_STOPPED; inspect staging flag, active jobs and queue metrics before retry');process.exitCode=1;}
}
