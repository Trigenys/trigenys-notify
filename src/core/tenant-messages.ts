/**
 * POST /v1/messages — channel-agnostic send for tenant products (contract §4).
 * The caller never chooses the channel: the tenant's registry row does (waha|meta_cloud).
 * Idempotent on (tenant_id, idempotency_key): same body → stored response replayed,
 * different body → 409. A Meta transport failure is UNCERTAIN (no provider idempotency):
 * it is never re-sent automatically.
 */
import {wahaAuthHeaders,wahaInstanceFor} from './waha-instances.js';
import type {NotifyDatabase} from './group-routing.js';
import {
  E164,PRODUCT,authenticateCaller,contactHash,enabled,fail,json,maskPhone,readBody,record,
  sha256Hex,type Caller,type TenantPlatformEnv
} from './tenant-common.js';
import {canonical,getTenant,productSettings,getProduct,tenantForContact,type TenantRow} from './tenant-registry.js';
import {
  UTILITY_TEMPLATES,isTemplateName,renderTemplate,templateValues,type TemplateName
} from './tenant-templates.js';
import {sendWahaText,httpsOrigin,type DeliveryResult} from './channels.js';
import {reserveTransport,releaseTransport,type TransportBudgetEnv} from './transport-budget.js';
import {classifyMetaFailure} from './meta-cloud.js';
import {wahaResponseMessageId} from './waha-message-id.js';

export interface TenantMessagesEnv extends TenantPlatformEnv,TransportBudgetEnv {
  WAHA_BASE_URL?:string;WAHA_API_KEY?:string;WAHA_SESSION?:string;
  /** 'true' sends images with WAHA sendImage (WAHA Plus); otherwise the link is appended to the text. */
  WAHA_SEND_MEDIA?:string;
  META_CLOUD_ACCESS_TOKEN?:string;META_CLOUD_API_VERSION?:string;META_CLOUD_PHONE_NUMBER_ID?:string;
  /** Comma-separated `template_name:lang` pairs approved by Meta, e.g. `notify_daily_summary_v1:fr`. */
  NOTIFY_META_APPROVED_TEMPLATES?:string;
}
export interface SendRequest {
  tenant_id:string;to:string;idempotency_key:string;text?:string;
  media?:{url:string;mime:string;caption?:string};
  template?:{name:TemplateName;params:Record<string,unknown>};
  /** Interactive list; `text` is its body. Absent = historical request. */
  list?:TenantList;
  /** Optional fail-closed routing precondition for proactive messages. */
  require_contact_channel?:'waha'|'meta_cloud';
}
export interface TenantList {title:string;button:string;description?:string;sections:{title:string;rows:{id:string;title:string;description?:string}[]}[]}
export interface SendOutcome {status:number;body:Record<string,unknown>}

const KEY=/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/;
const MEDIA_MIME=/^(image\/(png|jpeg|webp)|audio\/(ogg|mpeg|mp4|aac|amr)|application\/pdf)$/;
const LEASE_MS=60000;
const MAX_ATTEMPTS=5;
const LABEL=/^[^\u0000-\u001f\u007f]+$/;
const label=(v:unknown,max:number):v is string=>typeof v==='string'&&v.trim().length>0&&[...v].length<=max&&LABEL.test(v);
const only=(v:Record<string,unknown>,keys:string[])=>Object.keys(v).every(k=>keys.includes(k));

