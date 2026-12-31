/**
 * Durable tenant jobs driven by the Worker cron (contract §4-§5):
 *  - periodic summaries per subject (shop): Notify only decides WHEN; the consumer product computes and
 *    sends the summary when called on POST {jobs_base_url}/v1/jobs/summary;
 *  - entitlement deadlines: J-7 renewal_reminder and J0 read_only_notice, each with a payment link;
 *  - payment_confirmation once per payment reference, with the amount read back from the payment orchestrator.
 * Every job has a business key (job_key) inserted once: a period or a deadline is never run twice.
 */
import type {NotifyDatabase} from './group-routing.js';
import {
  DOUALA_OFFSET_MS,TENANT_ID,authenticateCaller,enabled,fail,httpsUrl,json,localDate,localTimeToUtc,readBody,record,
  secretFrom,sha256Hex,verifyContractSignature
} from './tenant-common.js';
import {canonical,getProduct,getTenant,productSettings,type ProductRow,type TenantRow} from './tenant-registry.js';
import {sendTenantMessage,type TenantMessagesEnv} from './tenant-messages.js';

export interface TenantJobsEnv extends TenantMessagesEnv {
  NOTIFY_ENTITLEMENT_WEBHOOK_SECRET?:string;
  /** Local offset of schedules, `+01:00` (Africa/Douala, no DST) by default. */
  NOTIFY_SCHEDULE_UTC_OFFSET?:string;
}
export type JobKind='summary'|'renewal_reminder'|'read_only_notice'|'payment_confirmation';
type JobRow={job_key:string;tenant_id:string;kind:JobKind;due_at_ms:number;payload_json:string;state:string;attempts:number;lease_until_ms:number};
type Outcome={state:'done'|'retry'|'failed';error?:string};

const DAY_MS=86400000;
const HHMM=/^(?:[01]\d|2[0-3]):[0-5]\d$/;
const SUBJECT=TENANT_ID;
const MAX_ATTEMPTS=5;
const JOB_LEASE_MS=120000;
/** A missed slot (Worker or cron outage) is still caught up within this delay, never later. */
const CATCH_UP_MS=6*3600000;
const SCHEDULE_REFRESH_MS=DAY_MS;
/** Contract error code of GET /v1/shops/{id}/schedule for a shop the consumer does not know. */
const UNKNOWN_SUBJECT='shop_not_found';
const ENTITLEMENT_STATES=new Set(['trial','active','reminder','read_only','dormant']);

export function scheduleOffsetMs(env:TenantJobsEnv):number {
  const m=/^([+-])(\d{2}):(\d{2})$/.exec(env.NOTIFY_SCHEDULE_UTC_OFFSET??'');
  if(!m)return DOUALA_OFFSET_MS;
  const ms=(Number(m[2])*60+Number(m[3]))*60000;
  return ms>14*3600000?DOUALA_OFFSET_MS:(m[1]==='-'?-ms:ms);
}
const backoffMs=(attempts:number)=>Math.min(6*3600000,attempts*attempts*60000);
const transient=(status:number)=>status>=500||status===408||status===429;

// --- Schedules ---------------------------------------------------------------------------
async function consumerCall(env:TenantJobsEnv,base:string|null,tokenEnv:string|null,path:string,http:typeof fetch,
  init:{method:'GET'|'POST';body?:unknown;requestId?:string}):Promise<{status:number;data:unknown}|{error:'not_configured'|'network'}> {
  const url=httpsUrl(base);
  const token=tokenEnv?secretFrom(env,tokenEnv):'';
  if(!url||token.length<32)return {error:'not_configured'};
  try{
    const response=await http(url+path,{method:init.method,redirect:'manual',signal:AbortSignal.timeout(10000),
      headers:{authorization:`Bearer ${token}`,accept:'application/json',...(init.body!==undefined?{'content-type':'application/json'}:{}),
        ...(init.requestId?{'x-request-id':init.requestId}:{})},
      ...(init.body!==undefined?{body:JSON.stringify(init.body)}:{})});
    const text=await response.text();
    let data:unknown=null;
    try{data=text&&text.length<=65536?JSON.parse(text):null;}catch{data=null;}
    return {status:response.status,data};
  }catch{return {error:'network'};}
}

