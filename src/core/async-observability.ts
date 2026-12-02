import type {NotifyDatabase} from './group-routing.js';
import {DEFAULT_INTAKE_LIMITS,type AsyncPriority} from './async-outbox.js';
import {ASYNC_PRIORITIES} from './async-queue-transport.js';

export const HEALTH_THRESHOLDS_MS:Readonly<Record<AsyncPriority,number>>={critical:30_000,transactional:120_000,bulk:600_000};
export const HEALTH_WINDOW_MS=300_000;
export interface LaneHealth {
  priority:AsyncPriority;pending:number;sending:number;due:number;expiredPending:number;staleClaims:number;
  oldestDueAgeMs:number;accepted:number;uncertain:number;dead:number;expired:number;
  meanAcceptanceAgeMs:number|null;
}
type Row={priority:AsyncPriority;pending:number;sending:number;due:number;expiredPending:number;staleClaims:number;
  oldestDue:number|null;accepted:number;uncertain:number;dead:number;expired:number;meanAcceptanceAgeMs:number|null};
export interface HealthSignal {code:'BACKLOG_AGE'|'CAPACITY_PRESSURE'|'EXPIRED_PENDING'|'STALE_CLAIM'|'UNCERTAIN_OUTCOME'|'TERMINAL_FAILURE';priority:AsyncPriority;value:number;}
/** D1 job health, not broker queue depth or end-user delivery. No IDs, bodies,
 * credentials or project labels. Active jobs plus bounded recent terminal window. */
export async function readAsyncHealth(db:NotifyDatabase,now=Date.now()){
  if(!Number.isSafeInteger(now)||now<HEALTH_WINDOW_MS)throw Error('INVALID_HEALTH_TIME');
  const result=await db.prepare(`SELECT priority,
    sum(CASE WHEN state='pending' THEN 1 ELSE 0 END) AS pending,
    sum(CASE WHEN state='sending' THEN 1 ELSE 0 END) AS sending,
    sum(CASE WHEN state='pending' AND due_at_ms<=?1 AND expires_at_ms>?1 THEN 1 ELSE 0 END) AS due,
    sum(CASE WHEN state='pending' AND expires_at_ms<=?1 THEN 1 ELSE 0 END) AS expiredPending,
    sum(CASE WHEN state='sending' AND delivery_deadline_ms<=?1 THEN 1 ELSE 0 END) AS staleClaims,
    min(CASE WHEN state='pending' AND due_at_ms<=?1 AND expires_at_ms>?1 THEN due_at_ms END) AS oldestDue,
    sum(CASE WHEN state='accepted' THEN 1 ELSE 0 END) AS accepted,
    sum(CASE WHEN state='uncertain' THEN 1 ELSE 0 END) AS uncertain,
    sum(CASE WHEN state='dead' THEN 1 ELSE 0 END) AS dead,
    sum(CASE WHEN state='expired' THEN 1 ELSE 0 END) AS expired,
    avg(CASE WHEN state='accepted' THEN max(0,updated_at_ms-created_at_ms) END) AS meanAcceptanceAgeMs
    FROM notify_async_jobs WHERE state IN ('pending','sending')
      OR (state IN ('accepted','uncertain','dead','expired') AND updated_at_ms>?2 AND updated_at_ms<=?1)
    GROUP BY priority`).bind(now,now-HEALTH_WINDOW_MS).all<Row>();
  const lanes:LaneHealth[]=ASYNC_PRIORITIES.map(priority=>{
    const r=result.results.find(x=>x.priority===priority);
    return {priority,pending:r?.pending??0,sending:r?.sending??0,due:r?.due??0,
      expiredPending:r?.expiredPending??0,staleClaims:r?.staleClaims??0,
      oldestDueAgeMs:r?.oldestDue==null?0:Math.max(0,now-r.oldestDue),
      accepted:r?.accepted??0,uncertain:r?.uncertain??0,dead:r?.dead??0,expired:r?.expired??0,
      meanAcceptanceAgeMs:r?.meanAcceptanceAgeMs==null?null:Math.round(r.meanAcceptanceAgeMs)};
  });
  const signals:HealthSignal[]=[];
  for(const lane of lanes){
    const add=(code:HealthSignal['code'],value:number)=>signals.push({code,priority:lane.priority,value});
    if(lane.oldestDueAgeMs>=HEALTH_THRESHOLDS_MS[lane.priority])add('BACKLOG_AGE',lane.oldestDueAgeMs);
    if(lane.pending+lane.sending>=DEFAULT_INTAKE_LIMITS.perPriority*.8)add('CAPACITY_PRESSURE',lane.pending+lane.sending);
    if(lane.expiredPending)add('EXPIRED_PENDING',lane.expiredPending);
    if(lane.staleClaims)add('STALE_CLAIM',lane.staleClaims);
    if(lane.uncertain)add('UNCERTAIN_OUTCOME',lane.uncertain);
    if(lane.dead+lane.expired)add('TERMINAL_FAILURE',lane.dead+lane.expired);
  }
  return {observedAt:now,windowMs:HEALTH_WINDOW_MS,lanes,signals};
}
/** Structured native Workers logs; observability failures never block dispatch.
 * Do not log raw exceptions or use Notify itself as an alert transport. */
export async function logAsyncHealth(db:NotifyDatabase,now=Date.now(),logger:Pick<Console,'info'|'warn'>=console){
  try{
    const health=await readAsyncHealth(db,now);
    logger.info('notify.async_health',health);
    if(health.signals.length)logger.warn('notify.async_health_signal',{observedAt:now,signals:health.signals});
    return health;
  }catch{
    logger.warn('notify.async_health_unavailable',{observedAt:now});
    return null;
  }
}
