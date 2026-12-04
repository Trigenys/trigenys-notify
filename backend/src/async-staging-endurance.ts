import {persistJob,type JobRef} from '../../src/core/async-outbox.js';
import type {NotifyDatabase} from '../../src/core/group-routing.js';
import type {QueueBindings} from '../../src/core/async-queue-transport.js';

const MINUTE=60000,PROFILE_MINUTES=27,MAX_LATENESS=15000;
export interface EnduranceWindow {runId:string;start:number;stop:number;}
export function parseEnduranceWindow(value:string|undefined,now=Date.now()):EnduranceWindow|null{
 const match=/^endurance:([a-f0-9]{32}):([0-9]{13}):([0-9]{13})$/.exec(value??'');
 if(!match)return null;
 const start=Number(match[2]),stop=Number(match[3]);
 return Number.isSafeInteger(now)&&start%MINUTE===0&&stop===start+PROFILE_MINUTES*MINUTE&&
  now>=start-3*MINUTE&&now<stop?{runId:match[1],start,stop}:null;
}
async function digest(value:string){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(b=>b.toString(16).padStart(2,'0')).join('');}
export async function scheduledEnduranceRefs(runId:string,slot:number):Promise<JobRef[]>{
 if(!/^[a-f0-9]{32}$/.test(runId)||!Number.isInteger(slot)||slot< -1||slot>23)throw Error('INVALID_NATIVE_SLOT');
 if(slot===-1)return Promise.all((['critical','transactional','bulk'] as const).map(async priority=>({project:'fixture',channel:'telegram',priority,eventId:await digest(runId+':0:'+priority+':0')})));
 const projects=['fixture-noisy','fixture-noisy','fixture-noisy',slot%2?'fixture-quiet-b':'fixture-quiet-a'];
 const refs:JobRef[]=await Promise.all(projects.map(async(project,i)=>({project,channel:'telegram',priority:'bulk',eventId:await digest(runId+':'+slot+':'+project+':'+i)})));
 if(slot%6===0)for(const priority of ['critical','transactional'] as const)refs.push({project:'fixture',channel:'telegram',priority,eventId:await digest(runId+':witness:'+slot+':'+priority)});
 return refs;
}
type Prefix={global_active:number;owned_active:number;previous_count:number;current_count:number;warmup_accepted:number};
export interface NativeSlotResult {runId:string;slot:number|null;nominalMinute:number;scheduledAt:number;startedAt:number;status:'waiting'|'warmup'|'admitted'|'duplicate'|'complete'|'aborted';created:number;existing:number;jobs:number;canPump:boolean;reason?:string;}
/** Finite staging-only producer. No network, credentials, recipients or schema.
 * Scheduled arrivals no longer depend on a ChatGPT/MCP request completing. */
