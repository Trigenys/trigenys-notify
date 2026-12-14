/**
 * Declarative tenant registry (D1): products, receiving endpoints, tenants and attached numbers.
 * Every write is inspect → diff → no-op or minimal update, and reports `changed`.
 * Switching a tenant's channel is one PUT: no redeploy, reversible.
 */
import type {NotifyDatabase} from './group-routing.js';
import {
  E164,PRODUCT,SECRET_ENV,TENANT_ID,authenticateAdmin,authenticateCaller,contactHash,enabled,fail,
  httpsUrl,json,readBody,record,type Caller,type TenantPlatformEnv
} from './tenant-common.js';

export type TenantChannel='waha'|'meta_cloud';
export const CHANNELS:readonly TenantChannel[]=['waha','meta_cloud'];
/** amount_xaf is optional: the payment orchestrator owns plan prices and computes it when omitted. */
export interface RenewalPlan {months:number;amount_xaf?:number}
export interface ProductSettings {
  renewal?:{default_plan:string;plans:Record<string,RenewalPlan>};
  summaries?:{day?:boolean;week?:string;month?:string};
  /** Meta customer-service window; 24 h unless the provider policy changes. */
  window_hours?:number;
}
export interface ProductRow {
  product:string;inbound_url:string|null;inbound_secret_env:string|null;unattached_sender:'drop'|'forward';
  jobs_base_url:string|null;jobs_token_env:string|null;payments_base_url:string|null;payments_token_env:string|null;
  settings_json:string;
}
export interface TenantRow {
  tenant_id:string;product:string;channel:TenantChannel;enabled:number;locale:'fr'|'en';notify_to:string|null;
}
const HHMM=/^(?:[01]\d|2[0-3]):[0-5]\d$/;
const PLAN=/^[a-z][a-z0-9_-]{1,30}$/;

export function productSettings(row:Pick<ProductRow,'settings_json'>):ProductSettings {
  try{return parseSettings(JSON.parse(row.settings_json))??{};}catch{return {};}
}
export function parseSettings(value:unknown):ProductSettings|null {
  const raw=record(value);
  if(!raw)return null;
  const out:ProductSettings={};
  if(raw.renewal!==undefined){
    const r=record(raw.renewal),plans=record(r?.plans);
    if(!r||typeof r.default_plan!=='string'||!plans||!Object.hasOwn(plans,r.default_plan))return null;
    const parsed:Record<string,RenewalPlan>={};
    for(const [name,v] of Object.entries(plans)){
      const p=record(v);
      if(!PLAN.test(name)||!p||!Number.isInteger(p.months)||(p.months as number)<1||(p.months as number)>24||
        (p.amount_xaf!==undefined&&(!Number.isInteger(p.amount_xaf)||(p.amount_xaf as number)<1||(p.amount_xaf as number)>10_000_000)))return null;
      parsed[name]=p.amount_xaf===undefined?{months:p.months as number}:{months:p.months as number,amount_xaf:p.amount_xaf as number};
    }
    out.renewal={default_plan:r.default_plan,plans:parsed};
  }
  if(raw.summaries!==undefined){
    const s=record(raw.summaries);
    if(!s||(s.day!==undefined&&typeof s.day!=='boolean')||
      (s.week!==undefined&&(typeof s.week!=='string'||!HHMM.test(s.week)))||
      (s.month!==undefined&&(typeof s.month!=='string'||!HHMM.test(s.month))))return null;
    out.summaries={...(s.day!==undefined?{day:s.day as boolean}:{}),...(s.week?{week:s.week as string}:{}),
      ...(s.month?{month:s.month as string}:{})};
  }
  if(raw.window_hours!==undefined){
    if(!Number.isInteger(raw.window_hours)||(raw.window_hours as number)<1||(raw.window_hours as number)>24)return null;
    out.window_hours=raw.window_hours as number;
  }
  return out;
}

/** Canonical JSON (sorted keys) so equal settings compare equal and converge to zero writes. */
export function canonical(value:unknown):string {
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value&&typeof value==='object')
    return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')+'}';
  return JSON.stringify(value);
}