/** Pulls GET {jobs_base_url}/v1/shops/{id}/schedule and converges the local row (no write when unchanged). */
export async function syncSchedule(env:TenantJobsEnv,db:NotifyDatabase,tenant:TenantRow,product:ProductRow,subject:string,
  http:typeof fetch,now=Date.now()):Promise<{status:number;body:Record<string,unknown>}> {
  const res=await consumerCall(env,product.jobs_base_url,product.jobs_token_env,`/v1/shops/${encodeURIComponent(subject)}/schedule`,http,{method:'GET'});
  if('error' in res)return res.error==='not_configured'
    ?{status:409,body:{error:{code:'jobs_not_configured',message:'product jobs_base_url/jobs_token_env are not configured'}}}
    :{status:502,body:{error:{code:'upstream_unavailable',message:'the schedule could not be read; retry later'}}};
  if(res.status===404){
    // Only the consumer's own "unknown shop" answer removes a schedule: a platform 404 (routing error page,
    // e.g. Cloudflare 1042) is an outage and must never erase an existing schedule.
    if(record(record(res.data)?.error)?.code!==UNKNOWN_SUBJECT)
      return {status:502,body:{error:{code:'upstream_unreadable',message:'schedule endpoint answered 404 without shop_not_found; retry later'}}};
    await removeSchedule(db,tenant.tenant_id,subject,now);
    return {status:200,body:{tenant_id:tenant.tenant_id,subject_id:subject,enabled:false,removed:true}};
  }
  if(res.status<200||res.status>=300)return {status:502,body:{error:{code:'upstream_rejected',message:`schedule endpoint answered ${res.status}`}}};
  const data=record(res.data);
  const time=data?.summary_time;
  const recipients=Array.isArray(data?.recipients)?data!.recipients as unknown[]:[];
  if(time!==null&&time!==undefined&&(typeof time!=='string'||!HHMM.test(time)))
    return {status:502,body:{error:{code:'upstream_invalid',message:'summary_time must be HH:MM or null'}}};
  const on=typeof time==='string'&&recipients.length>0;
  const localTime=typeof time==='string'?time:'00:00';
  // Recipients stay with the consumer: only their count enters the hash, no number is stored.
  const hash=await sha256Hex(canonical({summary_time:time??null,recipients:recipients.length}));
  const current=await db.prepare('SELECT local_time,enabled,source_hash FROM notify_schedules WHERE tenant_id=?1 AND subject_id=?2')
    .bind(tenant.tenant_id,subject).first<{local_time:string;enabled:number;source_hash:string}>();
  const changed=!current||current.source_hash!==hash||current.local_time!==localTime||current.enabled!==(on?1:0);
  if(changed){
    await db.prepare(`INSERT INTO notify_schedules(tenant_id,subject_id,local_time,enabled,source_hash,refreshed_at_ms)
      VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(tenant_id,subject_id) DO UPDATE SET local_time=excluded.local_time,
      enabled=excluded.enabled,source_hash=excluded.source_hash,refreshed_at_ms=excluded.refreshed_at_ms`)
      .bind(tenant.tenant_id,subject,localTime,on?1:0,hash,now).run();
  }else if(now-((await db.prepare('SELECT refreshed_at_ms FROM notify_schedules WHERE tenant_id=?1 AND subject_id=?2')
    .bind(tenant.tenant_id,subject).first<{refreshed_at_ms:number}>())?.refreshed_at_ms??0)>=SCHEDULE_REFRESH_MS){
    await db.prepare('UPDATE notify_schedules SET refreshed_at_ms=?1 WHERE tenant_id=?2 AND subject_id=?3').bind(now,tenant.tenant_id,subject).run();
  }
  return {status:200,body:{tenant_id:tenant.tenant_id,subject_id:subject,enabled:on,summary_time:on?localTime:null,changed}};
}
async function removeSchedule(db:NotifyDatabase,tenantId:string,subject:string,now:number) {
  await db.prepare('DELETE FROM notify_schedules WHERE tenant_id=?1 AND subject_id=?2').bind(tenantId,subject).run();
  await db.prepare(`UPDATE notify_jobs SET state='cancelled',updated_at_ms=?1 WHERE tenant_id=?2 AND kind='summary' AND state='pending'
    AND json_extract(payload_json,'$.shop_id')=?3`).bind(now,tenantId,subject).run();
}

