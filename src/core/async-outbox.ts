import {archivedJob} from './async-dedup-archive.js';
import type {NotifyDatabase} from './group-routing.js';

export type AsyncChannel='email'|'telegram'|'whatsapp-direct'|'whatsapp';
export type AsyncPriority='critical'|'transactional'|'bulk';
export type AsyncState='pending'|'sending'|'accepted'|'uncertain'|'dead'|'expired';
export interface JobRef {project:string;channel:AsyncChannel;eventId:string;priority:AsyncPriority;}
export interface NewJob extends JobRef {payloadHash:string;sealedPayload:string;createdAt:number;expiresAt:number;}
export interface DeliveryClaim extends JobRef {token:string;sealedPayload:string;attempts:number;expiresAt:number;}
export interface IntakeLimits {perProject:number;perPriority:number;criticalReserve?:number;}
export const DEFAULT_INTAKE_LIMITS:Readonly<IntakeLimits>={perProject:100,perPriority:1000,criticalReserve:10};
export interface QueueProducer {
  send(body:JobRef):Promise<void>;
  metrics?():Promise<{backlogCount:number;backlogBytes:number;oldestMessageTimestamp?:Date}>;
}
const channels=new Set(['email','telegram','whatsapp-direct','whatsapp']);
const priorities=new Set(['critical','transactional','bulk']);
const MAX_ATTEMPTS=5, PUBLISH_LEASE=60000, REPUBLISH_DELAY=300000, DELIVERY_LEASE=60000;
const encode=new TextEncoder();
function validRef(r:JobRef){return /^[a-z][a-z0-9-]{1,48}$/.test(r.project)&&channels.has(r.channel)&&
  /^[a-f0-9]{64}$/.test(r.eventId)&&priorities.has(r.priority);}
function assertRef(r:JobRef){if(!validRef(r))throw Error('INVALID_JOB_REF');}
function aad(r:JobRef,expiresAt:number){return encode.encode(JSON.stringify([r.project,r.channel,r.eventId,r.priority,expiresAt]));}
function b64(bytes:Uint8Array){let s='';for(const b of bytes)s+=String.fromCharCode(b);return btoa(s);}
function unb64(value:string){return Uint8Array.from(atob(value),c=>c.charCodeAt(0));}
/** Called only after product authentication, policy validation and canonicalization.
 * Keys are injected by the future ingress, never persisted or placed on a queue. */
export async function sealJobPayload(r:JobRef,expiresAt:number,payload:string,key:CryptoKey,keyId:string){
  assertRef(r);
  const bytes=encode.encode(payload);
  if(!/^[a-zA-Z0-9_-]{1,32}$/.test(keyId)||bytes.length>65536||!Number.isSafeInteger(expiresAt))throw Error('INVALID_PAYLOAD');
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(r,expiresAt)},key,bytes);
  return 'v1.'+keyId+'.'+b64(iv)+'.'+b64(new Uint8Array(data));
}
export async function openJobPayload(r:JobRef,expiresAt:number,sealed:string,key:CryptoKey,keyId:string){
  assertRef(r);
  const parts=sealed.split('.');
  if(parts.length!==4||parts[0]!=='v1'||parts[1]!==keyId||sealed.length>90000)throw Error('INVALID_SEALED_PAYLOAD');
  const iv=unb64(parts[2]);if(iv.length!==12)throw Error('INVALID_SEALED_PAYLOAD');
  const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:aad(r,expiresAt)},key,unb64(parts[3]));
  return new TextDecoder('utf-8',{fatal:true}).decode(plain);
}
export async function fingerprintJob(r:JobRef,expiresAt:number,canonicalPayload:string,key:CryptoKey){
  assertRef(r);
  const bytes=encode.encode(JSON.stringify([r.project,r.channel,r.eventId,r.priority,expiresAt,canonicalPayload]));
  const sig=new Uint8Array(await crypto.subtle.sign('HMAC',key,bytes));
  return Array.from(sig,b=>b.toString(16).padStart(2,'0')).join('');
}
/** Atomic intake and outbox record. A successful commit is the future v2 acceptance boundary. */
export async function persistJob(db:NotifyDatabase,j:NewJob,now=Date.now(),limits:Readonly<IntakeLimits>=DEFAULT_INTAKE_LIMITS){
  if(!Number.isSafeInteger(limits.perProject)||!Number.isSafeInteger(limits.perPriority)||limits.perProject<1||limits.perPriority<limits.perProject||limits.perPriority>100000)throw Error('INVALID_INTAKE_LIMITS');
  const reserve=limits.criticalReserve??0;
  if(!Number.isSafeInteger(reserve)||reserve<0||reserve>=limits.perProject)throw Error('INVALID_INTAKE_LIMITS');
  const projectLimit=j.priority==='critical'?limits.perProject:limits.perProject-reserve;
  assertRef(j);
  if(!/^[a-f0-9]{64}$/.test(j.payloadHash)||!/^v1\.[A-Za-z0-9_-]{1,32}\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/.test(j.sealedPayload)||
    j.sealedPayload.length>90000||!Number.isSafeInteger(j.createdAt)||!Number.isSafeInteger(j.expiresAt)||
    j.createdAt>now+60000||j.expiresAt<=now||j.expiresAt<=j.createdAt||j.expiresAt-j.createdAt>86400000)throw Error('INVALID_JOB');
  const row=await db.prepare(`INSERT INTO notify_async_jobs
    (project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms)
    SELECT ?1,?2,?3,?4,?5,?6,'pending',?7,?8,?9,?9,?9
    WHERE (SELECT count(*) FROM notify_async_jobs WHERE project=?1 AND state IN ('pending','sending'))<?10
      AND (SELECT count(*) FROM notify_async_jobs WHERE priority=?4 AND state IN ('pending','sending'))<?11
    ON CONFLICT(project,channel,event_id) DO NOTHING RETURNING state`)
    .bind(j.project,j.channel,j.eventId,j.priority,j.payloadHash,j.sealedPayload,j.createdAt,j.expiresAt,now,projectLimit,limits.perPriority).first<{state:AsyncState}>();
  if(row)return {created:true,state:row.state};
  const saved=await db.prepare(`SELECT state,payload_hash,priority,expires_at_ms FROM notify_async_jobs
    WHERE project=?1 AND channel=?2 AND event_id=?3`).bind(j.project,j.channel,j.eventId)
    .first<{state:AsyncState;payload_hash:string;priority:AsyncPriority;expires_at_ms:number}>();
  const known=saved??await archivedJob(db,j.project,j.channel,j.eventId);
  if(!known)throw Error('ASYNC_CAPACITY_EXCEEDED');
  if(known.payload_hash!==j.payloadHash||known.priority!==j.priority||known.expires_at_ms!==j.expiresAt)throw Error('EVENT_ID_REUSED');
  return {created:false,state:known.state};
}
type PublishedRow={project:string;channel:AsyncChannel;event_id:string;priority:AsyncPriority};
function ref(row:PublishedRow):JobRef{return {project:row.project,channel:row.channel,eventId:row.event_id,priority:row.priority};}
/** Publish bounded batches of references only. Failed or interrupted publications become due again.
 * A successful enqueue followed by a crash may enqueue twice; the delivery claim is authoritative. */
