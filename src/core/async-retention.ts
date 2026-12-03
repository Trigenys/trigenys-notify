import type {NotifyDatabase} from './group-routing.js';
export const RETENTION_DAY_MS=86400000;
export const PROPOSED_RETENTION={terminalDays:30,auditDays:90} as const;
export interface RetentionPolicy {terminalDays:number;auditDays:number;}
/** One cutoff calculation for preview and bounded compaction. A longer
 * approved retention horizon must not be shortened by a fixed default. */
export function retentionCutoffs(now:number,policy:RetentionPolicy=PROPOSED_RETENTION){
  if(!policy||!Number.isSafeInteger(now)||!Number.isInteger(policy.terminalDays)||!Number.isInteger(policy.auditDays)||
    policy.terminalDays<30||policy.auditDays<90||policy.auditDays<policy.terminalDays||
    policy.auditDays>3650||now<policy.auditDays*RETENTION_DAY_MS)throw Error('INVALID_RETENTION_POLICY');
  return {terminalBefore:now-policy.terminalDays*RETENTION_DAY_MS,auditBefore:now-policy.auditDays*RETENTION_DAY_MS};
}
/** Read-only capacity and lifecycle assessment. No deletion or scheduled side
 * effects. Minimum windows are preliminary; producer idempotency contracts
 * must be ratified before an actual purge can be enabled. */
export async function previewAsyncRetention(db:NotifyDatabase,now=Date.now(),policy:RetentionPolicy=PROPOSED_RETENTION){
  const {terminalBefore,auditBefore}=retentionCutoffs(now,policy);
  const jobs=await db.prepare(`SELECT
    count(*) AS total,
    coalesce(sum(CASE WHEN j.state IN ('pending','sending') THEN 1 ELSE 0 END),0) AS active,
    coalesce(sum(CASE WHEN j.state IN ('accepted','uncertain','dead','expired') AND j.sealed_payload IS NOT NULL THEN 1 ELSE 0 END),0) AS invariantViolations,
    coalesce(sum(CASE WHEN j.state IN ('accepted','dead','expired') AND j.sealed_payload IS NULL
      AND j.updated_at_ms<=?1 AND j.expires_at_ms<=?1
      AND NOT EXISTS(SELECT 1 FROM notify_async_replay_audit a WHERE a.project=j.project AND a.channel=j.channel AND a.event_id=j.event_id)
      THEN 1 ELSE 0 END),0) AS terminalCandidates,
    coalesce(sum(CASE WHEN j.state='uncertain' THEN 1 ELSE 0 END),0) AS uncertainProtected,
    coalesce(sum(CASE WHEN j.state IN ('accepted','dead','expired') AND j.updated_at_ms<=?1 AND j.expires_at_ms<=?1
      AND EXISTS(SELECT 1 FROM notify_async_replay_audit a WHERE a.project=j.project AND a.channel=j.channel AND a.event_id=j.event_id)
      THEN 1 ELSE 0 END),0) AS auditLinkedProtected
    FROM notify_async_jobs j`).bind(terminalBefore).first<{total:number;active:number;invariantViolations:number;terminalCandidates:number;uncertainProtected:number;auditLinkedProtected:number}>();
  const audit=await db.prepare(`SELECT count(*) AS total,coalesce(sum(CASE WHEN a.state='scheduled' AND a.requested_at_ms<=?1
    AND EXISTS(SELECT 1 FROM notify_async_jobs j WHERE j.project=a.project AND j.channel=a.channel AND j.event_id=a.event_id
      AND j.state IN ('accepted','dead','expired') AND j.sealed_payload IS NULL AND j.updated_at_ms<=?2 AND j.expires_at_ms<=?2)
    THEN 1 ELSE 0 END),0) AS candidates FROM notify_async_replay_audit a`)
    .bind(auditBefore,terminalBefore).first<{total:number;candidates:number}>();
  if(!jobs||!audit)throw Error('RETENTION_PREVIEW_UNAVAILABLE');
  return {mode:'preview' as const,observedAt:now,policy:{...policy},terminalBefore,auditBefore,jobs,audit};
}