/** PUT|DELETE /v1/tenants/{id}/schedules/{subject} — caller bearer; PUT re-reads the consumer schedule. */
export async function handleTenantSchedules(request:Request,env:TenantJobsEnv,path:string,http:typeof fetch,now=Date.now()):Promise<Response|null> {
  const match=/^\/v1\/tenants\/([^/]+)\/schedules\/([^/]+)$/.exec(path);
  if(!match)return null;
  if(!enabled(env))return fail(404,'not_found','tenant platform is disabled (NOTIFY_TENANTS_ENABLED)');
  if(request.method!=='PUT'&&request.method!=='DELETE')return fail(405,'method_not_allowed','use PUT or DELETE',{allow:'PUT, DELETE'});
  const db=env.NOTIFY_DB;
  if(!db)return fail(503,'storage_unavailable','NOTIFY_DB binding is missing');
  const caller=authenticateCaller(request,env);
  if(!caller)return fail(401,'unauthorized','a valid caller bearer token is required');
  const tenantId=decodeURIComponent(match[1]),subject=decodeURIComponent(match[2]);
  if(!SUBJECT.test(subject))return fail(400,'invalid_request','subject id must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,63}');
  const tenant=TENANT_ID.test(tenantId)?await getTenant(db,tenantId):null;
  if(!tenant||!caller.products.has(tenant.product))return fail(404,'unknown_tenant','tenant is not declared for this caller');
  if(request.method==='DELETE'){
    await removeSchedule(db,tenantId,subject,now);
    return json(200,{tenant_id:tenantId,subject_id:subject,removed:true});
  }
  const product=await getProduct(db,tenant.product);
  if(!product)return fail(409,'unknown_product','tenant product is not declared');
  const result=await syncSchedule(env,db,tenant,product,subject,http,now);
  return json(result.status,result.body);
}

/** Creates the summary jobs whose local slot has passed (today, or yesterday within the catch-up window). */
export async function materializeSummaries(env:TenantJobsEnv,db:NotifyDatabase,now=Date.now()):Promise<number> {
  const offset=scheduleOffsetMs(env);
  const rows=(await db.prepare(`SELECT s.tenant_id,s.subject_id,s.local_time,p.settings_json FROM notify_schedules s
    JOIN notify_tenants t ON t.tenant_id=s.tenant_id JOIN notify_products p ON p.product=t.product
    WHERE s.enabled=1 AND t.enabled=1 ORDER BY s.tenant_id,s.subject_id LIMIT 500`).bind().all<{tenant_id:string;subject_id:string;
    local_time:string;settings_json:string}>()).results??[];
  let created=0;
  for(const row of rows){
    const summaries=productSettings(row).summaries??{};
    for(const back of [1,0]){
      const date=localDate(now-back*DAY_MS,offset);
      const weekday=new Date(date+'T00:00:00Z').getUTCDay();
      const slots:{period:'day'|'week'|'month';time:string}[]=[];
      if(summaries.day!==false)slots.push({period:'day',time:row.local_time});
      if(summaries.week&&weekday===1)slots.push({period:'week',time:summaries.week});
      if(summaries.month&&date.endsWith('-01'))slots.push({period:'month',time:summaries.month});
      for(const slot of slots){
        const due=localTimeToUtc(date,slot.time,offset);
        if(due>now||now-due>CATCH_UP_MS)continue;
        // week/month cover the closed period: its last included day is the day before the slot (key and payload alike).
        const periodDate=slot.period==='day'?date:localDate(Date.parse(date+'T00:00:00Z')-DAY_MS,0);
        const key=`summary:${row.tenant_id}:${row.subject_id}:${slot.period}:${periodDate}`;
        const inserted=await db.prepare(`INSERT INTO notify_jobs(job_key,tenant_id,kind,due_at_ms,payload_json,state,attempts,
          lease_until_ms,created_at_ms,updated_at_ms) VALUES(?1,?2,'summary',?3,?4,'pending',0,0,?5,?5)
          ON CONFLICT(job_key) DO NOTHING RETURNING job_key`)
          .bind(key,row.tenant_id,due,JSON.stringify({shop_id:row.subject_id,period:slot.period,date:periodDate}),now).first<{job_key:string}>();
        if(inserted)created++;
      }
    }
  }
  return created;
}

