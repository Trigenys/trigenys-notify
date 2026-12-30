/**
 * POST /v1/alerts: operational alerts from an authenticated caller to the operator.
 *
 * Delivered on the existing ops Telegram chat (TELEGRAM_BOT_TOKEN + OPS_TELEGRAM_CHAT_ID), never on
 * WhatsApp: a caller usually alerts because WhatsApp delivery is failing. Deduplicated per
 * (caller, dedup_key) within a window; a retry with the same X-Request-Id replays the first answer.
 * Logs carry caller, code and state only; the summary is never logged and phone-like digit runs are masked.
 */
import {TelegramAdapter,renderStaffMessage} from './channels.js';
import {authenticateCaller,enabled,fail,json,readBody,record,type TenantPlatformEnv} from './tenant-common.js';

export interface OpsAlertsEnv extends TenantPlatformEnv {
  TELEGRAM_BOT_TOKEN?:string;
  OPS_TELEGRAM_CHAT_ID?:string;
  /** Optional dedup window in seconds (60..86400). Default 3600. */
  NOTIFY_ALERT_WINDOW_S?:string;
  /** Explicit opt-in caller names for confirmed receipts. */
  NOTIFY_CONFIRMED_ALERT_CALLERS_JSON?:string;
}
export interface AlertRequest {severity:'warning'|'critical';code:string;summary:string;dedup_key:string;}

const CODE=/^[a-z][a-z0-9_.:-]{0,63}$/;
const KEY=/^[A-Za-z0-9_.:@-]{1,160}$/;
const REQUEST_ID=/^[\x21-\x7e]{1,128}$/;

export function parseAlert(value:unknown):{alert:AlertRequest}|{error:string} {
  const v=record(value);
  if(!v)return {error:'body must be a JSON object'};
  const allowed=new Set(['severity','code','summary','dedup_key']);
  const extra=Object.keys(v).find(k=>!allowed.has(k));
  if(extra)return {error:'unknown field: '+extra};
  if(v.severity!=='warning'&&v.severity!=='critical')return {error:'severity must be warning or critical'};
  if(typeof v.code!=='string'||!CODE.test(v.code))return {error:'code is required (1-64 chars [a-z0-9_.:-], starting with a letter)'};
  if(typeof v.summary!=='string'||!v.summary.trim()||[...v.summary].length>500)return {error:'summary is required (1-500 characters)'};
  if(typeof v.dedup_key!=='string'||!KEY.test(v.dedup_key))return {error:'dedup_key is required (1-160 chars [A-Za-z0-9_.:@-])'};
  return {alert:{severity:v.severity,code:v.code,summary:v.summary.trim(),dedup_key:v.dedup_key}};
}

/** Masks any phone-like digit run so a careless caller cannot push a full number to the ops chat. */
export function redact(text:string):string {
  return text.replace(/\+?\d[\d ]{6,}\d/g,m=>{const d=m.replace(/\D/g,'');return d.length<8?m:'••'+d.slice(-2);});
}

function windowMs(env:OpsAlertsEnv):number {
  const s=Number(env.NOTIFY_ALERT_WINDOW_S);
  return Number.isSafeInteger(s)&&s>=60&&s<=86400?s*1000:3600_000;
}

export async function cleanupOpsAlerts(db:NonNullable<OpsAlertsEnv['NOTIFY_DB']>,now=Date.now(),retentionMs=7*86400000) {
  await db.prepare('DELETE FROM notify_ops_alerts WHERE last_sent_ms<?1').bind(now-retentionMs).run();
  await db.prepare('DELETE FROM notify_confirmed_ops_alerts WHERE updated_ms<?1').bind(now-30*86400000).run();
}

