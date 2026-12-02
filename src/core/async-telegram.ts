import {archivedJob} from './async-dedup-archive.js';
import {equalSecret} from './email-dispatch.js';
import {plainObject} from './email-contracts.js';
import {prepareTelegram,telegramProducerKey,dispatchTelegram,type TelegramDispatchEnv} from './telegram-dispatch.js';
import {fingerprintJob,sealJobPayload,openJobPayload,persistJob,publishDue,type JobRef,type DeliveryClaim,type DeliveryOutcome,type QueueProducer} from './async-outbox.js';

export const ASYNC_TELEGRAM_ROUTE=/^\/v2\/dispatch\/([a-z][a-z0-9-]{1,48})\/telegram(?:\/([a-f0-9]{64}))?$/;
export interface AsyncTelegramEnv extends TelegramDispatchEnv {
  NOTIFY_ASYNC_ENABLED?:string;
  NOTIFY_ASYNC_INTAKE_PAUSED?:string;
  NOTIFY_ASYNC_TELEGRAM_PROJECTS_JSON?:string;
  NOTIFY_ASYNC_KEYRING_JSON?:string;
  NOTIFY_ASYNC_TRANSACTIONAL?:QueueProducer;
}
const reply=(status:number,body:object,headers:Record<string,string>={})=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'no-store',...headers}});
const encode=new TextEncoder();
function decodeKey(value:unknown){
  if(typeof value!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(value))throw Error('KEYRING_INVALID');
  const bytes=Uint8Array.from(atob(value),c=>c.charCodeAt(0));
  if(bytes.length!==32)throw Error('KEYRING_INVALID');return bytes;
}
async function keys(env:AsyncTelegramEnv,requestedId?:string){
  const ring=plainObject(JSON.parse(env.NOTIFY_ASYNC_KEYRING_JSON||'{}')),entries=plainObject(ring?.encryption);
  const id=requestedId??ring?.active;
  if(typeof id!=='string'||!/^[A-Za-z0-9_-]{1,32}$/.test(id)||!entries||!Object.hasOwn(entries,id))throw Error('KEYRING_INVALID');
  const enc=decodeKey(entries[id]),mac=decodeKey(ring?.fingerprint);
  if(enc.every((b,i)=>b===mac[i]))throw Error('KEYRING_INVALID');
  return {id,encryption:await crypto.subtle.importKey('raw',enc,'AES-GCM',false,['encrypt','decrypt']),
    fingerprint:await crypto.subtle.importKey('raw',mac,{name:'HMAC',hash:'SHA-256'},false,['sign'])};
}
function allowed(env:AsyncTelegramEnv,project:string){
  try{const p=plainObject(JSON.parse(env.NOTIFY_ASYNC_TELEGRAM_PROJECTS_JSON||'{}'));
    return env.NOTIFY_ASYNC_ENABLED==='true'&&!!p&&Object.hasOwn(p,project)&&p[project]===true;}
  catch{return false;}
}
function requestV1(project:string,key:string,body:string){
  return new Request('https://notify.internal/v1/dispatch/'+project+'/telegram',{method:'POST',
    headers:{'content-type':'application/json','x-notify-auth':key},body});
}
async function credentialFingerprint(key:CryptoKey,producer:string){
  const signature=await crypto.subtle.sign('HMAC',key,encode.encode('notify:telegram:credential:'+producer));
  return Array.from(new Uint8Array(signature),b=>b.toString(16).padStart(2,'0')).join('');
}
/** Internal pilot: only Telegram transactional jobs. API v2 acceptance is durable intake, not delivery. */
export async function dispatchAsyncTelegram(request:Request,env:AsyncTelegramEnv,now=Date.now()){
  const match=new URL(request.url).pathname.match(ASYNC_TELEGRAM_ROUTE);
  if(!match)return reply(404,{error:'NOT_FOUND'});
  const [,project,id]=match;
  const key=telegramProducerKey(env,project),auth=request.headers.get('x-notify-auth')||'';
  if(!key)return reply(503,{error:'INGEST_NOT_CONFIGURED'});
  if(auth.length>256||!equalSecret(key,auth))return reply(401,{error:'UNAUTHORIZED'});
  if(!allowed(env,project)||!env.NOTIFY_DB)return reply(503,{error:'ASYNC_DISABLED'});
  const db=env.NOTIFY_DB;
  if(id){
    if(request.method!=='GET')return reply(405,{error:'METHOD_NOT_ALLOWED'});
    try{
      const row=await db.prepare(`SELECT state,attempts,updated_at_ms FROM notify_async_jobs WHERE project=?1 AND channel='telegram' AND event_id=?2`)
        .bind(project,id).first<{state:string;attempts:number;updated_at_ms:number}>();
      if(row)return reply(200,{project,channel:'telegram',eventId:id,state:row.state,attempts:row.attempts,updatedAt:row.updated_at_ms});
      const archived=await archivedJob(db,project,'telegram',id);
      return archived?reply(200,{project,channel:'telegram',eventId:id,state:archived.state,attempts:null,updatedAt:archived.updated_at_ms,archived:true})
        :reply(404,{error:'NOT_FOUND'});
    }catch{return reply(503,{error:'OUTBOX_UNAVAILABLE'});}
  }
  if(request.method!=='POST')return reply(405,{error:'METHOD_NOT_ALLOWED'});
  if(env.NOTIFY_ASYNC_INTAKE_PAUSED==='true')return reply(503,{error:'ASYNC_INTAKE_PAUSED'},{'retry-after':'60'});
  if(!env.NOTIFY_ASYNC_TRANSACTIONAL)return reply(503,{error:'QUEUE_NOT_CONFIGURED'});
  const upstream=new URL(request.url);upstream.pathname='/v1/dispatch/'+project+'/telegram';
  const prepared=await prepareTelegram(new Request(upstream,request),env,now);
  if(prepared instanceof Response)return prepared;
  const event=prepared.event,expiresAt=Date.parse(event.expiresAt);
  const ref:JobRef={project,channel:'telegram',eventId:event.id,priority:'transactional'};
  try{
    const k=await keys(env);
    const payload=JSON.stringify({event,botId:prepared.botToken.split(':')[0],
      credential:await credentialFingerprint(k.fingerprint,prepared.key)});
    const result=await persistJob(db,{...ref,createdAt:Date.parse(event.occurredAt),expiresAt,
      sealedPayload:await sealJobPayload(ref,expiresAt,payload,k.encryption,k.id),
      payloadHash:await fingerprintJob(ref,expiresAt,payload,k.fingerprint)},now);
    // Best effort immediate publish. The committed job remains recoverable if this fails.
    if(result.state==='pending'){
      try{await publishDue(db,'transactional',env.NOTIFY_ASYNC_TRANSACTIONAL,now,1);}catch{/* scheduler reconciles */}
    }
    return reply(202,{accepted:true,acceptance:'durable_intake',project,channel:'telegram',eventId:event.id,state:result.state});
  }catch(e){
    if(e instanceof Error&&e.message==='EVENT_ID_REUSED')return reply(409,{error:'EVENT_ID_REUSED'});
    if(e instanceof Error&&e.message==='ASYNC_CAPACITY_EXCEEDED')return reply(429,{error:'ASYNC_CAPACITY_EXCEEDED'},{'retry-after':'60'});
    return reply(503,{error:'OUTBOX_UNAVAILABLE'});
  }
}
/** Reuse v1 receipts/quotas and transport so v1 and v2 cannot independently send the same event.
 * A changed producer credential or bot identity stops queued delivery instead of bypassing receipts. */