async function refreshStaleSchedules(env:TenantJobsEnv,db:NotifyDatabase,http:typeof fetch,now:number) {
  const stale=(await db.prepare(`SELECT tenant_id,subject_id FROM notify_schedules WHERE refreshed_at_ms<?1
    ORDER BY refreshed_at_ms LIMIT 10`).bind(now-SCHEDULE_REFRESH_MS).all<{tenant_id:string;subject_id:string}>()).results??[];
  for(const s of stale){
    const tenant=await getTenant(db,s.tenant_id);
    const product=tenant?await getProduct(db,tenant.product):null;
    if(!tenant||!product)continue;
    const result=await syncSchedule(env,db,tenant,product,s.subject_id,http,now);
    if(result.status!==200){
      // Keep the last known schedule; retry on the next refresh window instead of every tick.
      await db.prepare('UPDATE notify_schedules SET refreshed_at_ms=?1 WHERE tenant_id=?2 AND subject_id=?3')
        .bind(now,s.tenant_id,s.subject_id).run();
      console.warn(JSON.stringify({event:'notify.schedule_refresh_failed',product:tenant.product,status:result.status}));
    }
  }
}

// --- Entitlement deadlines ---------------------------------------------------------------
export interface EntitlementEvent {account_id:string;state:string;ends_at:string;plan?:string;payment_ref?:string}
const PAYMENT_REF=/^[A-Za-z0-9_.:-]{1,160}$/;
export function parseEntitlement(value:unknown):{event:EntitlementEvent;endsAtMs:number}|{error:string} {
  const v=record(value);
  if(!v)return {error:'body must be a JSON object'};
  if(typeof v.account_id!=='string'||!TENANT_ID.test(v.account_id))return {error:'account_id is required'};
  if(typeof v.state!=='string'||!ENTITLEMENT_STATES.has(v.state))return {error:'state must be trial|active|reminder|read_only|dormant'};
  const endsAtMs=typeof v.ends_at==='string'&&/^\d{4}-\d{2}-\d{2}T/.test(v.ends_at)?Date.parse(v.ends_at):NaN;
  if(!Number.isFinite(endsAtMs))return {error:'ends_at must be an ISO 8601 date-time'};
  if(v.plan!==undefined&&(typeof v.plan!=='string'||!/^[a-z][a-z0-9_-]{1,30}$/.test(v.plan)))return {error:'plan is invalid'};
  if(v.payment_ref!==undefined&&(typeof v.payment_ref!=='string'||!PAYMENT_REF.test(v.payment_ref)))return {error:'payment_ref is invalid'};
  return {event:{account_id:v.account_id,state:v.state,ends_at:new Date(endsAtMs).toISOString(),...(v.plan?{plan:v.plan as string}:{}),
    ...(v.payment_ref?{payment_ref:v.payment_ref as string}:{})},endsAtMs};
}