export async function admitScheduledEndurance(db:NotifyDatabase,window:EnduranceWindow,scheduledAt:number,now=Date.now()):Promise<NativeSlotResult>{
 // Native scheduledTime is authoritative and may have a seconds offset.
 // Bucket the slot, retain the raw timestamp, and measure lateness from it.
 const raw=Math.floor((scheduledAt-window.start)/MINUTE);
 const result:NativeSlotResult={runId:window.runId,slot:Number.isInteger(raw)?raw:null,nominalMinute:window.start+raw*MINUTE,scheduledAt,startedAt:now,status:'waiting',created:0,existing:0,jobs:0,canPump:false};
 if(!Number.isSafeInteger(scheduledAt)||!Number.isSafeInteger(now)||now<scheduledAt||now>=window.stop)return {...result,status:'aborted',reason:'INVALID_NATIVE_TICK'};
 if(raw< -1)return result;
 const warmup=await scheduledEnduranceRefs(window.runId,-1),previous=[...warmup];
 if(raw===-1)previous.length=0;
 else for(let i=0;i<Math.min(raw,24);i++)previous.push(...await scheduledEnduranceRefs(window.runId,i));
 const current=raw<=23?await scheduledEnduranceRefs(window.runId,raw):[];
 const owned=[...previous,...current],keys=(refs:JobRef[])=>JSON.stringify(refs.map(r=>r.project+':'+r.eventId));
 // One SQL snapshot: a consumer finishing between separate reads must not be
 // misclassified as foreign work. Current-slot ownership covers duplicate ticks.
 const prefix=await db.prepare(`SELECT
  (SELECT count(*) FROM notify_async_jobs WHERE state IN ('pending','sending')) AS global_active,
  (SELECT count(*) FROM notify_async_jobs WHERE state IN ('pending','sending') AND channel='telegram' AND (project||':'||event_id) IN (SELECT value FROM json_each(?1))) AS owned_active,
  (SELECT count(*) FROM notify_async_jobs WHERE channel='telegram' AND (project||':'||event_id) IN (SELECT value FROM json_each(?2))) AS previous_count,
  (SELECT count(*) FROM notify_async_jobs WHERE channel='telegram' AND (project||':'||event_id) IN (SELECT value FROM json_each(?3))) AS current_count,
  (SELECT count(*) FROM notify_async_jobs WHERE channel='telegram' AND (project||':'||event_id) IN (SELECT value FROM json_each(?4)) AND state='accepted' AND attempts=1 AND sealed_payload IS NULL AND delivery_token IS NULL AND delivery_deadline_ms IS NULL) AS warmup_accepted`)
  .bind(keys(owned),keys(previous),keys(current),keys(warmup)).first<Prefix>();
 if(!prefix||!Object.values(prefix).every(n=>Number.isSafeInteger(n)&&n>=0))throw Error('NATIVE_PREFIX_UNKNOWN');
 const abortId=await digest(window.runId+':native-abort');
 const stopped=await db.prepare("SELECT state FROM notify_async_jobs WHERE project='fixture' AND channel='telegram' AND event_id=?1").bind(abortId).first();
 const canPump=prefix.global_active===prefix.owned_active;
 if(stopped)return {...result,status:'aborted',canPump,reason:'DURABLE_ABORT'};
 async function abort(reason:string):Promise<NativeSlotResult>{
  await db.prepare(`INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,attempts,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms)
   VALUES('fixture','telegram',?1,'critical',?1,NULL,'dead',0,?2,?3,?2,?3,?2) ON CONFLICT(project,channel,event_id) DO NOTHING`).bind(abortId,now,window.stop).run();
  return {...result,status:'aborted',reason,canPump};
 }
 if(!canPump)return abort('FOREIGN_ACTIVE_WORK');
 if(prefix.previous_count!==previous.length)return abort('MISSING_PREVIOUS_SLOT');
 if(raw>=0&&prefix.warmup_accepted!==3)return abort('WARMUP_NOT_VERIFIED');
 if(raw>=24)return {...result,status:'complete',canPump:true};
 result.slot=raw;result.jobs=current.length;
 if(prefix.current_count===current.length)return {...result,status:'duplicate',existing:current.length,canPump:true};
 if(now-scheduledAt>MAX_LATENESS)return abort('NATIVE_ARRIVAL_MISSED');
 try{
  for(const r of current){const saved=await persistJob(db,{...r,payloadHash:r.eventId,sealedPayload:'v1.test.AAAA.AAAA',createdAt:now,expiresAt:window.stop},now);if(saved.created)result.created++;else result.existing++;}
 }catch{return abort('NATIVE_ADMISSION_FAILED');}
 return {...result,status:raw===-1?'warmup':'admitted',canPump:true};
}
/** Exercise duplicate references through the unchanged domain publisher and
 * consumer. A partial enqueue remains an ambiguous publication, never a send retry. */
export function duplicateEnduranceBindings(queues:QueueBindings):QueueBindings{
 return Object.fromEntries((['critical','transactional','bulk'] as const).map(p=>[p,{async send(ref:JobRef){await queues[p].send(ref);await queues[p].send(ref);},...(queues[p].metrics?{metrics:()=>queues[p].metrics!()}: {})}])) as QueueBindings;
}