export async function getProduct(db:NotifyDatabase,product:string):Promise<ProductRow|null> {
  return db.prepare(`SELECT product,inbound_url,inbound_secret_env,unattached_sender,jobs_base_url,jobs_token_env,
    payments_base_url,payments_token_env,settings_json FROM notify_products WHERE product=?1`).bind(product).first<ProductRow>();
}
export async function productForEndpoint(db:NotifyDatabase,channel:TenantChannel,endpoint:string):Promise<ProductRow|null> {
  const row=await db.prepare('SELECT product FROM notify_inbound_endpoints WHERE channel=?1 AND endpoint=?2')
    .bind(channel,endpoint).first<{product:string}>();
  return row?getProduct(db,row.product):null;
}
export async function getTenant(db:NotifyDatabase,tenantId:string):Promise<TenantRow|null> {
  return db.prepare('SELECT tenant_id,product,channel,enabled,locale,notify_to FROM notify_tenants WHERE tenant_id=?1')
    .bind(tenantId).first<TenantRow>();
}
/** Tenant attached to a number, restricted to the product owning the receiving endpoint. */
export async function tenantForContact(db:NotifyDatabase,env:TenantPlatformEnv,product:string,phone:string):Promise<TenantRow|null> {
  const hash=await contactHash(env,phone);
  return db.prepare(`SELECT t.tenant_id,t.product,t.channel,t.enabled,t.locale,t.notify_to FROM notify_tenant_contacts c
    JOIN notify_tenants t ON t.tenant_id=c.tenant_id WHERE c.contact_hash=?1 AND t.product=?2 AND t.enabled=1`)
    .bind(hash,product).first<TenantRow>();
}

/** Number that just became routable: the caller may replay its recent history (tenant-catchup). Never in the response. */
export interface CatchUp {tenantId:string;phone?:string}
type Result={ok:true;changed:boolean;body:Record<string,unknown>;catchUp?:CatchUp}|{ok:false;status:number;code:string;message:string};
const bad=(code:string,message:string,status=422):Result=>({ok:false,status,code,message});

export function parseProduct(product:string,input:unknown):{row:ProductRow}|{error:string} {
  const b=record(input);
  if(!PRODUCT.test(product)||!b)return {error:'product must match ^[a-z][a-z0-9-]{1,48}$ and the body must be an object'};
  const optUrl=(key:string)=>b[key]===undefined||b[key]===null?null:httpsUrl(b[key]);
  const optEnv=(key:string)=>b[key]===undefined||b[key]===null?null:typeof b[key]==='string'&&SECRET_ENV.test(b[key] as string)?b[key] as string:undefined;
  const row:ProductRow={product,inbound_url:optUrl('inbound_url'),inbound_secret_env:optEnv('inbound_secret_env') as string|null,
    unattached_sender:b.unattached_sender==='forward'?'forward':'drop',jobs_base_url:optUrl('jobs_base_url'),
    jobs_token_env:optEnv('jobs_token_env') as string|null,payments_base_url:optUrl('payments_base_url'),
    payments_token_env:optEnv('payments_token_env') as string|null,settings_json:'{}'};
  for(const key of ['inbound_url','jobs_base_url','payments_base_url'] as const)
    if(b[key]!==undefined&&b[key]!==null&&!row[key])return {error:`${key} must be an https URL without credentials, query or fragment`};
  for(const key of ['inbound_secret_env','jobs_token_env','payments_token_env'] as const)
    if(row[key]===undefined)return {error:`${key} must be the NAME of a Worker secret (^[A-Z][A-Z0-9_]{2,80}$), never its value`};
  if(b.unattached_sender!==undefined&&!['drop','forward'].includes(b.unattached_sender as string))return {error:'unattached_sender must be drop or forward'};
  if(row.inbound_url&&!row.inbound_secret_env)return {error:'inbound_url requires inbound_secret_env'};
  const settings=b.settings===undefined?{}:parseSettings(b.settings);
  if(!settings)return {error:'settings is invalid (renewal.plans{months,amount_xaf?}, summaries.week|month HH:MM, window_hours 1-24)'};
  row.settings_json=canonical(settings);
  return {row};
}