/**
 * Converges the deadline jobs of one account. The job key is account + kind + deadline, so the same
 * deadline can never produce two reminders whatever the number or order of events; a moved deadline
 * cancels the pending jobs of the previous one.
 */
export async function applyEntitlement(db:NotifyDatabase,event:EntitlementEvent,endsAtMs:number,now=Date.now()) {
  const tenant=event.account_id;
  const wanted:{key:string;kind:JobKind;due:number}[]=[];
  // A payment only extends: a late replay older than the current deadline must neither cancel the
  // current reminders nor revive old ones. The current deadline is the latest one still owning a
  // non-cancelled reminder job (job_key = kind:tenant:endsAtMs). Events without payment_ref may shorten.
  const current=event.payment_ref?await db.prepare(`SELECT MAX(CAST(substr(job_key,length(kind)+length(tenant_id)+3) AS INTEGER)) AS ms
    FROM notify_jobs WHERE tenant_id=?1 AND kind IN ('renewal_reminder','read_only_notice') AND state<>'cancelled'`)
    .bind(tenant).first<{ms:number|null}>():null;
  const stale=current?.ms!=null&&endsAtMs<current.ms;
  if(!stale&&event.state!=='dormant'){
    if(endsAtMs>now)wanted.push({key:`renewal_reminder:${tenant}:${endsAtMs}`,kind:'renewal_reminder',due:Math.max(now,endsAtMs-7*DAY_MS)});
    if(now-endsAtMs<=7*DAY_MS)wanted.push({key:`read_only_notice:${tenant}:${endsAtMs}`,kind:'read_only_notice',due:Math.max(now,endsAtMs)});
  }
  const keep=wanted.map(w=>w.key);
  const cancelled=stale?{results:[]}:await db.prepare(`UPDATE notify_jobs SET state='cancelled',updated_at_ms=?1 WHERE tenant_id=?2
    AND kind IN ('renewal_reminder','read_only_notice') AND state='pending' AND job_key NOT IN (SELECT value FROM json_each(?3))
    RETURNING job_key`).bind(now,tenant,JSON.stringify(keep)).all<{job_key:string}>();
  const scheduled:string[]=[];
  for(const w of wanted){
    const payload=JSON.stringify({ends_at:event.ends_at,...(event.plan?{plan:event.plan}:{})});
    // A deadline cancelled earlier comes back to life if it becomes current again; done/failed stay final.
    const row=await db.prepare(`INSERT INTO notify_jobs(job_key,tenant_id,kind,due_at_ms,payload_json,state,attempts,lease_until_ms,
        created_at_ms,updated_at_ms) VALUES(?1,?2,?3,?4,?5,'pending',0,0,?6,?6)
      ON CONFLICT(job_key) DO UPDATE SET state='pending',due_at_ms=excluded.due_at_ms,payload_json=excluded.payload_json,
        updated_at_ms=excluded.updated_at_ms WHERE notify_jobs.state='cancelled'
        OR (notify_jobs.state='pending' AND notify_jobs.payload_json<>excluded.payload_json)
      RETURNING job_key`).bind(w.key,tenant,w.kind,w.due,payload,now).first<{job_key:string}>();
    if(row)scheduled.push(w.key);
  }
  // The payment reference is the idempotency key: one confirmation per payment, whatever the replays.
  if(event.payment_ref){
    const key=`payment_confirmation:${event.payment_ref}`;
    const row=await db.prepare(`INSERT INTO notify_jobs(job_key,tenant_id,kind,due_at_ms,payload_json,state,attempts,lease_until_ms,
        created_at_ms,updated_at_ms) VALUES(?1,?2,'payment_confirmation',?3,?4,'pending',0,0,?3,?3)
      ON CONFLICT(job_key) DO NOTHING RETURNING job_key`)
      .bind(key,tenant,now,JSON.stringify({payment_ref:event.payment_ref,ends_at:event.ends_at})).first<{job_key:string}>();
    if(row)scheduled.push(key);
  }
  return {jobs:keep,scheduled,cancelled:(cancelled.results??[]).length,...(stale?{stale:true}:{})};
}