/** WhatsApp list bounds: 1-10 sections, at most 10 rows in total, short single-line labels, unique row ids. */
function parseList(value:unknown):TenantList|string {
  const l=record(value);
  if(!l||!only(l,['title','button','description','rows','sections'])||(l.rows===undefined)===(l.sections===undefined))
    return 'list must be {title, button, description?, rows | sections}';
  if(!label(l.title,60))return 'list.title must be 1-60 characters on one line';
  if(!label(l.button,20))return 'list.button must be 1-20 characters on one line';
  if(l.description!==undefined&&!label(l.description,1024))return 'list.description must be 1-1024 characters';
  // Flat rows = one section headed by the list title (WhatsApp needs a section).
  const sections=l.rows!==undefined?[{title:[...l.title].slice(0,24).join('').trim(),rows:l.rows}]:Array.isArray(l.sections)?l.sections.map(record):[];
  if(!sections.length||sections.length>10)return 'list.sections must hold 1-10 sections';
  const out:TenantList={title:l.title,button:l.button,...(l.description!==undefined?{description:l.description as string}:{}),sections:[]},ids=new Set<string>();
  for(const s of sections){
    if(!s||!only(s,['title','rows'])||!label(s.title,24)||!Array.isArray(s.rows)||!s.rows.length)
      return 'each list section needs a title (1-24 characters) and rows';
    const rows:TenantList['sections'][number]['rows']=[];
    for(const r of s.rows.map(record)){
      if(!r||!only(r,['id','title','description'])||typeof r.id!=='string'||!KEY.test(r.id)||ids.has(r.id))
        return 'list row ids must be unique (1-160 chars [A-Za-z0-9_.:@-])';
      if(!label(r.title,24))return 'list row titles must be 1-24 characters on one line';
      if(r.description!==undefined&&!label(r.description,72))return 'list row descriptions must be 1-72 characters on one line';
      ids.add(r.id);
      rows.push({id:r.id,title:r.title,...(r.description!==undefined?{description:r.description as string}:{})});
    }
    out.sections.push({title:s.title,rows});
  }
  return ids.size>10?'a list holds at most 10 rows in total':out;
}

export function parseSendRequest(value:unknown):{request:SendRequest}|{error:string} {
  const v=record(value);
  if(!v)return {error:'body must be a JSON object'};
  const allowed=new Set(['tenant_id','to','idempotency_key','text','media','template','list','require_contact_channel']);
  const extra=Object.keys(v).find(k=>!allowed.has(k));
  if(extra)return {error:`unknown field ${extra}`};
  if(typeof v.tenant_id!=='string'||!v.tenant_id)return {error:'tenant_id is required'};
  if(typeof v.to!=='string'||!E164.test(v.to))return {error:'to must be an E.164 number'};
  if(typeof v.idempotency_key!=='string'||!KEY.test(v.idempotency_key))return {error:'idempotency_key is required (1-160 chars [A-Za-z0-9_.:@-])'};
  const out:SendRequest={tenant_id:v.tenant_id,to:v.to,idempotency_key:v.idempotency_key};
  if(v.require_contact_channel!==undefined){
    if(v.require_contact_channel!=='waha'&&v.require_contact_channel!=='meta_cloud')return {error:'require_contact_channel must be waha or meta_cloud'};
    out.require_contact_channel=v.require_contact_channel;
  }
  if(v.text!==undefined){
    if(typeof v.text!=='string'||!v.text.trim()||v.text.length>3000)return {error:'text must be 1-3000 characters'};
    out.text=v.text;
  }
  if(v.media!==undefined){
    const m=record(v.media);
    let url:URL|null=null;
    try{url=typeof m?.url==='string'?new URL(m.url):null;}catch{url=null;}
    if(!m||!url||url.protocol!=='https:'||url.username||url.password||url.href.length>2048)return {error:'media.url must be an https URL'};
    if(typeof m.mime!=='string'||!MEDIA_MIME.test(m.mime))return {error:'media.mime must be image/png|jpeg|webp, audio/* or application/pdf'};
    if(m.caption!==undefined&&(typeof m.caption!=='string'||m.caption.length>1024))return {error:'media.caption must be at most 1024 characters'};
    out.media={url:url.href,mime:m.mime,...(typeof m.caption==='string'&&m.caption?{caption:m.caption}:{})};
  }
  if(v.template!==undefined){
    const t=record(v.template);
    if(!t||!isTemplateName(t.name))return {error:`template.name must be one of ${Object.keys(UTILITY_TEMPLATES.templates).join(', ')}`};
    const values=templateValues(t.name,t.params);
    if('invalid' in values)return {error:`template.params.${values.invalid} is missing or invalid`};
    out.template={name:t.name,params:record(t.params)!};
  }
  if(v.list!==undefined){
    const list=parseList(v.list);
    if(typeof list==='string')return {error:list};
    if(!out.text||out.media||out.template)return {error:'list requires text (the list body) and excludes media and template'};
    out.list=list;
  }
  if(!out.text&&!out.media&&!out.template)return {error:'one of text, media or template is required'};
  return {request:out};
}

