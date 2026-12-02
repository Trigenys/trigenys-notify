import {hasResolvedAsyncFence} from './async-dedup-archive.js';
import {TelegramAdapter,type TelegramCallbackButton} from './channels.js';
import {equalSecret,limitedJson} from './email-dispatch.js';
import {plainObject} from './email-contracts.js';
import type {NotifyDatabase} from './group-routing.js';

export const TELEGRAM_ROUTE=/^\/v1\/dispatch\/([a-z][a-z0-9-]{1,48})\/telegram$/;
export interface TelegramDispatchEnv {
  [key:string]:unknown;
  TELEGRAM_DISPATCH_ENABLED?:string;
  TELEGRAM_PROJECTS_JSON?:string;
  TELEGRAM_SHARED_BUDGET_ENABLED?:string;
  TELEGRAM_SHARED_BUDGET_JSON?:string;
  NOTIFY_DB?:NotifyDatabase;
}
const reply=(status:number,body:object,headers:Record<string,string>={})=>new Response(JSON.stringify(body),{
  status,headers:{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff',...headers}
});
const encoder=new TextEncoder();
function parseEvent(value:unknown,project:string,prefixes:string[],now:number){
  const d=plainObject(value),m=plainObject(d?.message);
  if(!d||!m||Object.keys(d).some(k=>!['version','project','id','occurredAt','expiresAt','recipient','message'].includes(k))||
    Object.keys(m).some(k=>!['text','buttons'].includes(k))||d.version!==1||d.project!==project||
    typeof d.id!=='string'||!/^[a-f0-9]{64}$/.test(d.id)||
    typeof d.recipient!=='string'||!/^\d{5,16}$/.test(d.recipient)||d.recipient.startsWith('0')||
    typeof d.occurredAt!=='string'||typeof d.expiresAt!=='string'||
    !Number.isFinite(Date.parse(d.occurredAt))||!Number.isFinite(Date.parse(d.expiresAt))||
    Date.parse(d.occurredAt)>now+60000||Date.parse(d.expiresAt)<=now||
    Date.parse(d.expiresAt)<=Date.parse(d.occurredAt)||Date.parse(d.expiresAt)-Date.parse(d.occurredAt)>86400000||
    typeof m.text!=='string'||!m.text.trim()||m.text.length>4096||
    !Array.isArray(m.buttons)||m.buttons.length<1||m.buttons.length>4)throw Error('INVALID_EVENT');
  const buttons:TelegramCallbackButton[][]=[];
  for(const row of m.buttons){
    if(!Array.isArray(row)||row.length<1||row.length>4)throw Error('INVALID_BUTTONS');
    const clean:TelegramCallbackButton[]=[];
    for(const item of row){
      const b=plainObject(item);
      if(!b||Object.keys(b).some(k=>!['text','callback_data'].includes(k))||
        typeof b.text!=='string'||!b.text.trim()||b.text.length>80||
        typeof b.callback_data!=='string'||encoder.encode(b.callback_data).length>64||
        !prefixes.some(p=>b.callback_data===p||(typeof b.callback_data==='string'&&b.callback_data.startsWith(p+':'))))
        throw Error('INVALID_BUTTON');
      clean.push({text:b.text,callback_data:b.callback_data});
    }
    buttons.push(clean);
  }
  return {version:1,project,id:d.id,occurredAt:d.occurredAt,expiresAt:d.expiresAt,recipient:d.recipient,message:{text:m.text,buttons}};
}
const WINDOW_MS=3600000;
function limitsFor(policy:Record<string,unknown>){
  const raw=policy.limits===undefined?{perHour:60,perRecipientPerHour:10}:plainObject(policy.limits);
  if(!raw)return null;
  const p=raw.perHour,r=raw.perRecipientPerHour;
  if(typeof p!=='number'||!Number.isInteger(p)||p<1||p>1000||
    typeof r!=='number'||!Number.isInteger(r)||r<1||r>p||r>100)return null;
  return {perHour:p,perRecipientPerHour:r};
}
type BotBudget={botId:string;recipientHash:string;perSecond:number;perMinute:number;perChatSecond:number};
/** Stable bot identity spans different project keys and secret aliases.
 * Chat fingerprints use the current bot secret, not the tenant credential. */
async function sharedBudget(env:TelegramDispatchEnv,botToken:string,recipient:string):Promise<BotBudget|null>{
  if(env.TELEGRAM_SHARED_BUDGET_ENABLED!=='true')return null;
  const config=plainObject(JSON.parse(env.TELEGRAM_SHARED_BUDGET_JSON||'{}'));
  const botId=botToken.split(':')[0];
  const p=config&&Object.hasOwn(config,botId)?plainObject(config[botId]):null;
  const s=p?.perSecond,m=p?.perMinute,chat=p?.perChatSecond;
  if(typeof s!=='number'||!Number.isInteger(s)||s<1||s>25||
    typeof m!=='number'||!Number.isInteger(m)||m<s||m>s*60||chat!==1)throw Error('PROVIDER_BUDGET_INVALID');
  const key=await crypto.subtle.importKey('raw',encoder.encode(botToken),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const digest=new Uint8Array(await crypto.subtle.sign('HMAC',key,encoder.encode('telegram:shared-chat:'+recipient)));
  return {botId,recipientHash:Array.from(digest,b=>b.toString(16).padStart(2,'0')).join(''),perSecond:s,perMinute:m,perChatSecond:chat};
}
async function reserveSharedAttempt(db:NotifyDatabase,project:string,recipientHash:string,now:number,
  limits:{perHour:number;perRecipientPerHour:number},budget:BotBudget){
  const id=crypto.randomUUID();
  const row=await db.prepare(`INSERT INTO notify_telegram_attempts(reservation_id,project,recipient_hash,created_at_ms,bot_id,bot_recipient_hash)
    SELECT ?1,?2,?3,?4,?8,?9
    WHERE (SELECT count(*) FROM notify_telegram_attempts WHERE project=?2 AND created_at_ms>?5)<?6
      AND (SELECT count(*) FROM notify_telegram_attempts WHERE project=?2 AND recipient_hash=?3 AND created_at_ms>?5)<?7
      AND (SELECT count(*) FROM notify_telegram_attempts WHERE bot_id=?8 AND created_at_ms>?10)<?11
      AND (SELECT count(*) FROM notify_telegram_attempts WHERE bot_id=?8 AND created_at_ms>?12)<?13
      AND (SELECT count(*) FROM notify_telegram_attempts WHERE bot_id=?8 AND bot_recipient_hash=?9 AND created_at_ms>?10)<?14
      AND NOT EXISTS(SELECT 1 FROM notify_telegram_bot_cooldown WHERE bot_id=?8 AND until_ms>?4)
    RETURNING reservation_id`).bind(id,project,recipientHash,now,now-WINDOW_MS,limits.perHour,limits.perRecipientPerHour,
      budget.botId,budget.recipientHash,now-1000,budget.perSecond,now-60000,budget.perMinute,budget.perChatSecond)
    .first<{reservation_id:string}>();
  return row?.reservation_id===id;
}
async function extendCooldown(db:NotifyDatabase,botId:string,until:number){
  await db.prepare(`INSERT INTO notify_telegram_bot_cooldown(bot_id,until_ms) VALUES(?1,?2)
    ON CONFLICT(bot_id) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)`).bind(botId,until).run();
}
async function receiptFor(db:NotifyDatabase,project:string,id:string){
  return db.prepare(`SELECT state,payload_hash,provider_message_id,attempts FROM notify_telegram_deliveries
    WHERE project=?1 AND event_id=?2`).bind(project,id).first<{state:string;payload_hash:string;provider_message_id:string|null;attempts:number}>();
}
/** Admission is one atomic SQLite write, not a racy read followed by an insert.
 * Count reservations conservatively, including failed or concurrent attempts. */
async function reserveAttempt(db:NotifyDatabase,project:string,recipientHash:string,now:number,limits:{perHour:number;perRecipientPerHour:number}){
  const id=crypto.randomUUID();
  const row=await db.prepare(`INSERT INTO notify_telegram_attempts(reservation_id,project,recipient_hash,created_at_ms)
    SELECT ?1,?2,?3,?4
    WHERE (SELECT count(*) FROM notify_telegram_attempts WHERE project=?2 AND created_at_ms>?5)<?6
      AND (SELECT count(*) FROM notify_telegram_attempts WHERE project=?2 AND recipient_hash=?3 AND created_at_ms>?5)<?7
    RETURNING reservation_id`).bind(id,project,recipientHash,now,now-WINDOW_MS,limits.perHour,limits.perRecipientPerHour)
    .first<{reservation_id:string}>();
  return row?.reservation_id===id;
}
async function claim(db:NotifyDatabase,project:string,id:string,hash:string,expiresAt:number){
  const token=crypto.randomUUID();
  const row=await db.prepare(`INSERT INTO notify_telegram_deliveries
    (project,event_id,payload_hash,state,claim_token,attempts,expires_at_ms,updated_at_ms)
    VALUES(?1,?2,?3,'sending',?4,1,?5,?6)
    ON CONFLICT(project,event_id) DO UPDATE SET state='sending',claim_token=excluded.claim_token,
    attempts=notify_telegram_deliveries.attempts+1,updated_at_ms=excluded.updated_at_ms
    WHERE notify_telegram_deliveries.state='retry' AND notify_telegram_deliveries.attempts<3
    AND notify_telegram_deliveries.payload_hash=excluded.payload_hash
    RETURNING claim_token`).bind(project,id,hash,token,expiresAt+86400000,Date.now()).first<{claim_token:string}>();
  if(row?.claim_token===token)return {state:'claimed' as const,token};
  const saved=await db.prepare(`SELECT state,payload_hash,provider_message_id FROM notify_telegram_deliveries
    WHERE project=?1 AND event_id=?2`).bind(project,id).first<{state:string;payload_hash:string;provider_message_id:string|null}>();
  if(!saved)throw Error('RECEIPT_UNAVAILABLE');
  if(saved.payload_hash!==hash)throw Error('EVENT_ID_REUSED');
  return saved.state==='accepted'&&saved.provider_message_id
    ?{state:'accepted' as const,messageId:saved.provider_message_id}:{state:'blocked' as const};
}
async function finish(db:NotifyDatabase,project:string,id:string,token:string,state:'accepted'|'retry'|'uncertain',messageId:string|null){
  const row=await db.prepare(`UPDATE notify_telegram_deliveries SET state=?4,provider_message_id=?5,updated_at_ms=?6
    WHERE project=?1 AND event_id=?2 AND claim_token=?3 AND state='sending' RETURNING state`)
    .bind(project,id,token,state,messageId,Date.now()).first<{state:string}>();
  if(!row)throw Error('RECEIPT_UNAVAILABLE');
}
export async function cleanupTelegramReceipts(db:NotifyDatabase):Promise<void>{
  await db.prepare(`DELETE FROM notify_telegram_deliveries WHERE rowid IN
    (SELECT rowid FROM notify_telegram_deliveries WHERE expires_at_ms<?1 ORDER BY expires_at_ms LIMIT 200)`)
    .bind(Date.now()).run();
  await db.prepare(`DELETE FROM notify_telegram_attempts WHERE rowid IN
    (SELECT rowid FROM notify_telegram_attempts WHERE created_at_ms<=?1 ORDER BY created_at_ms LIMIT 500)`)
    .bind(Date.now()-WINDOW_MS).run();
}
/** Resolve only this project's explicitly allowed producer binding. */
export function telegramProducerKey(env:TelegramDispatchEnv,project:string,policy?:Record<string,unknown>|null){
  if(!/^[a-z][a-z0-9-]{1,48}$/.test(project))return null;
  if(policy===undefined){
    try{const policies=plainObject(JSON.parse(env.TELEGRAM_PROJECTS_JSON||'{}'));
      policy=policies&&Object.hasOwn(policies,project)?plainObject(policies[project]):null;}
    catch{return null;}
  }
  const tenant=project.replaceAll('-','_').toUpperCase();
  const dedicated='TELEGRAM_'+tenant+'_INGEST_KEY',shared=tenant+'_NOTIFY_INGEST_KEY';
  const keyName=policy?.ingestKeySecret===undefined?dedicated:policy.ingestKeySecret;
  if(keyName!==dedicated&&keyName!==shared)return null;
  const key=env[keyName];
  return typeof key==='string'&&key.length>=32&&key.length<=256?key:null;
}
/** One authorized private recipient per stable event. Callback ownership stays with the configured bot. */
export async function prepareTelegram(request:Request,env:TelegramDispatchEnv,now=Date.now()){
  if(request.method!=='POST')return reply(405,{error:'METHOD_NOT_ALLOWED'});
  const project=new URL(request.url).pathname.match(TELEGRAM_ROUTE)?.[1];
  if(!project)return reply(404,{error:'NOT_FOUND'});
  let policy:Record<string,unknown>|null;
  try{
    const policies=plainObject(JSON.parse(env.TELEGRAM_PROJECTS_JSON||'{}'));
    policy=policies&&Object.hasOwn(policies,project)?plainObject(policies[project]):null;
  }catch{return reply(503,{error:'TELEGRAM_NOT_CONFIGURED'});}
  // Explicit policy may reuse this project's existing Notify producer credential.
  // Never accept another tenant's credential, an admin key or an implicit fallback.
  const key=telegramProducerKey(env,project,policy);
  if(typeof key!=='string'||key.length<32||key.length>256)return reply(503,{error:'INGEST_NOT_CONFIGURED'});
  const received=request.headers.get('x-notify-auth')||'';
  if(received.length>256||!equalSecret(key,received))return reply(401,{error:'UNAUTHORIZED'});
  if(env.TELEGRAM_DISPATCH_ENABLED!=='true'||policy?.enabled!==true)return reply(503,{error:'CHANNEL_DISABLED'});
  const limits=limitsFor(policy);
  if(!limits)return reply(503,{error:'TELEGRAM_NOT_CONFIGURED'});
  const secret=policy.botTokenSecret,prefixes=policy.callbackPrefixes;
  if(typeof secret!=='string'||!/^TELEGRAM_[A-Z0-9_]{1,60}$/.test(secret)||!Array.isArray(prefixes)||!prefixes.length||prefixes.length>32||
    !prefixes.every(p=>typeof p==='string'&&/^[a-zA-Z0-9_:-]{1,48}$/.test(p))||!env.NOTIFY_DB)
    return reply(503,{error:'TELEGRAM_NOT_CONFIGURED'});
  const botToken=env[secret];
  if(typeof botToken!=='string'||!/^\d{4,}:[a-zA-Z0-9_-]{15,}$/.test(botToken))return reply(503,{error:'TELEGRAM_NOT_CONFIGURED'});
  if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||''))return reply(415,{error:'JSON_REQUIRED'});
  let event:ReturnType<typeof parseEvent>;
  try{event=parseEvent(await limitedJson(request,16384),project,prefixes,now);}
  catch(error){return reply(error instanceof Error&&error.message==='BODY_TOO_LARGE'?413:400,{error:'INVALID_TELEGRAM_EVENT'});}
  return {project,key,limits,botToken,event,db:env.NOTIFY_DB};
}
/** v1 delivery and async executor share the exact authorization, validation and provider receipt path. */
export async function dispatchTelegram(request:Request,env:TelegramDispatchEnv,http:typeof fetch=fetch,now=Date.now()):Promise<Response>{
  const prepared=await prepareTelegram(request,env,now);
  if(prepared instanceof Response)return prepared;
  const {project,key,limits,botToken,event,db}=prepared;
  let token:string;
  let budget:BotBudget|null=null;
  const accepted=(messageId:string)=>reply(202,{accepted:true,project,channel:'telegram',eventId:event.id,messageId});
  try{
    const fingerprintKey=await crypto.subtle.importKey('raw',encoder.encode(key),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const digest=new Uint8Array(await crypto.subtle.sign('HMAC',fingerprintKey,encoder.encode(JSON.stringify({event,botId:botToken.split(':')[0]}))));
    const hash=Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
    const saved=await receiptFor(db,project,event.id);
    if(saved&&saved.payload_hash!==hash)return reply(409,{error:'EVENT_ID_REUSED'});
    if(saved?.state==='accepted'&&saved.provider_message_id)return accepted(saved.provider_message_id);
    if(saved&&(saved.state!=='retry'||saved.attempts>=3))return reply(503,{error:'TELEGRAM_DELIVERY_UNRESOLVED'});
    // Old async events cannot be reintroduced with refreshed timestamps after
    // synchronous receipt cleanup. The accepted receipt above still wins.
    if(await hasResolvedAsyncFence(db,project,'telegram',event.id))return reply(409,{error:'EVENT_ID_REUSED'});
    const recipientDigest=new Uint8Array(await crypto.subtle.sign('HMAC',fingerprintKey,encoder.encode('telegram:recipient:'+event.recipient)));
    const recipientHash=Array.from(recipientDigest,b=>b.toString(16).padStart(2,'0')).join('');
    budget=await sharedBudget(env,botToken,event.recipient);
    if(!(budget?await reserveSharedAttempt(db,project,recipientHash,now,limits,budget):await reserveAttempt(db,project,recipientHash,now,limits))){
      const cooldown=budget?await db.prepare('SELECT until_ms FROM notify_telegram_bot_cooldown WHERE bot_id=?1')
        .bind(budget.botId).first<{until_ms:number}>():null;
      const seconds=Math.min(86400,Math.max(60,Math.ceil(((cooldown?.until_ms??now)-now)/1000)));
      return reply(429,{error:'RATE_LIMITED'},{'retry-after':String(seconds)});
    }
    const receipt=await claim(db,project,event.id,hash,Date.parse(event.expiresAt));
    if(receipt.state==='accepted')return accepted(receipt.messageId);
    if(receipt.state!=='claimed')return reply(503,{error:'TELEGRAM_DELIVERY_UNRESOLVED'});
    token=receipt.token;
  }catch(error){return reply(error instanceof Error&&error.message==='EVENT_ID_REUSED'?409:503,{error:'TELEGRAM_RECEIPT_UNAVAILABLE'});}
  const result=await new TelegramAdapter({token:botToken,chatId:event.recipient},http).sendInteractive(event.message.text,event.message.buttons);
  try{
    if(budget&&!result.accepted&&result.safeToRetry)await extendCooldown(db,budget.botId,Math.max(now,Date.now())+(result.retryAfterSeconds??60)*1000);
    await finish(db,project,event.id,token,result.accepted?'accepted':result.safeToRetry?'retry':'uncertain',result.accepted?result.messageId:null);
  }
  catch{return reply(503,{error:'TELEGRAM_RECEIPT_UNAVAILABLE'});}
  return result.accepted?accepted(result.messageId):reply(result.safeToRetry?429:503,{error:result.safeToRetry?'TELEGRAM_RATE_LIMITED':'TELEGRAM_DELIVERY_UNRESOLVED'},result.safeToRetry?{'retry-after':String(result.retryAfterSeconds??60)}:{});
}