/** POST /v1/events/entitlement — signed with NOTIFY_ENTITLEMENT_WEBHOOK_SECRET (X-Timestamp/X-Signature). */
export async function handleEntitlementEvent(request:Request,env:TenantJobsEnv,now=Date.now()):Promise<Response> {
  if(!enabled(env))return fail(404,'not_found','tenant platform is disabled (NOTIFY_TENANTS_ENABLED)');
  if(request.method!=='POST')return fail(405,'method_not_allowed','use POST',{allow:'POST'});
  const db=env.NOTIFY_DB;
  if(!db)return fail(503,'storage_unavailable','NOTIFY_DB binding is missing');
  const secret=env.NOTIFY_ENTITLEMENT_WEBHOOK_SECRET??'';
  if(secret.length<32)return fail(503,'not_configured','NOTIFY_ENTITLEMENT_WEBHOOK_SECRET is not configured');
  const raw=await readBody(request,4096);
  if(raw===null)return fail(413,'body_too_large','body exceeds 4 KiB');
  if(!await verifyContractSignature(request,secret,raw,now))return fail(401,'invalid_signature','X-Timestamp/X-Signature are missing, stale or invalid');
  let data:unknown;
  try{data=JSON.parse(raw);}catch{return fail(400,'invalid_json','body must be JSON');}
  const parsed=parseEntitlement(data);
  if('error' in parsed)return fail(400,'invalid_request',parsed.error);
  const tenant=await getTenant(db,parsed.event.account_id);
  if(!tenant)return fail(422,'unknown_tenant','account_id is not a declared tenant');
  const result=await applyEntitlement(db,parsed.event,parsed.endsAtMs,now);
  return json(200,{account_id:parsed.event.account_id,state:parsed.event.state,ends_at:parsed.event.ends_at,...result,
    changed:result.scheduled.length>0||result.cancelled>0});
}

// --- Execution ---------------------------------------------------------------------------
const groupThousands=(n:number)=>String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g,' ');
function displayDate(ms:number,locale:'fr'|'en',offset:number):string {
  const [y,m,d]=localDate(ms,offset).split('-');
  return locale==='fr'?`${d}/${m}/${y}`:`${y}-${m}-${d}`;
}

async function runSummary(env:TenantJobsEnv,job:JobRow,tenant:TenantRow,product:ProductRow,http:typeof fetch):Promise<Outcome> {
  const p=JSON.parse(job.payload_json) as {shop_id:string;period:string;date:string};
  const res=await consumerCall(env,product.jobs_base_url,product.jobs_token_env,'/v1/jobs/summary',http,{method:'POST',requestId:job.job_key,
    body:{request_id:job.job_key,account_id:tenant.tenant_id,shop_id:p.shop_id,period:p.period,date:p.date}});
  if('error' in res)return res.error==='network'?{state:'retry',error:'network'}:{state:'failed',error:'jobs_not_configured'};
  if(res.status>=200&&res.status<300||res.status===409)return {state:'done'};
  return transient(res.status)?{state:'retry',error:`http_${res.status}`}:{state:'failed',error:`http_${res.status}`};
}