// --- Idempotency ledger ------------------------------------------------------------------
type Claim={token:string}|{replay:SendOutcome}|{conflict:SendOutcome};
async function claimOutbound(db:NotifyDatabase,req:SendRequest,hash:string,now:number):Promise<Claim> {
  const token=crypto.randomUUID();
  const inserted=await db.prepare(`INSERT INTO notify_outbound_messages(tenant_id,idempotency_key,request_hash,state,claim_token,
      attempts,response_json,created_at_ms,updated_at_ms,lease_until_ms) VALUES(?1,?2,?3,'sending',?4,1,NULL,?5,?5,?6)
    ON CONFLICT(tenant_id,idempotency_key) DO NOTHING RETURNING claim_token`)
    .bind(req.tenant_id,req.idempotency_key,hash,token,now,now+LEASE_MS).first<{claim_token:string}>();
  if(inserted?.claim_token===token)return {token};
  const row=await db.prepare(`SELECT request_hash,state,claim_token,attempts,response_json,lease_until_ms FROM notify_outbound_messages
    WHERE tenant_id=?1 AND idempotency_key=?2`).bind(req.tenant_id,req.idempotency_key)
    .first<{request_hash:string;state:string;claim_token:string;attempts:number;response_json:string|null;lease_until_ms:number}>();
  if(!row)return {conflict:{status:409,body:{error:{code:'in_progress',message:'retry shortly'}}}};
  if(row.request_hash!==hash)return {conflict:{status:409,body:{error:{code:'idempotency_conflict',
    message:'idempotency_key was already used with a different body'}}}};
  if(row.state==='sent'||row.state==='rejected'||row.state==='uncertain'||(row.state==='retry'&&row.attempts>=MAX_ATTEMPTS)){
    const stored=row.response_json?JSON.parse(row.response_json) as SendOutcome:{status:502,body:{error:{code:'failed',message:'delivery failed'}}};
    return {replay:{status:stored.status<300?200:stored.status,body:{...stored.body,duplicate:true}}};
  }
  if(row.state==='sending'&&row.lease_until_ms>now)
    return {conflict:{status:409,body:{error:{code:'in_progress',message:'the same message is being sent; retry shortly'}}}};
  const reclaimed=await db.prepare(`UPDATE notify_outbound_messages SET state='sending',claim_token=?1,attempts=attempts+1,
      lease_until_ms=?2,updated_at_ms=?3 WHERE tenant_id=?4 AND idempotency_key=?5 AND claim_token=?6 AND attempts<?7
    RETURNING claim_token`).bind(token,now+LEASE_MS,now,req.tenant_id,req.idempotency_key,row.claim_token,MAX_ATTEMPTS)
    .first<{claim_token:string}>();
  return reclaimed?.claim_token===token?{token}:{conflict:{status:409,body:{error:{code:'in_progress',message:'retry shortly'}}}};
}
async function settleOutbound(db:NotifyDatabase,req:SendRequest,token:string,state:'sent'|'retry'|'rejected'|'uncertain',outcome:SendOutcome) {
  await db.prepare(`UPDATE notify_outbound_messages SET state=?1,response_json=?2,lease_until_ms=0,updated_at_ms=?3
    WHERE tenant_id=?4 AND idempotency_key=?5 AND claim_token=?6`)
    .bind(state,JSON.stringify(outcome),Date.now(),req.tenant_id,req.idempotency_key,token).run();
}

// --- Channel senders ---------------------------------------------------------------------
type Sent={state:'sent'|'retry'|'rejected'|'uncertain';outcome:SendOutcome};
const accepted=(channel:string,mode:string,providerMessageId?:string):Sent=>({state:'sent',outcome:{status:202,
  body:{accepted:true,channel,mode,...(providerMessageId?{provider_message_id:providerMessageId}:{})}}});
// providerStatus keeps the provider's HTTP status in the stored response, so a refusal is diagnosed from D1 alone.
const failed=(state:Sent['state'],status:number,code:string,message:string,retryAfter?:number,providerStatus?:number):Sent=>({state,outcome:{status,
  body:{error:{code,message,...(providerStatus?{provider_status:providerStatus}:{})},...(retryAfter?{retry_after_s:retryAfter}:{})}}});