export async function handleOpsAlert(request:Request,env:OpsAlertsEnv,http:typeof fetch,now=Date.now()):Promise<Response> {
  if(!enabled(env))return fail(404,'not_found','tenant platform is disabled (NOTIFY_TENANTS_ENABLED)');
  if(request.method!=='POST')return fail(405,'method_not_allowed','use POST',{allow:'POST'});
  const db=env.NOTIFY_DB;
  if(!db)return fail(503,'storage_unavailable','NOTIFY_DB binding is missing');
  const caller=authenticateCaller(request,env);
  if(!caller)return fail(401,'unauthorized','a valid caller bearer token is required');
  const requestId=request.headers.get('x-request-id');
  if(!requestId||!REQUEST_ID.test(requestId))return fail(400,'invalid_request','X-Request-Id header is required (1-128 visible ASCII chars)');
  const raw=await readBody(request,4096);
  if(raw===null)return fail(413,'body_too_large','body exceeds 4 KiB');
  let data:unknown;
  try{data=JSON.parse(raw);}catch{return fail(400,'invalid_json','body must be JSON');}
  const parsed=parseAlert(data);
  if('error' in parsed)return fail(400,'invalid_request',parsed.error);
  const a=parsed.alert,window=windowMs(env);
  let telegram:TelegramAdapter;
  try{telegram=new TelegramAdapter({token:env.TELEGRAM_BOT_TOKEN??'',chatId:env.OPS_TELEGRAM_CHAT_ID??''},http);}
  catch{
    console.warn('notify.ops_alert_unconfigured',caller.name,a.code);
    return fail(503,'alert_channel_unavailable','the ops alert channel is not configured',{'retry-after':'300'});
  }
  const mode=request.headers.get('x-notify-receipt-mode');
  if(mode!==null){
    if(mode!=='confirmed-v1')return fail(400,'invalid_request','unsupported receipt mode');
    let callers:unknown;
    try{callers=JSON.parse(env.NOTIFY_CONFIRMED_ALERT_CALLERS_JSON??'[]');}catch{return fail(503,'alert_channel_unavailable','confirmed alerts not configured');}
    if(!Array.isArray(callers)||!callers.includes(caller.name))return fail(403,'forbidden','confirmed receipt mode not enabled');
    return confirmedAlert(db,caller.name,requestId,a,telegram,now);
  }
  const prior=await db.prepare('SELECT request_id,last_sent_ms FROM notify_ops_alerts WHERE caller=?1 AND dedup_key=?2')
    .bind(caller.name,a.dedup_key).first<{request_id:string;last_sent_ms:number}>();
  // shortcut: a same-id retry racing the first attempt also gets 202 before Telegram answered; fine for fire-and-forget alerts.
  if(prior&&prior.request_id===requestId&&prior.last_sent_ms>0)return json(202,{state:'sent'});
  // Atomic claim: only the request that opens a new window sends.
  const claimed=await db.prepare(`INSERT INTO notify_ops_alerts(caller,dedup_key,request_id,last_sent_ms) VALUES(?1,?2,?3,?4)
    ON CONFLICT(caller,dedup_key) DO UPDATE SET request_id=excluded.request_id,last_sent_ms=excluded.last_sent_ms
    WHERE notify_ops_alerts.last_sent_ms<=?5 RETURNING 1 AS ok`)
    .bind(caller.name,a.dedup_key,requestId,now,now-window).first<{ok:number}>();
  if(!claimed){
    console.info('notify.ops_alert',{caller:caller.name,code:a.code,state:'suppressed'});
    return json(200,{state:'suppressed',window_s:window/1000});
  }
  const result=await telegram.send({
    project:caller.name,eventId:'ops-alert-'+a.dedup_key,priority:a.severity==='critical'?'critical':'high',
    title:(a.severity==='critical'?'🔴 ':'🟠 ')+caller.name+' · '+a.code,body:redact(a.summary)});
  if(!result.accepted){
    // Reopen the window so the caller's retry can deliver.
    await db.prepare('UPDATE notify_ops_alerts SET last_sent_ms=0 WHERE caller=?1 AND dedup_key=?2 AND request_id=?3')
      .bind(caller.name,a.dedup_key,requestId).run();
    console.warn('notify.ops_alert',{caller:caller.name,code:a.code,state:'failed',provider:result.code});
    return fail(503,'alert_channel_unavailable','the ops alert channel did not accept the alert',{'retry-after':'60'});
  }
  console.info('notify.ops_alert',{caller:caller.name,code:a.code,state:'sent'});
  return json(202,{state:'sent'});
}

