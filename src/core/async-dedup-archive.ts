import type {NotifyDatabase} from './group-routing.js';
import type {AsyncChannel,AsyncPriority,AsyncState} from './async-outbox.js';
import {retentionCutoffs,RETENTION_DAY_MS,PROPOSED_RETENTION,type RetentionPolicy} from './async-retention.js';
export interface ArchivedJob {
  state:AsyncState;payload_hash:string;priority:AsyncPriority;expires_at_ms:number;updated_at_ms:number;
}
async function archiveAvailable(db:NotifyDatabase){
  return !!await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='notify_async_dedup_archive'").bind().first();
}
/** Migration-compatible lookup; the trigger, not a preflight read, fences intake. */
export async function archivedJob(db:NotifyDatabase,project:string,channel:AsyncChannel,eventId:string):Promise<ArchivedJob|null>{
  if(!await archiveAvailable(db))return null;
  return db.prepare(`SELECT state,payload_hash,priority,expires_at_ms,updated_at_ms FROM notify_async_dedup_archive
    WHERE project=?1 AND channel=?2 AND event_id=?3`).bind(project,channel,eventId).first<ArchivedJob>();
}
/** Legacy v1 must not claim an old event once the v2 dedup fence exists.
 * Only after migration 0016; do not alter existing live traffic before rollout. */
export async function hasResolvedAsyncFence(db:NotifyDatabase,project:string,channel:AsyncChannel,eventId:string){
  if(!await archiveAvailable(db))return false;
  return !!await db.prepare(`SELECT event_id FROM notify_async_dedup_archive WHERE project=?1 AND channel=?2 AND event_id=?3
    UNION ALL SELECT event_id FROM notify_async_jobs WHERE project=?1 AND channel=?2 AND event_id=?3
    AND state IN ('accepted','uncertain','dead','expired') LIMIT 1`).bind(project,channel,eventId).first();
}
export const ARCHIVE_MIN_AGE_MS=PROPOSED_RETENTION.terminalDays*RETENTION_DAY_MS;
/** Internal bounded compaction only, no cron or public endpoint. The SQL trigger
 * atomically retains the dedup fence and rejects deletion of protected rows.
 * Caller must authorize the operation and use the approved policy; audit and
 * uncertain rows are deliberately excluded. No automatic deletion of fences. */
export async function compactResolvedJobs(db:NotifyDatabase,now=Date.now(),limit=50,policy:RetentionPolicy=PROPOSED_RETENTION){
  if(!Number.isSafeInteger(now)||now<ARCHIVE_MIN_AGE_MS||!Number.isInteger(limit)||limit<1||limit>100)throw Error('INVALID_COMPACTION');
  const {terminalBefore:cutoff}=retentionCutoffs(now,policy);
  if(!await archiveAvailable(db))throw Error('ARCHIVE_MIGRATION_REQUIRED');
  const r=await db.prepare(`DELETE FROM notify_async_jobs WHERE rowid IN (
    SELECT j.rowid FROM notify_async_jobs j WHERE j.state IN ('accepted','dead','expired') AND j.sealed_payload IS NULL
      AND j.updated_at_ms<=?1 AND j.expires_at_ms<=?1
      AND NOT EXISTS(SELECT 1 FROM notify_async_replay_audit a WHERE a.project=j.project AND a.channel=j.channel AND a.event_id=j.event_id)
    ORDER BY j.updated_at_ms,j.rowid LIMIT ?2)
    RETURNING event_id`).bind(cutoff,limit).all<{event_id:string}>();
  return {compacted:r.results.length};
}
