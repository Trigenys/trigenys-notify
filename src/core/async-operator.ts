import type {NotifyDatabase} from './group-routing.js';
import type {JobRef} from './async-outbox.js';
import {parseQueueRef,ASYNC_QUEUE_NAMES} from './async-queue-transport.js';
import {inspectReplay,scheduleReplay,type ReplayRequest} from './async-dlq-replay.js';

export type OperatorAction='inspect'|'rearm';
export interface VerifiedOperator {
  /** Only a trusted RFC 9068 verifier may construct this identity. */
  issuer:string;audiences:readonly string[];app:string;subject:string;organizationId:string;
  roles:readonly string[];scopes:readonly string[];expiresAtMs:number;human:boolean;
}
export interface OperatorGrant {
  organizationId:string;subject:string;project:string;channel:JobRef['channel'];
  actions:readonly OperatorAction[];
}
export interface OperatorPolicy {
  enabled:boolean;issuer:string;audience:string;app:string;grants:readonly OperatorGrant[];
}
export interface BrokerRecord {id:string;queue:string;sourceQueue:string;body:unknown;}
export interface OperatorDependencies {
  /** Must cryptographically verify signature, typ, issuer, audience, expiry,
   * algorithm and key rotation against the configured OIDC issuer. */
  verifyAccessToken(token:string):Promise<VerifiedOperator>;
  /** Trusted read-only broker adapter; never take these fields from HTTP input. */
  readDlqRecord(queue:string,messageId:string):Promise<BrokerRecord|null>;
}
const forbidden=()=>Error('OPERATOR_FORBIDDEN');
const boundedId=(s:string)=>typeof s==='string'&&/^[A-Za-z0-9:_-]{1,128}$/.test(s);
function sameRef(a:JobRef,b:JobRef){return a.project===b.project&&a.channel===b.channel&&a.eventId===b.eventId&&a.priority===b.priority;}
/** Default deny. Global app roles never grant cross-project permissions by themselves.
 * This is a server-side service boundary, not an exposed endpoint. */
export async function operatorReplay(db:NotifyDatabase,policy:OperatorPolicy,deps:OperatorDependencies,
  token:string,action:OperatorAction,input:ReplayRequest,now=Date.now()){
  if(!policy.enabled||policy.app!=='trigenys-notify'||!policy.issuer.startsWith('https://')||
    !policy.audience.startsWith('https://')||!Number.isSafeInteger(now)||
    typeof token!=='string'||token.length<1||token.length>8192||
    !['inspect','rearm'].includes(action))throw forbidden();
  let identity:VerifiedOperator;
  try{identity=await deps.verifyAccessToken(token);}catch{throw forbidden();}
  if(!identity||identity.human!==true||identity.issuer!==policy.issuer||identity.app!==policy.app||
    !Array.isArray(identity.audiences)||!identity.audiences.includes(policy.audience)||
    !Number.isSafeInteger(identity.expiresAtMs)||identity.expiresAtMs<=now||
    !boundedId(identity.subject)||!boundedId(identity.organizationId)||
    !Array.isArray(identity.scopes)||!['openid','org','roles'].every(s=>identity.scopes.includes(s))||
    !Array.isArray(identity.roles))throw forbidden();
  const roles=action==='inspect'?['reviewer','operator','admin']:['operator','admin'];
  if(!identity.roles.some(r=>roles.includes(r)))throw forbidden();
  const ref=parseQueueRef(input.body);
  if(!ref||input.sourceQueue!==ASYNC_QUEUE_NAMES[ref.priority]+'-dlq'||
    !/^[a-f0-9]{32}$/.test(input.sourceMessageId)||!/^[a-f0-9]{32}$/.test(input.requestId))throw forbidden();
  if(!policy.grants.some(g=>g.organizationId===identity.organizationId&&g.subject===identity.subject&&
    g.project===ref.project&&g.channel===ref.channel&&g.actions.includes(action)))throw forbidden();
  // Authenticate and authorize before touching the broker. Verify exact record
  // and actual source metadata; direct inserts without provenance cannot replay.
  let record:BrokerRecord|null;
  try{record=await deps.readDlqRecord(input.sourceQueue,input.sourceMessageId);}catch{throw Error('OPERATOR_BROKER_UNAVAILABLE');}
  const actual=record&&parseQueueRef(record.body);
  if(!record||!actual||record.id!==input.sourceMessageId||record.queue!==input.sourceQueue||
    record.sourceQueue!==ASYNC_QUEUE_NAMES[ref.priority]||!sameRef(ref,actual))throw forbidden();
  const bytes=new TextEncoder().encode(JSON.stringify([identity.issuer,identity.organizationId,identity.subject]));
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  const actor='oidc:'+Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
  // Bind verified authorization to the exact operation; no mutable or caller-supplied actor.
  const verified:ReplayRequest={requestId:input.requestId,sourceQueue:input.sourceQueue,
    sourceMessageId:input.sourceMessageId,body:actual,reason:input.reason};
  const authorize=async(r:JobRef,queue:string,id:string)=>sameRef(actual,r)&&queue===verified.sourceQueue&&id===verified.sourceMessageId?actor:null;
  return action==='inspect'?inspectReplay(db,verified,authorize,now):scheduleReplay(db,verified,authorize,now);
}