/** Per-event receipt, separate from legacy time-window dedup. Pending/uncertain never imply sent. */
async function confirmedAlert(db:NonNullable<OpsAlertsEnv['NOTIFY_DB']>,caller:string,requestId:string,a:AlertRequest,telegram:TelegramAdapter,now:number):Promise<Response>{
  const sent=()=>json(202,{state:'sent'},{'x-notify-receipt-mode':'confirmed-v1'});
  const unavailable=()=>fail(503,'alert_receipt_unresolved','confirmed delivery not available',{'retry-after':'60'});
  try{
    const prior=await db.prepare('SELECT request_id,code,severity,state FROM notify_confirmed_ops_alerts WHERE caller=?1 AND dedup_key=?2')
      .bind(caller,a.dedup_key).first<{request_id:string;code:string;severity:string;state:string}>();
    if(prior&&(prior.request_id!==requestId||prior.code!==a.code||prior.severity!==a.severity))
      return fail(409,'idempotency_conflict','confirmed event identity reused');
    if(prior?.state==='sent')return sent();
    const claim=await db.prepare(`INSERT INTO notify_confirmed_ops_alerts(caller,dedup_key,request_id,code,severity,state,attempts,updated_ms,next_attempt_ms)
      VALUES(?1,?2,?3,?4,?5,'pending',1,?6,0)
      ON CONFLICT(caller,dedup_key) DO UPDATE SET state='pending',attempts=notify_confirmed_ops_alerts.attempts+1,updated_ms=excluded.updated_ms
      WHERE notify_confirmed_ops_alerts.request_id=excluded.request_id AND notify_confirmed_ops_alerts.code=excluded.code
        AND notify_confirmed_ops_alerts.severity=excluded.severity AND notify_confirmed_ops_alerts.state='retryable'
        AND notify_confirmed_ops_alerts.next_attempt_ms<=excluded.updated_ms
      RETURNING attempts`).bind(caller,a.dedup_key,requestId,a.code,a.severity,now).first<{attempts:number}>();
    if(!claim)return unavailable();
    const text=renderStaffMessage({project:caller,eventId:'ops-alert-'+a.dedup_key,priority:a.severity==='critical'?'critical':'high',
      title:(a.severity==='critical'?'🔴 ':'🟠 ')+caller+' · '+a.code,body:redact(a.summary)});
    const result=await telegram.sendInteractive(text);
    // A 429 or an explicit refusal is a certain non-delivery: the same event stays deliverable, without attempt cap.
    const undelivered=!result.accepted&&(result.safeToRetry||result.rejected===true);
    const state=result.accepted?'sent':undelivered?'retryable':'uncertain';
    const delay=result.accepted?0:Math.max(result.safeToRetry?60:300,result.retryAfterSeconds??0)*1000;
    const saved=await db.prepare(`UPDATE notify_confirmed_ops_alerts SET state=?1,updated_ms=?2,next_attempt_ms=?3
      WHERE caller=?4 AND dedup_key=?5 AND request_id=?6 AND state='pending' AND attempts=?7 RETURNING state`)
      .bind(state,now,now+delay,caller,a.dedup_key,requestId,claim.attempts).first<{state:string}>();
    if(saved?.state==='sent')return sent();
    return unavailable();
  }catch{return unavailable();}
}

/** Pending longer than this means the sender was interrupted between claim and result. */
const STUCK_MS=10*60000;

/**
 * Tells the operator, once per event, which confirmed alerts have no known outcome.
 * They are never resent automatically: the original message may have arrived.
 */
export async function reportUnresolvedAlerts(env:OpsAlertsEnv,http:typeof fetch,now=Date.now()):Promise<number> {
  const db=env.NOTIFY_DB;
  if(!db||!env.TELEGRAM_BOT_TOKEN||!env.OPS_TELEGRAM_CHAT_ID)return 0;
  const telegram=new TelegramAdapter({token:env.TELEGRAM_BOT_TOKEN,chatId:env.OPS_TELEGRAM_CHAT_ID},http);
  // Atomic claim: overlapping cron runs cannot report the same rows.
  const rows=(await db.prepare(`UPDATE notify_confirmed_ops_alerts SET reported_ms=?1
    WHERE reported_ms IS NULL AND state IN ('pending','uncertain') AND updated_ms<=?2 RETURNING caller,code`)
    .bind(now,now-STUCK_MS).all<{caller:string;code:string}>()).results??[];
  if(!rows.length)return 0;
  const counts=new Map<string,number>();
  for(const r of rows){const k=r.caller+' · '+r.code;counts.set(k,(counts.get(k)??0)+1);}
  const lines=[...counts].slice(0,20).map(([k,n])=>k+' : '+n);
  if(counts.size>20)lines.push('… et '+(counts.size-20)+' autres types');
  const result=await telegram.send({project:'notify',eventId:'ops-alert-unresolved-'+now,priority:'critical',
    title:'🔴 '+rows.length+' alerte(s) sans confirmation de réception',body:lines.join('\n')});
  // A repeated summary is harmless, a lost one is not: reopen on any doubt.
  if(!result.accepted)await db.prepare('UPDATE notify_confirmed_ops_alerts SET reported_ms=NULL WHERE reported_ms=?1').bind(now).run();
  console.warn('notify.ops_alert_unresolved',{count:rows.length,state:result.accepted?'reported':'failed'});
  return rows.length;
}