async function runDeadline(env:TenantJobsEnv,job:JobRow,tenant:TenantRow,product:ProductRow,http:typeof fetch,now:number):Promise<Outcome> {
  if(!tenant.notify_to)return {state:'failed',error:'notify_to_missing'};
  const payload=JSON.parse(job.payload_json) as {ends_at:string;plan?:string};
  const renewal=productSettings(product).renewal;
  const planKey=payload.plan&&renewal?.plans[payload.plan]?payload.plan:renewal?.default_plan;
  const plan=planKey?renewal?.plans[planKey]:undefined;
  if(!planKey||!plan)return {state:'failed',error:'renewal_not_configured'};
  const link=await consumerCall(env,product.payments_base_url,product.payments_token_env,'/v1/payment-links',http,{method:'POST',
    requestId:job.job_key,body:{request_id:job.job_key,account_id:tenant.tenant_id,plan:planKey,months:plan.months,
      ...(plan.amount_xaf===undefined?{}:{amount_xaf:plan.amount_xaf}),phone:tenant.notify_to}});
  if('error' in link)return link.error==='network'?{state:'retry',error:'payments_network'}:{state:'failed',error:'payments_not_configured'};
  if(link.status<200||link.status>=300)
    return transient(link.status)?{state:'retry',error:`payments_http_${link.status}`}:{state:'failed',error:`payments_http_${link.status}`};
  const linkUrl=record(link.data)?.link_url;
  if(typeof linkUrl!=='string'||!/^https:\/\/[^\s]{1,240}$/.test(linkUrl))return {state:'failed',error:'payments_invalid_link'};
  // The orchestrator's computed amount wins; the configured one is only a fallback for orchestrators that do not echo it.
  const echoed=record(link.data)?.amount_xaf;
  const amount=typeof echoed==='number'&&Number.isSafeInteger(echoed)&&echoed>0?echoed:plan.amount_xaf;
  if(job.kind==='renewal_reminder'&&amount===undefined)return {state:'failed',error:'payments_amount_missing'};
  const endDate=displayDate(Date.parse(payload.ends_at),tenant.locale,scheduleOffsetMs(env));
  const template=job.kind==='renewal_reminder'
    ?{name:'renewal_reminder' as const,params:{plan:planKey,end_date:endDate,amount:`${groupThousands(amount as number)} XAF`,link:linkUrl}}
    :{name:'read_only_notice' as const,params:{end_date:endDate,link:linkUrl}};
  const sent=await sendTenantMessage(env,{tenant_id:tenant.tenant_id,to:tenant.notify_to,idempotency_key:job.job_key,template},null,http,now);
  return sendOutcome(sent);
}

/** GET {payments_base_url}/v1/payments/{ref}: only a `paid` payment is confirmed, with the amount actually paid. */
async function runPaymentConfirmation(env:TenantJobsEnv,job:JobRow,tenant:TenantRow,product:ProductRow,http:typeof fetch,now:number):Promise<Outcome> {
  if(!tenant.notify_to)return {state:'failed',error:'notify_to_missing'};
  const payload=JSON.parse(job.payload_json) as {payment_ref:string;ends_at:string};
  const res=await consumerCall(env,product.payments_base_url,product.payments_token_env,`/v1/payments/${encodeURIComponent(payload.payment_ref)}`,
    http,{method:'GET',requestId:job.job_key});
  if('error' in res)return res.error==='network'?{state:'retry',error:'payments_network'}:{state:'failed',error:'payments_not_configured'};
  if(res.status!==200)return transient(res.status)?{state:'retry',error:`payments_http_${res.status}`}:{state:'failed',error:`payments_http_${res.status}`};
  const data=record(res.data);
  const status=data?.status;
  if(status==='pending'||status==='creating')return {state:'retry',error:`payment_${status}`};
  if(status!=='paid')return {state:'failed',error:`payment_${typeof status==='string'?status.slice(0,30):'invalid'}`};
  if(data?.reference!==undefined&&data.reference!==payload.payment_ref)return {state:'failed',error:'payment_reference_mismatch'};
  const amount=data?.amount_xaf;
  if(typeof amount!=='number'||!Number.isSafeInteger(amount)||amount<=0)return {state:'failed',error:'payments_amount_missing'};
  const template={name:'payment_confirmation' as const,params:{amount:`${groupThousands(amount)} XAF`,
    end_date:displayDate(Date.parse(payload.ends_at),tenant.locale,scheduleOffsetMs(env)),reference:payload.payment_ref}};
  const sent=await sendTenantMessage(env,{tenant_id:tenant.tenant_id,to:tenant.notify_to,idempotency_key:job.job_key,template},null,http,now);
  return sendOutcome(sent);
}
function sendOutcome(sent:{status:number;body:unknown}):Outcome {
  if(sent.status===200||sent.status===202)return {state:'done'};
  const code=String(record(record(sent.body)?.error)?.code??sent.status);
  return sent.status===503||sent.status===429||(sent.status===409&&code==='in_progress')?{state:'retry',error:code}:{state:'failed',error:code};
}