export async function publishDue(db:NotifyDatabase,priority:AsyncPriority,queue:QueueProducer,now=Date.now(),limit=25){
  if(!priorities.has(priority)||!Number.isInteger(limit)||limit<1||limit>100)throw Error('INVALID_PUBLISH_LIMIT');
  // Keep the explicit active-state predicate in the pressure subquery: it
  // lets SQLite use the existing partial project/lane index (see hosted evidence).
  let published=0,failed=0;
  for(let i=0;i<limit;i++){
    const token=crypto.randomUUID();
    const row=await db.prepare(`UPDATE notify_async_jobs SET publish_token=?3,publish_after_ms=?4,updated_at_ms=?2
      WHERE rowid=(SELECT candidate.rowid FROM notify_async_jobs AS candidate WHERE candidate.priority=?1 AND candidate.state='pending'
        AND candidate.due_at_ms<=?2 AND candidate.publish_after_ms<=?2 AND candidate.expires_at_ms>?2
        ORDER BY (SELECT count(*) FROM notify_async_jobs AS active
          WHERE active.project=candidate.project AND active.priority=candidate.priority
          AND active.state IN ('pending','sending')
          AND (active.state='sending' OR (active.state='pending' AND active.due_at_ms<=?2
            AND active.expires_at_ms>?2 AND active.publish_after_ms>?2))),
          candidate.due_at_ms,candidate.created_at_ms,candidate.rowid LIMIT 1)
      RETURNING project,channel,event_id,priority`).bind(priority,now,token,now+PUBLISH_LEASE).first<PublishedRow>();
    if(!row)break;
    let delay=REPUBLISH_DELAY;
    try{await queue.send(ref(row));published++;}catch{failed++;delay=PUBLISH_LEASE;}
    await db.prepare(`UPDATE notify_async_jobs SET publish_token=NULL,publish_after_ms=?5
      WHERE project=?1 AND channel=?2 AND event_id=?3 AND state='pending' AND publish_token=?4`)
      .bind(row.project,row.channel,row.event_id,token,now+delay).run();
  }
  return {published,failed};
}
/** Pending -> sending is a single conditional write; stale sending is never auto-reclaimed. */
export async function claimDelivery(db:NotifyDatabase,r:JobRef,now=Date.now()):Promise<DeliveryClaim|null>{
  assertRef(r);const token=crypto.randomUUID();
  const row=await db.prepare(`UPDATE notify_async_jobs SET state='sending',delivery_token=?5,
    delivery_deadline_ms=?7,attempts=attempts+1,updated_at_ms=?6,publish_token=NULL
    WHERE project=?1 AND channel=?2 AND event_id=?3 AND priority=?4 AND state='pending'
      AND due_at_ms<=?6 AND expires_at_ms>?6 AND attempts<5
      AND (SELECT count(*) FROM notify_async_jobs AS active WHERE active.project=?1 AND active.priority=?4 AND active.state='sending')<1
      AND (SELECT count(*) FROM notify_async_jobs AS active WHERE active.priority=?4 AND active.state='sending')<CASE WHEN ?4='bulk' THEN 1 ELSE 2 END
    RETURNING sealed_payload,attempts,expires_at_ms`)
    .bind(r.project,r.channel,r.eventId,r.priority,token,now,now+DELIVERY_LEASE)
    .first<{sealed_payload:string;attempts:number;expires_at_ms:number}>();
  return row?{...r,token,sealedPayload:row.sealed_payload,attempts:row.attempts,expiresAt:row.expires_at_ms}:null;
}
/** A due but contended job must not silently wait for the five-minute republish
 * lease. Shorten only an unleased pending row; the conditional UPDATE fences
 * concurrent claims and never increments provider attempts. */
