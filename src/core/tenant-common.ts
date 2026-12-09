/**
 * Shared primitives for the tenant platform (registry, inbound, send API, scheduler):
 * contract errors, caller authentication, contract webhook signatures, contact hashing.
 * Pure Web Crypto: runs unchanged on workerd and Node.
 */
import type {NotifyDatabase} from './group-routing.js';

export const E164=/^\+[1-9]\d{7,14}$/;
export const TENANT_ID=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
export const PRODUCT=/^[a-z][a-z0-9-]{1,48}$/;
export const SECRET_ENV=/^[A-Z][A-Z0-9_]{2,80}$/;
export const MIN_SECRET=32;
export const SIGNATURE_TOLERANCE_S=300;
const encoder=new TextEncoder();

export interface TenantPlatformEnv {
  [key:string]:unknown;
  NOTIFY_DB?:NotifyDatabase;
  NOTIFY_TENANTS_ENABLED?:string;
  /** JSON {"<caller>":{"products":["<product>",...]}}; token in NOTIFY_CALLER_<CALLER>_TOKEN. */
  NOTIFY_API_CALLERS_JSON?:string;
  NOTIFY_CONTACT_HASH_KEY?:string;
  NOTIFY_ADMIN_KEY?:string;
}

export function enabled(env:TenantPlatformEnv):boolean {return env.NOTIFY_TENANTS_ENABLED==='true';}

/** Contract error envelope: {"error":{"code":"snake_case","message":"actionable"}}. */
export function fail(status:number,code:string,message:string,headers:Record<string,string>={}):Response {
  return json(status,{error:{code,message}},headers);
}
export function json(status:number,body:unknown,headers:Record<string,string>={}):Response {
  return new Response(JSON.stringify(body),{status,headers:{
    'content-type':'application/json; charset=utf-8','cache-control':'no-store',
    'x-content-type-options':'nosniff','referrer-policy':'no-referrer',...headers}});
}
export function record(value:unknown):Record<string,unknown>|null {
  return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:null;
}
export function equalSecret(a:string,b:string):boolean {
  const x=encoder.encode(a),y=encoder.encode(b);
  let diff=x.length^y.length;
  for(let i=0;i<Math.max(x.length,y.length);i++)diff|=(x[i]??0)^(y[i]??0);
  return diff===0;
}
export function secretFrom(env:TenantPlatformEnv,name:string|null|undefined):string {
  if(!name||!SECRET_ENV.test(name))return '';
  const value=env[name];
  return typeof value==='string'?value.trim():'';
}
export async function hmacHex(key:string,message:string,hash:'SHA-256'|'SHA-512'='SHA-256'):Promise<string> {
  const cryptoKey=await crypto.subtle.importKey('raw',encoder.encode(key),{name:'HMAC',hash},false,['sign']);
  const signature=await crypto.subtle.sign('HMAC',cryptoKey,encoder.encode(message));
  return Array.from(new Uint8Array(signature),b=>b.toString(16).padStart(2,'0')).join('');
}
export async function sha256Hex(value:string):Promise<string> {
  const digest=await crypto.subtle.digest('SHA-256',encoder.encode(value));
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}

/** Logs keep only a country prefix and two digits: +2376••••••12. */
export function maskPhone(phone:string):string {
  const digits=phone.replace(/\D/g,'');
  if(digits.length<7)return '•••';
  return '+'+digits.slice(0,4)+'•'.repeat(digits.length-6)+digits.slice(-2);
}

/** Keyed, non-reversible lookup key for a number; plaintext numbers are never persisted for lookups. */
export async function contactHash(env:TenantPlatformEnv,phone:string):Promise<string> {
  const key=typeof env.NOTIFY_CONTACT_HASH_KEY==='string'?env.NOTIFY_CONTACT_HASH_KEY.trim():'';
  if(key.length<MIN_SECRET)throw Error('CONTACT_HASH_KEY_NOT_CONFIGURED');
  return hmacHex(key,'contact:v1:'+phone);
}

/** Bounded body read; rejects oversized bodies before and after reading. */
export async function readBody(request:Request,max:number):Promise<string|null> {
  const length=request.headers.get('content-length');
  if(length&&(!/^\d+$/.test(length)||Number(length)>max))return null;
  const raw=await request.text();
  return encoder.encode(raw).length>max?null:raw;
}