export async function putProduct(db:NotifyDatabase,product:string,input:unknown,dryRun:boolean,now=Date.now()):Promise<Result> {
  const parsed=parseProduct(product,input);
  if('error' in parsed)return bad('invalid_product',parsed.error);
  const next=parsed.row,current=await getProduct(db,product);
  const keys=Object.keys(next) as (keyof ProductRow)[];
  const changed=!current||keys.some(k=>current[k]!==next[k]);
  if(changed&&!dryRun)await db.prepare(`INSERT INTO notify_products(product,inbound_url,inbound_secret_env,unattached_sender,
      jobs_base_url,jobs_token_env,payments_base_url,payments_token_env,settings_json,updated_at_ms)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(product) DO UPDATE SET inbound_url=excluded.inbound_url,
      inbound_secret_env=excluded.inbound_secret_env,unattached_sender=excluded.unattached_sender,jobs_base_url=excluded.jobs_base_url,
      jobs_token_env=excluded.jobs_token_env,payments_base_url=excluded.payments_base_url,payments_token_env=excluded.payments_token_env,
      settings_json=excluded.settings_json,updated_at_ms=excluded.updated_at_ms`)
    .bind(next.product,next.inbound_url,next.inbound_secret_env,next.unattached_sender,next.jobs_base_url,next.jobs_token_env,
      next.payments_base_url,next.payments_token_env,next.settings_json,now).run();
  return {ok:true,changed,body:{product,dry_run:dryRun}};
}

export async function putEndpoint(db:NotifyDatabase,channel:string,endpoint:string,input:unknown,dryRun:boolean,now=Date.now()):Promise<Result> {
  const product=record(input)?.product;
  if(!CHANNELS.includes(channel as TenantChannel))return bad('invalid_channel','channel must be waha or meta_cloud');
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(endpoint))return bad('invalid_endpoint','endpoint is a WAHA session name or a Meta phone_number_id');
  if(typeof product!=='string'||!await getProduct(db,product))return bad('unknown_product','declare the product first: PUT /v1/admin/products/{product}');
  const current=await db.prepare('SELECT product FROM notify_inbound_endpoints WHERE channel=?1 AND endpoint=?2').bind(channel,endpoint).first<{product:string}>();
  const changed=current?.product!==product;
  if(changed&&!dryRun)await db.prepare(`INSERT INTO notify_inbound_endpoints(channel,endpoint,product,updated_at_ms) VALUES(?1,?2,?3,?4)
    ON CONFLICT(channel,endpoint) DO UPDATE SET product=excluded.product,updated_at_ms=excluded.updated_at_ms`)
    .bind(channel,endpoint,product,now).run();
  return {ok:true,changed,body:{channel,endpoint,product,dry_run:dryRun}};
}