export async function rearmContendedReference(db:NotifyDatabase,r:JobRef,now=Date.now()):Promise<boolean>{
  assertRef(r);
  const row=await db.prepare(`UPDATE notify_async_jobs SET publish_after_ms=min(publish_after_ms,?6)
    WHERE project=?1 AND channel=?2 AND event_id=?3 AND priority=?4 AND state='pending'
      AND due_at_ms<=?5 AND expires_at_ms>?5 AND attempts<5 AND publish_token IS NULL
    RETURNING state`).bind(r.project,r.channel,r.eventId,r.priority,now,now+5000).first<{state:AsyncState}>();
  return row?.state==='pending';
}
export type DeliveryOutcome={kind:'accepted'|'uncertain'|'dead'}|{kind:'retry';delayMs:number}|{kind:'defer';delayMs:number};
/** Retry only after a provider adapter proves the previous attempt was not accepted.
 * Unknown network outcomes and stale leases become terminal uncertain, never automatic resend. */
export async function finishDelivery(db:NotifyDatabase,claim:DeliveryClaim,outcome:DeliveryOutcome,now=Date.now()){
  let state:AsyncState=outcome.kind==='retry'||outcome.kind==='defer'?'pending':outcome.kind;
  let due=now;
  if(outcome.kind==='retry'||outcome.kind==='defer'){
    if(!Number.isSafeInteger(outcome.delayMs)||outcome.delayMs<1000||outcome.delayMs>86400000)throw Error('INVALID_RETRY_DELAY');
    due=now+outcome.delayMs;
    if(due>=claim.expiresAt)state='expired';
    else if(outcome.kind==='retry'&&claim.attempts>=MAX_ATTEMPTS)state='dead';
  }
  const row=await db.prepare(`UPDATE notify_async_jobs SET state=?6,due_at_ms=?7,publish_after_ms=?7,
    sealed_payload=CASE WHEN ?6='pending' THEN sealed_payload ELSE NULL END,
    delivery_token=NULL,delivery_deadline_ms=NULL,updated_at_ms=?8,
    attempts=CASE WHEN ?9=1 THEN attempts-1 ELSE attempts END
    WHERE project=?1 AND channel=?2 AND event_id=?3 AND priority=?4 AND state='sending' AND delivery_token=?5
    RETURNING state`).bind(claim.project,claim.channel,claim.eventId,claim.priority,claim.token,state,due,now,outcome.kind==='defer'?1:0)
    .first<{state:AsyncState}>();
  return row?.state??null;
}
/** Bounded reconciliation; terminal rows are retained as idempotency tombstones.
 * Purge policy is a separate rollout gate, not an implicit deletion here. */
/** The same conservative transition is available to the consumer when a
 * pending reference is blocked. Only expired claims are fenced; never
 * reset attempts, retry an ambiguous delivery or disturb another lane. */
export async function reconcileStaleClaims(db:NotifyDatabase,now=Date.now(),priority?:AsyncPriority){
  if(priority!==undefined&&!priorities.has(priority))throw Error('INVALID_PRIORITY');
  const statement=db.prepare(`UPDATE notify_async_jobs SET state='uncertain',sealed_payload=NULL,delivery_token=NULL,
    delivery_deadline_ms=NULL,updated_at_ms=?1 WHERE rowid IN (SELECT rowid FROM notify_async_jobs
    WHERE state='sending' AND delivery_deadline_ms<=?1 ${priority===undefined?'LIMIT 100':'AND priority=?2 ORDER BY delivery_deadline_ms LIMIT 2'}) RETURNING event_id`);
  const result=await (priority===undefined?statement.bind(now):statement.bind(now,priority)).all<{event_id:string}>();
  return result.results.length;
}
export async function reconcileJobs(db:NotifyDatabase,now=Date.now()){
  const expired=await db.prepare(`UPDATE notify_async_jobs SET state='expired',sealed_payload=NULL,publish_token=NULL,updated_at_ms=?1
    WHERE rowid IN (SELECT rowid FROM notify_async_jobs WHERE state='pending' AND expires_at_ms<=?1 LIMIT 100)
    RETURNING event_id`).bind(now).all<{event_id:string}>();
  const uncertain=await reconcileStaleClaims(db,now);
  return {expired:expired.results.length,uncertain};
}
