import type {NotifyDatabase} from './group-routing.js';
import {claimDelivery,finishDelivery,publishDue,reconcileJobs,rearmContendedReference,reconcileStaleClaims,
  type AsyncPriority,type AsyncChannel,type JobRef,type DeliveryClaim,type DeliveryOutcome,type QueueProducer} from './async-outbox.js';

export const ASYNC_PRIORITIES=['critical','transactional','bulk'] as const;
export const ASYNC_QUEUE_NAMES={
  critical:'notify-async-critical-staging',
  transactional:'notify-async-transactional-staging',
  bulk:'notify-async-bulk-staging'
} as const;
export const PRODUCTION_QUEUE_NAMES={critical:'notify-async-critical',transactional:'notify-async-transactional',bulk:'notify-async-bulk'} as const;
export type QueueTopology=Readonly<Record<AsyncPriority,string>>;
export type QueueBindings=Record<AsyncPriority,QueueProducer>;
/** Structural subset of Cloudflare Message/MessageBatch; testable without Workers globals. */
export interface QueueMessage {body:unknown;attempts?:number;ack():void;retry(options?:{delaySeconds?:number}):void;}
export interface QueueBatch {queue:string;messages:readonly QueueMessage[];}
/** The caller must supply a real, policy-aware adapter. No default/fake acceptance. */
export type DeliveryExecutor=(claim:DeliveryClaim)=>Promise<DeliveryOutcome>;
export type TimedPhase='claim'|'rearm'|'reconcile'|'execute'|'finish';
export interface PhaseTiming {calls:number;samples:number;invalidSamples:number;totalMs:number;maxMs:number;}
export interface BatchStats {
  acked:number;retried:number;claimed:number;uncertain:number;staleReconciled:number;contended:number;
  failures:Record<'claim'|'rearm'|'reconcile'|'finish'|'ack'|'retry',number>;
  phaseTiming?:Record<TimedPhase,PhaseTiming>;
}
const channels=new Set<string>(['email','telegram','whatsapp-direct','whatsapp']);
const priorities=new Set<string>(ASYNC_PRIORITIES);
export function parseQueueRef(body:unknown):JobRef|null{
  if(!body||typeof body!=='object'||Array.isArray(body))return null;
  const b=body as Record<string,unknown>;
  if(Object.keys(b).length!==4||typeof b.project!=='string'||!/^[a-z][a-z0-9-]{1,48}$/.test(b.project)||
    typeof b.channel!=='string'||!channels.has(b.channel)||typeof b.eventId!=='string'||!/^[a-f0-9]{64}$/.test(b.eventId)||
    typeof b.priority!=='string'||!priorities.has(b.priority))return null;
  return {project:b.project,channel:b.channel as AsyncChannel,eventId:b.eventId,priority:b.priority as AsyncPriority};
}
export function queuePriority(name:string,topology:QueueTopology=ASYNC_QUEUE_NAMES):AsyncPriority|null{
  return ASYNC_PRIORITIES.find(p=>topology[p]===name)??null;
}
/** Acknowledge each reference only after D1 has decided its fate. Invalid references go through
 * broker retries/DLQ; D1 remains authoritative for valid refs (including early or duplicate refs).
 * Exceptions from an actual provider boundary are ambiguous, never blind retries. */