export async function putTenant(db:NotifyDatabase,caller:Caller,tenantId:string,input:unknown,dryRun:boolean,now=Date.now()):Promise<Result> {
  const b=record(input);
  if(!TENANT_ID.test(tenantId)||!b)return bad('invalid_tenant','tenant_id must match ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$');
  const current=await getTenant(db,tenantId);
  const product=b.product===undefined?current?.product:b.product;
  if(typeof product!=='string'||!caller.products.has(product))return bad('forbidden_product','this caller cannot manage that product',403);
  if(current&&current.product!==product)return bad('tenant_product_conflict','tenant already belongs to another product',409);
  if(!await getProduct(db,product))return bad('unknown_product','the product is not declared in Notify');
  const channel=b.channel===undefined?current?.channel:b.channel;
  if(!CHANNELS.includes(channel as TenantChannel))return bad('invalid_channel','channel must be waha or meta_cloud');
  const locale=b.locale===undefined?current?.locale??'fr':b.locale;
  if(locale!=='fr'&&locale!=='en')return bad('invalid_locale','locale must be fr or en');
  const isEnabled=b.enabled===undefined?current?current.enabled===1:true:b.enabled;
  if(typeof isEnabled!=='boolean')return bad('invalid_enabled','enabled must be a boolean');
  const notifyTo=b.notify_to===undefined?current?.notify_to??null:b.notify_to;
  if(notifyTo!==null&&(typeof notifyTo!=='string'||!E164.test(notifyTo)))return bad('invalid_notify_to','notify_to must be E.164 (+2376…) or null');
  if(current?.enabled===1&&!isEnabled&&await db.prepare('SELECT 1 FROM notify_tenant_contacts WHERE tenant_id=?1 AND protected=1')
    .bind(tenantId).first())
    return bad('tenant_has_protected_contact','a protected number routes through this tenant: unprotect or move it first',409);
  const next={channel:channel as TenantChannel,locale,enabled:isEnabled?1:0,notify_to:notifyTo as string|null};
  const changed=!current||current.channel!==next.channel||current.locale!==next.locale||current.enabled!==next.enabled||current.notify_to!==next.notify_to;
  if(changed&&!dryRun)await db.prepare(`INSERT INTO notify_tenants(tenant_id,product,channel,enabled,locale,notify_to,updated_at_ms)
    VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(tenant_id) DO UPDATE SET channel=excluded.channel,enabled=excluded.enabled,
    locale=excluded.locale,notify_to=excluded.notify_to,updated_at_ms=excluded.updated_at_ms`)
    .bind(tenantId,product,next.channel,next.enabled,next.locale,next.notify_to,now).run();
  const catchUp=!dryRun&&current?.enabled===0&&next.enabled===1?{catchUp:{tenantId}}:{};
  return {ok:true,changed,...catchUp,body:{tenant_id:tenantId,product,channel:next.channel,enabled:isEnabled,locale,
    notify_to_set:next.notify_to!==null,dry_run:dryRun}};
}

export async function setContact(db:NotifyDatabase,env:TenantPlatformEnv,caller:Caller,tenantId:string,input:unknown,now=Date.now()):Promise<Result> {
  const b=record(input),tenant=TENANT_ID.test(tenantId)?await getTenant(db,tenantId):null;
  if(!tenant||!caller.products.has(tenant.product))return bad('unknown_tenant','declare the tenant first: PUT /v1/tenants/{tenant_id}',404);
  if(typeof b?.phone!=='string'||!E164.test(b.phone))return bad('invalid_phone','phone must be E.164, e.g. +2376XXXXXXXX');
  if(b.action!=='attach'&&b.action!=='detach')return bad('invalid_action','action must be attach or detach');
  if(b.protected!==undefined&&(b.action!=='attach'||typeof b.protected!=='boolean'))
    return bad('invalid_protected','protected is a boolean, only with action attach');
  const hash=await contactHash(env,b.phone);
  const current=await db.prepare('SELECT tenant_id,protected FROM notify_tenant_contacts WHERE contact_hash=?1').bind(hash)
    .first<{tenant_id:string;protected:number}>();
  if(b.action==='detach'){
    if(current?.tenant_id!==tenantId)return {ok:true,changed:false,body:{tenant_id:tenantId,attached:false}};
    // Operator numbers keep their route through any reset: unprotecting is a separate, explicit call.
    if(current.protected===1)return bad('contact_protected','this number is protected: attach it with "protected":false first',409);
    await db.prepare('DELETE FROM notify_tenant_contacts WHERE contact_hash=?1 AND tenant_id=?2').bind(hash,tenantId).run();
    return {ok:true,changed:true,body:{tenant_id:tenantId,attached:false}};
  }
  if(current?.tenant_id===tenantId){
    const isProtected=b.protected===undefined?current.protected===1:b.protected;
    if(isProtected===(current.protected===1))return {ok:true,changed:false,body:{tenant_id:tenantId,attached:true,protected:isProtected}};
    await db.prepare('UPDATE notify_tenant_contacts SET protected=?1,updated_at_ms=?2 WHERE contact_hash=?3')
      .bind(isProtected?1:0,now,hash).run();
    return {ok:true,changed:true,body:{tenant_id:tenantId,attached:true,protected:isProtected}};
  }
  // MVP: one number belongs to one tenant. Moving it requires an explicit detach first.
  if(current)return bad('contact_attached_elsewhere','detach the number from its current tenant first',409);
  const isProtected=b.protected===true;
  await db.prepare('INSERT INTO notify_tenant_contacts(contact_hash,tenant_id,updated_at_ms,protected) VALUES(?1,?2,?3,?4)')
    .bind(hash,tenantId,now,isProtected?1:0).run();
  return {ok:true,changed:true,...(tenant.enabled===1?{catchUp:{tenantId,phone:b.phone}}:{}),
    body:{tenant_id:tenantId,attached:true,protected:isProtected}};
}

