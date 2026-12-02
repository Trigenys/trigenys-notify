import type {NotifyDatabase} from './group-routing.js';
import {parseQueueRef,ASYNC_QUEUE_NAMES} from './async-queue-transport.js';
import type {JobRef,AsyncState} from './async-outbox.js';

type ReplayReason='BROKER_RECOVERED'|'OPERATOR_VERIFIED';
export interface ReplayRequest {
  requestId:string;
  sourceQueue:string;
  sourceMessageId:string;
  body:unknown;
  reason:ReplayReason;
}
/** The caller must authenticate the operator AND verify the broker record
 * against its actual DLQ, then authorize project/channel scope. No HTTP route
 * or user-supplied actor identity is trusted here. */
export type ReplayAuthorizer=(ref:JobRef,sourceQueue:string,sourceMessageId:string)=>Promise<string|null>;
type Metadata={state:AsyncState;attempts:number;priority:JobRef['priority'];expires_at_ms:number;due_at_ms:number;publish_token:string|null;has_payload:number};
type Audit={request_id:string;source_queue:string;source_message_id:string;project:string;channel:string;event_id:string;priority:string;actor_id:string;reason:string;state:string};
function validate(input:ReplayRequest){
  const ref=parseQueueRef(input.body);
  if(!ref||input.sourceQueue!==ASYNC_QUEUE_NAMES[ref.priority]+'-dlq'||
    !/^[a-f0-9]{32}$/.test(input.sourceMessageId)||!/^[a-f0-9]{32}$/.test(input.requestId)||
    !['BROKER_RECOVERED','OPERATOR_VERIFIED'].includes(input.reason))throw Error('REPLAY_INVALID_REFERENCE');
  return ref;
}
function validActor(actor:string|null):actor is string{return typeof actor==='string'&&/^[A-Za-z0-9:_-]{1,128}$/.test(actor);}
export async function inspectReplay(db:NotifyDatabase,input:ReplayRequest,authorize:ReplayAuthorizer,now=Date.now()){
  const ref=validate(input);
  if(!validActor(await authorize(ref,input.sourceQueue,input.sourceMessageId)))throw Error('REPLAY_FORBIDDEN');
  if(!Number.isSafeInteger(now)||now<0)throw Error('REPLAY_INVALID_TIME');
  const row=await db.prepare(`SELECT state,attempts,priority,expires_at_ms,due_at_ms,publish_token,sealed_payload IS NOT NULL AS has_payload
    FROM notify_async_jobs WHERE project=?1 AND channel=?2 AND event_id=?3`)
    .bind(ref.project,ref.channel,ref.eventId).first<Metadata>();
  if(!row)return {eligible:false,reason:'JOB_NOT_FOUND'} as const;
  if(row.priority!==ref.priority||row.state!=='pending'||row.attempts>=5||row.expires_at_ms<=now||
     row.due_at_ms>now||row.publish_token!==null||row.has_payload!==1)return {eligible:false,reason:'JOB_NOT_ELIGIBLE',state:row.state} as const;
  return {eligible:true,state:row.state,attempts:row.attempts} as const;
}
/** Re-arm only existing due pending work. Audit and re-arm share a D1 batch
 * transaction. No direct enqueue, new job, attempt reset, terminal resurrection,
 * provider call or DLQ acknowledgement. The normal publisher retains authority.
 * A verified request ID is idempotent, and one broker record can be scheduled once. */
export async function scheduleReplay(db:NotifyDatabase,input:ReplayRequest,authorize:ReplayAuthorizer,now=Date.now()){
  const ref=validate(input);
  const actor=await authorize(ref,input.sourceQueue,input.sourceMessageId);
  if(!validActor(actor))throw Error('REPLAY_FORBIDDEN');
  if(!Number.isSafeInteger(now)||now<0)throw Error('REPLAY_INVALID_TIME');
  const args=[input.requestId,input.sourceQueue,input.sourceMessageId,ref.project,ref.channel,ref.eventId,ref.priority,actor,input.reason,now] as const;
  await db.batch([
    db.prepare(`INSERT INTO notify_async_replay_audit(request_id,source_queue,source_message_id,project,channel,event_id,priority,actor_id,reason,requested_at_ms,state)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'requested'
      WHERE EXISTS(SELECT 1 FROM notify_async_jobs WHERE project=?4 AND channel=?5 AND event_id=?6 AND priority=?7
        AND state='pending' AND expires_at_ms>?10 AND due_at_ms<=?10 AND attempts<5 AND publish_token IS NULL AND sealed_payload IS NOT NULL)
      ON CONFLICT DO NOTHING`).bind(...args),
    db.prepare(`UPDATE notify_async_jobs SET publish_after_ms=min(publish_after_ms,?10)
      WHERE project=?4 AND channel=?5 AND event_id=?6 AND priority=?7 AND state='pending'
        AND EXISTS(SELECT 1 FROM notify_async_replay_audit WHERE request_id=?1 AND source_queue=?2 AND source_message_id=?3
          AND project=?4 AND channel=?5 AND event_id=?6 AND priority=?7 AND actor_id=?8 AND reason=?9 AND requested_at_ms=?10 AND state='requested')`).bind(...args),
    db.prepare(`UPDATE notify_async_replay_audit SET state='scheduled' WHERE request_id=?1 AND source_queue=?2 AND source_message_id=?3
      AND project=?4 AND channel=?5 AND event_id=?6 AND priority=?7 AND actor_id=?8 AND reason=?9 AND requested_at_ms=?10 AND state='requested'`).bind(...args)
  ]);
  const audit=await db.prepare(`SELECT request_id,source_queue,source_message_id,project,channel,event_id,priority,actor_id,reason,state
    FROM notify_async_replay_audit WHERE request_id=?1 OR (source_queue=?2 AND source_message_id=?3)`)
    .bind(input.requestId,input.sourceQueue,input.sourceMessageId).all<Audit>();
  const saved=audit.results[0];
  if(!saved)throw Error('REPLAY_NOT_ELIGIBLE');
  if(audit.results.length!==1||saved.request_id!==input.requestId||saved.source_queue!==input.sourceQueue||
     saved.source_message_id!==input.sourceMessageId||saved.project!==ref.project||saved.channel!==ref.channel||
     saved.event_id!==ref.eventId||saved.priority!==ref.priority||saved.actor_id!==actor||saved.reason!==input.reason||saved.state!=='scheduled')
    throw Error('REPLAY_REQUEST_CONFLICT');
  return {scheduled:true,requestId:input.requestId} as const;
}