// Contract webhooks: X-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + raw body)>.
export async function signContract(secret:string,timestamp:string,raw:string):Promise<string> {
  return 'sha256='+await hmacHex(secret,timestamp+'.'+raw);
}
export async function verifyContractSignature(request:Request,secret:string,raw:string,nowMs=Date.now()):Promise<boolean> {
  if(secret.length<MIN_SECRET)return false;
  const timestamp=request.headers.get('x-timestamp')??'';
  if(!/^\d{9,11}$/.test(timestamp)||Math.abs(nowMs/1000-Number(timestamp))>SIGNATURE_TOLERANCE_S)return false;
  const signature=(request.headers.get('x-signature')??'').toLowerCase();
  if(!/^sha256=[0-9a-f]{64}$/.test(signature))return false;
  return equalSecret(signature,await signContract(secret,timestamp,raw));
}

export interface Caller {name:string;products:ReadonlySet<string>;}
/**
 * Authorization: Bearer <token>, one token per calling service. The caller is found by
 * constant-time comparison against every configured token; unknown or malformed config fails closed.
 */
export function authenticateCaller(request:Request,env:TenantPlatformEnv):Caller|null {
  const header=request.headers.get('authorization')??'';
  const match=/^Bearer ([\x21-\x7e]{32,256})$/.exec(header);
  if(!match||!env.NOTIFY_API_CALLERS_JSON)return null;
  let config:unknown;
  try{config=JSON.parse(env.NOTIFY_API_CALLERS_JSON);}catch{console.warn('notify.tenant_callers_invalid');return null;}
  const callers=record(config);
  if(!callers)return null;
  let found:Caller|null=null;
  for(const [name,value] of Object.entries(callers)){
    const products=record(value)?.products;
    if(!/^[a-z][a-z0-9-]{1,30}$/.test(name)||!Array.isArray(products)||!products.every(p=>typeof p==='string'&&PRODUCT.test(p)))continue;
    const token=secretFrom(env,'NOTIFY_CALLER_'+name.toUpperCase().replace(/-/g,'_')+'_TOKEN');
    // Evaluate every caller to keep timing independent of which one matched.
    if(token.length>=MIN_SECRET&&equalSecret(token,match[1])&&!found)found={name,products:new Set(products as string[])};
  }
  return found;
}
export function authenticateAdmin(request:Request,env:TenantPlatformEnv):boolean {
  const key=typeof env.NOTIFY_ADMIN_KEY==='string'?env.NOTIFY_ADMIN_KEY:'';
  return key.length>=MIN_SECRET&&equalSecret(request.headers.get('x-notify-admin-key')??'',key);
}

/** HTTPS URL without credentials or fragment (query allowed only when explicitly permitted). */
export function httpsUrl(value:unknown,allowPath=true):string|null {
  if(typeof value!=='string'||value.length>512)return null;
  try{
    const url=new URL(value);
    if(url.protocol!=='https:'||url.username||url.password||url.hash||url.search)return null;
    if(!allowPath&&url.pathname!=='/')return null;
    return url.href.replace(/\/$/,'');
  }catch{return null;}
}

/** Africa/Douala is UTC+1 all year (no DST since 1940s); kept configurable through the offset. */
export const DOUALA_OFFSET_MS=3600000;
export function localDate(ms:number,offsetMs=DOUALA_OFFSET_MS):string {
  return new Date(ms+offsetMs).toISOString().slice(0,10);
}
export function localIso(ms:number,offsetMs=DOUALA_OFFSET_MS):string {
  const sign=offsetMs>=0?'+':'-',abs=Math.abs(offsetMs);
  const hh=String(Math.floor(abs/3600000)).padStart(2,'0'),mm=String(Math.floor(abs%3600000/60000)).padStart(2,'0');
  return new Date(ms+offsetMs).toISOString().slice(0,19)+sign+hh+':'+mm;
}
/** UTC epoch of a local wall-clock time on a local date. */
export function localTimeToUtc(date:string,time:string,offsetMs=DOUALA_OFFSET_MS):number {
  return Date.parse(date+'T'+time+':00Z')-offsetMs;
}