async function endpointFor(db:NotifyDatabase,product:string,channel:'waha'|'meta_cloud'):Promise<string|null> {
  const row=await db.prepare(`SELECT endpoint FROM notify_inbound_endpoints WHERE product=?1 AND channel=?2 ORDER BY endpoint LIMIT 1`)
    .bind(product,channel).first<{endpoint:string}>();
  return row?.endpoint??null;
}
function plainText(req:SendRequest,tenant:TenantRow,wahaMedia:boolean):string {
  const parts:string[]=[];
  if(req.text)parts.push(req.text);
  else if(req.template)parts.push(renderTemplate(req.template.name,tenant.locale,
    (templateValues(req.template.name,req.template.params) as {values:string[]}).values));
  if(req.media&&!wahaMedia){
    if(req.media.caption&&!req.text)parts.push(req.media.caption);
    parts.push(req.media.url);
  }
  return parts.join('\n\n').slice(0,3000);
}
const fromDelivery=(r:DeliveryResult):Sent=>r.accepted?accepted('waha','text',r.providerMessageId)
  :r.retryable?failed('retry',503,'provider_unavailable','WhatsApp (WAHA) is unavailable; retry later',30)
  :failed('rejected',502,'provider_rejected','WhatsApp (WAHA) rejected the message');

async function sendWaha(env:TenantMessagesEnv,db:NotifyDatabase,tenant:TenantRow,req:SendRequest,http:typeof fetch,now:number):Promise<Sent> {
  const session=await endpointFor(db,tenant.product,'waha')??env.WAHA_SESSION;
  const waha=session?wahaInstanceFor(env,session):undefined;
  if(!waha?.baseUrl||!waha.apiKey||!session)return failed('retry',503,'channel_not_configured','WAHA is not configured',300);
  const reservation=await reserveTransport(db,env,'waha',PRODUCT.test(tenant.product)?tenant.product:'tenants',now);
  if(!reservation.allowed)return failed('retry',429,'rate_limited','WhatsApp send budget exhausted; retry later',60);
  try{
    const chatId=req.to.slice(1)+'@c.us';
    const target={baseUrl:waha.baseUrl,apiKey:waha.apiKey,session,chatId,headers:waha.headers};
    const image=env.WAHA_SEND_MEDIA==='true'&&req.media?.mime.startsWith('image/');
    if(image){
      const endpoint=new URL('/api/sendImage',httpsOrigin(waha.baseUrl)).href;
      try{
        const response=await http(endpoint,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(25000),
          headers:{'content-type':'application/json',accept:'application/json',...wahaAuthHeaders(waha)},
          body:JSON.stringify({session,chatId,file:{url:req.media!.url,mimetype:req.media!.mime},
            caption:(req.media!.caption??req.text??'').slice(0,1024)})});
        if(response.ok)return accepted('waha','media',await wahaResponseMessageId(response)??undefined);
        return response.status>=500||response.status===429||response.status===408
          ?failed('retry',503,'provider_unavailable','WhatsApp (WAHA) is unavailable; retry later',30)
          :failed('rejected',502,'provider_rejected','WhatsApp (WAHA) rejected the media');
      }catch{return failed('retry',503,'provider_unavailable','WhatsApp (WAHA) is unavailable; retry later',30);}
    }
    if(req.list){
      const endpoint=new URL('/api/sendList',httpsOrigin(waha.baseUrl)).href;
      try{
        const response=await http(endpoint,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(25000),
          headers:{'content-type':'application/json',accept:'application/json',...wahaAuthHeaders(waha)},
          body:JSON.stringify({session,chatId,message:{title:req.list.title,description:req.list.description??req.text,button:req.list.button,
            sections:req.list.sections.map(s=>({title:s.title,rows:s.rows.map(r=>({rowId:r.id,title:r.title,description:r.description??null}))}))}})});
        if(response.ok)return accepted('waha','list',await wahaResponseMessageId(response)??undefined);
        // 501 = the WAHA engine does not implement lists: a definitive refusal, the caller sends its text fallback.
        return (response.status>=500&&response.status!==501)||response.status===429||response.status===408
          ?failed('retry',503,'provider_unavailable','WhatsApp (WAHA) is unavailable; retry later',30)
          :failed('rejected',422,'list_rejected','WhatsApp (WAHA) refused the list; send it as text',undefined,response.status);
      }catch{return failed('retry',503,'provider_unavailable','WhatsApp (WAHA) is unavailable; retry later',30);}
    }
    return fromDelivery(await sendWahaText(target,plainText(req,tenant,false),http));
  }finally{await releaseTransport(db,reservation.id);}
}