async function claimJob(db:NotifyDatabase,job:JobRow,now:number):Promise<boolean> {
  const row=await db.prepare(`UPDATE notify_jobs SET state='running',attempts=attempts+1,lease_until_ms=?1,updated_at_ms=?2
    WHERE job_key=?3 AND state=?4 AND attempts=?5 RETURNING job_key`)
    .bind(now+JOB_LEASE_MS,now,job.job_key,job.state,job.attempts).first<{job_key:string}>();
  return Boolean(row);
}
async function settleJob(db:NotifyDatabase,job:JobRow,outcome:Outcome,now:number) {
  const attempts=job.attempts+1;
  const state=outcome.state==='retry'&&attempts>=MAX_ATTEMPTS?'failed':outcome.state==='retry'?'pending':outcome.state;
  await db.prepare(`UPDATE notify_jobs SET state=?1,due_at_ms=?2,lease_until_ms=0,last_error=?3,updated_at_ms=?4
    WHERE job_key=?5 AND state='running'`)
    .bind(state,state==='pending'?now+backoffMs(attempts):job.due_at_ms,outcome.error??null,now,job.job_key).run();
  if(state==='failed')console.warn(JSON.stringify({event:'notify.tenant_job_failed',kind:job.kind,error:outcome.error??null,attempts}));
}

export async function runDueJobs(env:TenantJobsEnv,db:NotifyDatabase,http:typeof fetch,now=Date.now(),limit=10):Promise<number> {
  const due=(await db.prepare(`SELECT job_key,tenant_id,kind,due_at_ms,payload_json,state,attempts,lease_until_ms FROM notify_jobs
    WHERE (state='pending' AND due_at_ms<=?1) OR (state='running' AND lease_until_ms<?1) ORDER BY due_at_ms LIMIT ?2`)
    .bind(now,limit).all<JobRow>()).results??[];
  let ran=0;
  for(const job of due){
    if(!await claimJob(db,job,now))continue;
    ran++;
    let outcome:Outcome;
    try{
      const tenant=await getTenant(db,job.tenant_id);
      const product=tenant?await getProduct(db,tenant.product):null;
      if(!tenant||!product)outcome={state:'failed',error:'unknown_tenant'};
      else if(tenant.enabled!==1)outcome={state:'failed',error:'tenant_disabled'};
      else outcome=job.kind==='summary'?await runSummary(env,job,tenant,product,http)
        :job.kind==='payment_confirmation'?await runPaymentConfirmation(env,job,tenant,product,http,now)
        :await runDeadline(env,job,tenant,product,http,now);
    }catch{outcome={state:'retry',error:'internal_error'};}
    await settleJob(db,job,outcome,now);
  }
  return ran;
}

/** Cron entry point (every 5 min): refresh schedules, create due summaries, run due jobs, prune history. */
export async function runTenantJobs(env:TenantJobsEnv,http:typeof fetch,now=Date.now()) {
  const db=env.NOTIFY_DB;
  if(!enabled(env)||!db)return {created:0,ran:0};
  await refreshStaleSchedules(env,db,http,now);
  const created=await materializeSummaries(env,db,now);
  const ran=await runDueJobs(env,db,http,now);
  await db.prepare(`DELETE FROM notify_jobs WHERE state IN ('done','failed','cancelled') AND updated_at_ms<?1`).bind(now-90*DAY_MS).run();
  return {created,ran};
}
