import type {NotifyDatabase} from './group-routing.js';
export interface TransportBudgetEnv {NOTIFY_TRANSPORT_BUDGET_ENABLED?:string;NOTIFY_TRANSPORT_BUDGET_JSON?:string;}
type Transport='smtp'|'waha';
type Limits={perMinute:number;perHour:number;maxInFlight:number};
export const TRANSPORT_LEASE_MS=120000;
/** One conservative budget per transport per D1, shared across project/route aliases.
 * Explicit opt-in only; existing legacy callers never need the new schema. */
function limitsFor(env:TransportBudgetEnv,transport:Transport):Limits|null{
  if(env.NOTIFY_TRANSPORT_BUDGET_ENABLED!=='true')return null;
  const raw=JSON.parse(env.NOTIFY_TRANSPORT_BUDGET_JSON||'{}') as Record<string,unknown>;
  const p=raw&&Object.hasOwn(raw,transport)?raw[transport] as Partial<Limits>:null;
  if(!p||!Number.isInteger(p.perMinute)||p.perMinute!<1||p.perMinute!>600||
    !Number.isInteger(p.perHour)||p.perHour!<p.perMinute!||p.perHour!>36000||
    !Number.isInteger(p.maxInFlight)||p.maxInFlight!<1||p.maxInFlight!>20)throw Error('TRANSPORT_BUDGET_INVALID');
  return p as Limits;
}
export type TransportReservation={allowed:true;id:string|null}|{allowed:false};
export async function reserveTransport(db:NotifyDatabase|undefined,env:TransportBudgetEnv,transport:Transport,project:string,now=Date.now()):Promise<TransportReservation>{
  const limits=limitsFor(env,transport);
  if(!limits)return {allowed:true,id:null};
  if(!db||!Number.isSafeInteger(now)||!['smtp','waha'].includes(transport)||!/^[a-z][a-z0-9-]{1,48}$/.test(project))
    throw Error('TRANSPORT_BUDGET_UNAVAILABLE');
  const id=crypto.randomUUID();
  const row=await db.prepare(`INSERT INTO notify_transport_attempts(reservation_id,transport,project,created_at_ms,lease_until_ms)
    SELECT ?1,?2,?3,?4,?5
    WHERE (SELECT count(*) FROM notify_transport_attempts WHERE transport=?2 AND created_at_ms>?6)<?7
      AND (SELECT count(*) FROM notify_transport_attempts WHERE transport=?2 AND created_at_ms>?8)<?9
      AND (SELECT count(*) FROM notify_transport_attempts WHERE transport=?2 AND lease_until_ms>?4)<?10
    RETURNING reservation_id`).bind(id,transport,project,now,now+TRANSPORT_LEASE_MS,
      now-60000,limits.perMinute,now-3600000,limits.perHour,limits.maxInFlight).first<{reservation_id:string}>();
  return row?.reservation_id===id?{allowed:true,id}:{allowed:false};
}
/** Release concurrency after the attempt ends, retaining the rate reservation.
 * On failure/crash the bounded lease remains until its deadline. */
export async function releaseTransport(db:NotifyDatabase|undefined,id:string|null):Promise<void>{
  if(!id||!db)return;
  try{await db.prepare('UPDATE notify_transport_attempts SET lease_until_ms=0 WHERE reservation_id=?1').bind(id).run();}
  catch{console.warn('notify.transport_release_unavailable');}
}
export async function cleanupTransportAttempts(db:NotifyDatabase,now=Date.now()){
  await db.prepare(`DELETE FROM notify_transport_attempts WHERE rowid IN
    (SELECT rowid FROM notify_transport_attempts WHERE created_at_ms<=?1 AND lease_until_ms<=?2
    ORDER BY created_at_ms LIMIT 500)`).bind(now-3600000,now).run();
}