function approvedTemplates(env:TenantMessagesEnv):Set<string> {
  return new Set((env.NOTIFY_META_APPROVED_TEMPLATES??'').split(',').map(s=>s.trim()).filter(Boolean));
}
async function sendMeta(env:TenantMessagesEnv,db:NotifyDatabase,tenant:TenantRow,req:SendRequest,http:typeof fetch,now:number):Promise<Sent> {
  if(req.list)return failed('rejected',422,'list_unsupported','interactive lists are sent on the WAHA channel only; send it as text');
  const phoneId=await endpointFor(db,tenant.product,'meta_cloud')??env.META_CLOUD_PHONE_NUMBER_ID;
  const token=env.META_CLOUD_ACCESS_TOKEN,version=env.META_CLOUD_API_VERSION;
  if(!token||token.length<16||!version||!/^v\d{1,3}\.\d{1,2}$/.test(version)||!phoneId||!/^\d{1,32}$/.test(phoneId))
    return failed('retry',503,'channel_not_configured','Meta Cloud API is not configured',300);
  const product=await getProduct(db,tenant.product);
  const windowMs=(productSettings(product??{settings_json:'{}'}).window_hours??24)*3600000;
  const last=await db.prepare('SELECT last_inbound_ms FROM notify_contact_windows WHERE tenant_id=?1 AND contact_hash=?2')
    .bind(tenant.tenant_id,await contactHash(env,req.to)).first<{last_inbound_ms:number}>();
  const inWindow=Boolean(last&&last.last_inbound_ms>now-windowMs);
  let payload:Record<string,unknown>,mode:string;
  if(inWindow&&(req.text||req.media)){
    if(req.media&&req.media.mime!=='application/pdf'){
      const kind=req.media.mime.startsWith('image/')?'image':'audio';
      payload={type:kind,[kind]:{link:req.media.url,...(kind==='image'&&(req.media.caption??req.text)?{caption:(req.media.caption??req.text)!.slice(0,1024)}:{})}};
      mode='media';
    }else if(req.media){
      payload={type:'document',document:{link:req.media.url,...(req.media.caption?{caption:req.media.caption}:{})}};mode='media';
    }else{payload={type:'text',text:{body:req.text,preview_url:false}};mode='text';}
  }else{
    if(!req.template)return failed('rejected',422,'template_required','outside the 24 h window a utility template is required');
    const def=UTILITY_TEMPLATES.templates[req.template.name];
    if(!approvedTemplates(env).has(`${def.name}:${tenant.locale}`))
      return failed('rejected',422,'template_not_approved',`template ${def.name}:${tenant.locale} is not approved (NOTIFY_META_APPROVED_TEMPLATES)`);
    const values=(templateValues(req.template.name,req.template.params) as {values:string[]}).values;
    payload={type:'template',template:{name:def.name,language:{code:tenant.locale},
      components:[{type:'body',parameters:values.map(text=>({type:'text',text}))}]}};
    mode='template';
  }
  let response:Response;
  try{
    response=await http(`https://graph.facebook.com/${version}/${phoneId}/messages`,{method:'POST',redirect:'manual',
      signal:AbortSignal.timeout(10000),headers:{authorization:`Bearer ${token}`,'content-type':'application/json',accept:'application/json'},
      body:JSON.stringify({messaging_product:'whatsapp',recipient_type:'individual',to:req.to.slice(1),...payload})});
  }catch{
    return failed('uncertain',502,'unknown_outcome','the provider may have accepted the message; it will not be re-sent');
  }
  let parsed:unknown=null;
  try{const text=await response.text();parsed=text.length<=8192?JSON.parse(text):null;}catch{parsed=null;}
  if(response.ok){
    const first=record(Array.isArray(record(parsed)?.messages)?(record(parsed)!.messages as unknown[])[0]:null);
    return typeof first?.id==='string'&&first.id.length<=256?accepted('meta_cloud',mode,first.id)
      :failed('uncertain',502,'unknown_outcome','the provider answer was not understood; it will not be re-sent');
  }
  const f=classifyMetaFailure(response.status,parsed);
  return f.retryable?failed('retry',503,f.code==='RATE_LIMITED'?'rate_limited':'provider_unavailable','Meta Cloud API is unavailable; retry later',60)
    :failed('rejected',502,'provider_rejected','Meta Cloud API rejected the message');
}