export async function executeAsyncTelegram(claim:DeliveryClaim,env:AsyncTelegramEnv,http:typeof fetch=fetch,now=Date.now()):Promise<DeliveryOutcome>{
  if(claim.channel!=='telegram'||claim.priority!=='transactional')return {kind:'dead'};
  if(!allowed(env,claim.project))return {kind:'dead'};
  if(now>=claim.expiresAt)return {kind:'retry',delayMs:1000};
  const key=telegramProducerKey(env,claim.project);
  if(!key)return {kind:'retry',delayMs:60000};
  let envelope:Record<string,unknown>|null;
  try{
    const k=await keys(env,claim.sealedPayload.split('.')[1]);
    envelope=plainObject(JSON.parse(await openJobPayload(claim,claim.expiresAt,claim.sealedPayload,k.encryption,k.id)));
    if(!envelope||envelope.credential!==await credentialFingerprint(k.fingerprint,key))return {kind:'dead'};
  }catch{return {kind:'uncertain'};}
  const body=JSON.stringify(envelope.event);
  const prepared=await prepareTelegram(requestV1(claim.project,key,body),env,now);
  if(prepared instanceof Response){
    return prepared.status===503?{kind:'retry',delayMs:60000}:{kind:'dead'};
  }
  if(prepared.event.id!==claim.eventId||Date.parse(prepared.event.expiresAt)!==claim.expiresAt||
    prepared.botToken.split(':')[0]!==envelope.botId)return {kind:'dead'};
  const result=await dispatchTelegram(requestV1(claim.project,key,body),env,http,now);
  if(result.status===202)return {kind:'accepted'};
  if(result.status===429){
    const seconds=Number(result.headers.get('retry-after')||'60');
    const delay=Number.isSafeInteger(seconds)&&seconds>0?Math.min(86400000,Math.max(60000,seconds*1000)):60000;
    const body=await result.json().catch(()=>null) as {error?:string}|null;
    return {kind:body?.error==='RATE_LIMITED'?'defer':'retry',delayMs:Math.min(86400000,delay+Math.floor(Math.random()*10000))};
  }
  if(result.status===409||result.status===400||result.status===401)return {kind:'dead'};
  // A 503 may follow provider acceptance or a receipt write failure; do not resend blindly.
  return {kind:'uncertain'};
}