const respond=(r:Result)=>r.ok?json(200,{...r.body,changed:r.changed}):fail(r.status,r.code,r.message);

/** Routes: PUT /v1/admin/products/{p}, PUT /v1/admin/endpoints/{channel}/{endpoint} (admin key),
 * GET|PUT /v1/tenants/{id}, POST /v1/tenants/{id}/contacts (caller bearer token). */
export async function handleTenantRegistry(request:Request,env:TenantPlatformEnv,path:string,onCatchUp?:(c:CatchUp)=>void):Promise<Response|null> {
  const done=(r:Result)=>{if(r.ok&&r.catchUp)onCatchUp?.(r.catchUp);return respond(r);};
  const admin=/^\/v1\/admin\/(products|endpoints)\/(.+)$/.exec(path);
  const tenant=/^\/v1\/tenants\/([^/]+)(\/contacts)?$/.exec(path);
  if(!admin&&!tenant)return null;
  if(!enabled(env))return fail(404,'not_found','tenant platform is disabled (NOTIFY_TENANTS_ENABLED)');
  const db=env.NOTIFY_DB;
  if(!db)return fail(503,'storage_unavailable','NOTIFY_DB binding is missing');
  const dryRun=new URL(request.url).searchParams.get('dry_run')==='1';
  const body=async()=>{
    const raw=await readBody(request,8192);
    if(raw===null)return undefined;
    try{return JSON.parse(raw) as unknown;}catch{return undefined;}
  };
  if(admin){
    if(request.method!=='PUT')return fail(405,'method_not_allowed','use PUT',{allow:'PUT'});
    if(!authenticateAdmin(request,env))return fail(401,'unauthorized','x-notify-admin-key is missing or invalid');
    const input=await body();
    if(input===undefined)return fail(400,'invalid_json','body must be JSON up to 8 KiB');
    if(admin[1]==='products')return respond(await putProduct(db,decodeURIComponent(admin[2]),input,dryRun));
    const parts=admin[2].split('/');
    if(parts.length!==2)return fail(404,'not_found','use /v1/admin/endpoints/{channel}/{endpoint}');
    return respond(await putEndpoint(db,parts[0],decodeURIComponent(parts[1]),input,dryRun));
  }
  const caller=authenticateCaller(request,env);
  if(!caller)return fail(401,'unauthorized','Authorization: Bearer <caller token> is missing or invalid');
  const tenantId=decodeURIComponent(tenant![1]);
  if(tenant![2]){
    if(request.method!=='POST')return fail(405,'method_not_allowed','use POST',{allow:'POST'});
    const input=await body();
    if(input===undefined)return fail(400,'invalid_json','body must be JSON up to 8 KiB');
    try{return done(await setContact(db,env,caller,tenantId,input));}
    catch(error){
      if(error instanceof Error&&error.message==='CONTACT_HASH_KEY_NOT_CONFIGURED')
        return fail(503,'not_configured','NOTIFY_CONTACT_HASH_KEY (>=32 chars) is not configured');
      throw error;
    }
  }
  if(request.method==='GET'){
    const row=TENANT_ID.test(tenantId)?await getTenant(db,tenantId):null;
    if(!row||!caller.products.has(row.product))return fail(404,'unknown_tenant','tenant is not declared for this caller');
    return json(200,{tenant_id:row.tenant_id,product:row.product,channel:row.channel,enabled:row.enabled===1,
      locale:row.locale,notify_to_set:row.notify_to!==null});
  }
  if(request.method!=='PUT')return fail(405,'method_not_allowed','use GET or PUT',{allow:'GET, PUT'});
  const input=await body();
  if(input===undefined)return fail(400,'invalid_json','body must be JSON up to 8 KiB');
  return done(await putTenant(db,caller,tenantId,input,dryRun));
}