/** Shared by the HTTP API and the scheduler. `caller` null = internal (scheduler) call. */
export async function sendTenantMessage(env:TenantMessagesEnv,req:SendRequest,caller:Caller|null,http:typeof fetch,now=Date.now()):Promise<SendOutcome> {
  const db=env.NOTIFY_DB;
  if(!db)return {status:503,body:{error:{code:'storage_unavailable',message:'NOTIFY_DB binding is missing'}}};
  const tenant=await getTenant(db,req.tenant_id);
  if(!tenant||(caller&&!caller.products.has(tenant.product)))return {status:404,body:{error:{code:'unknown_tenant',message:'tenant not found'}}};
  if(tenant.enabled!==1)return {status:409,body:{error:{code:'tenant_disabled',message:'tenant is disabled'}}};
  const claim=await claimOutbound(db,req,await sha256Hex(canonical(req)),now);
  if('replay' in claim)return claim.replay;
  if('conflict' in claim)return claim.conflict;
  let sent:Sent;
  try{
    // Reuse the authoritative contact registry immediately before provider dispatch.
    // Ordinary replies and existing scheduler calls retain their historical contract.
    const attached=req.require_contact_channel===undefined?tenant:
      await tenantForContact(db,env,tenant.product,req.to);
    if(req.require_contact_channel!==undefined&&(!attached||attached.tenant_id!==req.tenant_id||
        attached.channel!==req.require_contact_channel||tenant.channel!==req.require_contact_channel)){
      sent=failed('rejected',409,'contact_route_changed','the recipient is not attached to this tenant and channel');
    }else{
      const current=attached??tenant;
      sent=current.channel==='meta_cloud'?await sendMeta(env,db,current,req,http,now):await sendWaha(env,db,current,req,http,now);
    }
  }catch(error){
    sent=error instanceof Error&&error.message==='CONTACT_HASH_KEY_NOT_CONFIGURED'
      ?failed('retry',503,'channel_not_configured','NOTIFY_CONTACT_HASH_KEY is not configured',300)
      :failed('retry',503,'internal_error','the message could not be sent; retry later',30);
  }
  await settleOutbound(db,req,claim.token,sent.state,sent.outcome);
  console.log(JSON.stringify({event:'notify.tenant_message',product:tenant.product,channel:tenant.channel,
    state:sent.state,to:maskPhone(req.to)}));
  return sent.outcome;
}

export async function handleTenantMessages(request:Request,env:TenantMessagesEnv,http:typeof fetch,now=Date.now()):Promise<Response> {
  if(!enabled(env))return fail(404,'not_found','tenant platform is disabled (NOTIFY_TENANTS_ENABLED)');
  if(request.method!=='POST')return fail(405,'method_not_allowed','use POST',{allow:'POST'});
  if(!env.NOTIFY_DB)return fail(503,'storage_unavailable','NOTIFY_DB binding is missing');
  const caller=authenticateCaller(request,env);
  if(!caller)return fail(401,'unauthorized','a valid caller bearer token is required');
  const raw=await readBody(request,16384);
  if(raw===null)return fail(413,'body_too_large','body exceeds 16 KiB');
  let data:unknown;
  try{data=JSON.parse(raw);}catch{return fail(400,'invalid_json','body must be JSON');}
  const parsed=parseSendRequest(data);
  if('error' in parsed)return fail(400,'invalid_request',parsed.error);
  const outcome=await sendTenantMessage(env,parsed.request,caller,http,now);
  return json(outcome.status,outcome.body,outcome.status===429||outcome.status===503?{'retry-after':'30'}:{});
}

export async function cleanupOutbound(db:NotifyDatabase,now=Date.now(),retentionMs=30*86400000) {
  await db.prepare(`DELETE FROM notify_outbound_messages WHERE created_at_ms<?1 AND state IN ('sent','rejected','uncertain','retry')`)
    .bind(now-retentionMs).run();
}