export async function consumeAsyncBatch(db:NotifyDatabase,batch:QueueBatch,execute:DeliveryExecutor,clock:()=>number=Date.now,topology:QueueTopology=ASYNC_QUEUE_NAMES,timingClock?:()=>number):Promise<BatchStats>{
  const priority=queuePriority(batch.queue,topology);
  const stats={acked:0,retried:0,claimed:0,uncertain:0,staleReconciled:0,contended:0,
    failures:{claim:0,rearm:0,reconcile:0,finish:0,ack:0,retry:0}};
  // Optional staging diagnostics. Fixed phase names, no job identifiers,
  // raw errors or extra storage/network calls. A timing failure must never
  // change delivery, retry or acknowledgement decisions.
  const phases=['claim','rearm','reconcile','execute','finish'] as const;
  const timing=timingClock?Object.fromEntries(phases.map(p=>[p,{calls:0,samples:0,invalidSamples:0,totalMs:0,maxMs:0}])) as Record<TimedPhase,PhaseTiming>:undefined;
  const readTiming=():number=>{try{return timingClock?.()??NaN;}catch{return NaN;}};
  function measure<T>(phase:TimedPhase,work:()=>Promise<T>):Promise<T>{
    if(!timing)return work();
    const item=timing[phase];item.calls++;
    const started=readTiming();
    return (async()=>{
      try{return await work();}
      finally{
        const ended=readTiming(),ms=ended-started;
        if(!Number.isFinite(started)||!Number.isFinite(ended)||!Number.isFinite(ms)||ms<0||ms>900000)item.invalidSamples++;
        else{const rounded=Math.round(ms);item.samples++;item.totalMs+=rounded;item.maxMs=Math.max(item.maxMs,rounded);}
      }
    })();
  }
  for(const msg of batch.messages){
    const ref=parseQueueRef(msg.body);
    if(!priority||!ref||ref.priority!==priority){msg.retry({delaySeconds:60});stats.retried++;continue;}
    let phase:keyof typeof stats.failures='claim';
    try{
      let claim=await measure('claim',()=>claimDelivery(db,ref,clock()));
      if(!claim){
        phase='rearm';
        if(await measure('rearm',()=>rearmContendedReference(db,ref,clock()))){
          // A lost finish response can leave one sending row blocking this
          // lane. Recover expired claims without depending on a cron tick.
          phase='reconcile';
          const released=await measure('reconcile',()=>reconcileStaleClaims(db,clock(),priority));
          stats.staleReconciled+=released;
          if(released){phase='claim';claim=await measure('claim',()=>claimDelivery(db,ref,clock()));}
          if(!claim){
            stats.contended++;
            // Native max_retries=3: preserve the next attempt until the
            // current 60s claim lease can expire. Early attempts stay fast.
            const delay=Number.isSafeInteger(msg.attempts)&&msg.attempts!>=3?61:priority==='critical'?2:5;
            phase='retry';msg.retry({delaySeconds:delay});stats.retried++;continue;
          }
        }
      }
      if(claim){
        stats.claimed++;
        let outcome:DeliveryOutcome;
        // An expired job cannot start a provider call. finishDelivery will scrub its payload.
        if(clock()>=claim.expiresAt)outcome={kind:'retry',delayMs:1000};
        else{
          try{const current=claim;outcome=await measure('execute',()=>execute(current));}
          catch{outcome={kind:'uncertain'};}
        }
        phase='finish';const current=claim;const state=await measure('finish',()=>finishDelivery(db,current,outcome,clock()));
        if(state==='uncertain')stats.uncertain++;
      }
      // A null claim is not a failure: D1 retains pending work for reconciliation,
      // or another consumer owns it, or a terminal tombstone already exists.
      phase='ack';msg.ack();stats.acked++;
    }catch{
      stats.failures[phase]++;
      // Never call the provider again from this catch. An outstanding sending claim
      // is fenced and eventually reconciled as uncertain.
      msg.retry({delaySeconds:60});stats.retried++;
    }
  }
  return timing?{...stats,phaseTiming:timing}:stats;
}
/** Isolate priority publishers so a bulk queue outage cannot block critical publication.
 * Each lane has bounded work. Caller must provide a scheduler and bind all queues. */
export async function pumpAsyncOutbox(db:NotifyDatabase,queues:QueueBindings,now=Date.now(),limits:Record<AsyncPriority,number>={critical:25,transactional:25,bulk:10}){
  const reconciliation=await reconcileJobs(db,now);
  const lanes=await Promise.allSettled(ASYNC_PRIORITIES.map(p=>publishDue(db,p,queues[p],now,limits[p])));
  return {reconciliation,lanes:ASYNC_PRIORITIES.map((priority,i)=>{
    const lane=lanes[i];
    return lane.status==='fulfilled'?{priority,...lane.value}:{priority,error:'PUBLISH_UNAVAILABLE' as const};
  })};
}
