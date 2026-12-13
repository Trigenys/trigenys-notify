/**
 * Inbound routing: a WhatsApp message received on a registered endpoint (WAHA session or
 * Meta phone_number_id) is forwarded, signed, to the owning product's inbound URL.
 * De-duplicated on (channel, message_id) with a lease; a failed forward answers 503 so the
 * provider's own webhook retry re-delivers it. No message content is persisted.
 */
import {wahaAuthHeaders,wahaInstanceFor} from './waha-instances.js';
import type {NotifyDatabase} from './group-routing.js';
import {
  E164,equalSecret,fail,hmacHex,json,localIso,maskPhone,readBody,record,secretFrom,signContract,
  contactHash,enabled,type TenantPlatformEnv
} from './tenant-common.js';
import {productForEndpoint,tenantForContact,type ProductRow,type TenantChannel} from './tenant-registry.js';
import {normalizeActor,resolveActorPhone} from './whatsapp-staff-actions.js';
import {wahaMessageKeyId} from './waha-message-id.js';
import {httpsOrigin} from './channels.js';

export interface TenantInboundEnv extends TenantPlatformEnv {
  WAHA_BASE_URL?:string;WAHA_API_KEY?:string;
  META_APP_SECRET?:string;META_WEBHOOK_VERIFY_TOKEN?:string;
  META_CLOUD_ACCESS_TOKEN?:string;META_CLOUD_API_VERSION?:string;
  /** HMAC key of the temporary media URLs (>=32 chars). */
  NOTIFY_MEDIA_URL_KEY?:string;
  NOTIFY_MEDIA_URL_TTL_S?:string;
}
export type InboundType='text'|'image'|'audio';
/** Provider-neutral message, before tenant resolution. `media.ref` never leaves Notify. */
export interface InboundMessage {
  channel:TenantChannel;endpoint:string;messageId:string;phone:string;name?:string;
  type:InboundType;text?:string;media?:{ref:string;mime:string};receivedAtMs:number;
  /** Quoted message: `messageId` has the format of the `provider_message_id` Notify returns for an outbound send. */
  replyTo?:{messageId:string;text?:string};
  /** Choice in an interactive list: the row id the product sent and the id of the list message (WAHA only). */
  listReply?:{selectedRowId:string;stanzaId?:string};
}
const ROW_ID=/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/;
export const INBOUND_LEASE_MS=60000;
const FORWARD_TIMEOUT_MS=10000;
const MEDIA_MAX_BYTES=16*1024*1024;
const MIME=/^(image|audio)\/[a-z0-9.+-]{1,40}(?:;\s*codecs=[a-z0-9.]{1,20})?$/i;

const REPLY_TEXT_MAX=1000;
// WhatsApp MessageAssociation types HD_VIDEO_DUAL_UPLOAD (5) and HD_IMAGE_DUAL_UPLOAD (10): the HD copy of a media already sent.
const HD_CHILD=new Set<unknown>([5,10,'HD_VIDEO_DUAL_UPLOAD','HD_IMAGE_DUAL_UPLOAD']);
const mediaType=(mime:string):InboundType|null=>/^image\//i.test(mime)?'image':/^audio\//i.test(mime)?'audio':null;
export const seconds=(v:unknown,fallback:number)=>{
  const n=typeof v==='number'?v:typeof v==='string'&&/^\d{9,11}$/.test(v)?Number(v):NaN;
  return Number.isFinite(n)&&n>1e9?n*1000:fallback;
};

/** WAHA `message` event for a one-to-one chat. Only person JIDs are inbound (allowlist): groups, status, channels and unknown kinds are not. */
export async function parseWahaInbound(data:unknown,env:TenantInboundEnv,http:typeof fetch,now=Date.now()):Promise<InboundMessage|null> {
  const d=record(data),p=record(d?.payload);
  if(!d||!p||d.event!=='message'||typeof d.session!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(d.session))return null;
  if(p.fromMe===true||typeof p.from!=='string'||!/@(c\.us|s\.whatsapp\.net|lid)$/.test(p.from))return null;
  const actor=normalizeActor(p.from);
  const raw=record(record(p._data)?.message);
  const association=record(record(raw?.messageContextInfo)?.messageAssociation);
  // The HD child shares its parent's id so the (channel, message_id) claim forwards only the first copy received.
  const parentId=raw?.associatedChildMessage&&HD_CHILD.has(association?.associationType)
    ?wahaMessageKeyId(record(association?.parentMessageKey)?.id):undefined;
  const messageId=parentId??wahaMessageKeyId(p.id);
  if(!actor||!messageId)return null;
  const digits=await resolveActorPhone(env,d.session,actor,http);
  if(!digits)return null;
  const data_=record(p._data);
  const name=[data_?.notifyName,data_?.pushName].find(v=>typeof v==='string'&&v.length>0&&v.length<=100) as string|undefined;
  const body=typeof p.body==='string'?p.body.slice(0,4096):'';
  const media=record(p.media);
  let type:InboundType='text',ref:InboundMessage['media'];
  if(p.hasMedia===true&&media&&typeof media.url==='string'&&typeof media.mimetype==='string'){
    const t=mediaType(media.mimetype);
    let path:string|null=null;
    try{const u=new URL(media.url);path=u.pathname.startsWith('/api/files/')?u.pathname:null;}catch{path=null;}
    if(t&&path&&MIME.test(media.mimetype)){type=t;ref={ref:path,mime:media.mimetype.toLowerCase()};}
  }
  if(type==='text'&&!body)return null; // Unsupported media without caption (video, document, sticker).
  const quoted=record(p.replyTo);
  const quotedId=wahaMessageKeyId(quoted?.id)
    ??wahaMessageKeyId(record(record(raw?.extendedTextMessage)?.contextInfo)?.stanzaId);
  const quotedText=typeof quoted?.body==='string'&&quoted.body?quoted.body.slice(0,REPLY_TEXT_MAX):undefined;
  const list=record(raw?.listResponseMessage);
  const rowId=record(list?.singleSelectReply)?.selectedRowId;
  const listStanza=wahaMessageKeyId(record(list?.contextInfo)?.stanzaId);
  return {channel:'waha',endpoint:d.session,messageId,phone:'+'+digits,...(name?{name}:{}),type,
    ...(body?{text:body}:{}),...(ref?{media:ref}:{}),receivedAtMs:seconds(p.timestamp,now),
    ...(quotedId?{replyTo:{messageId:quotedId,...(quotedText?{text:quotedText}:{})}}:{}),
    ...(typeof rowId==='string'&&ROW_ID.test(rowId)?{listReply:{selectedRowId:rowId,...(listStanza?{stanzaId:listStanza}:{})}}:{})};
}

/** Meta Cloud API `messages` change value: one entry per message. Statuses are ignored. */
export function parseMetaInbound(data:unknown,now=Date.now()):InboundMessage[] {
  const out:InboundMessage[]=[];
  const entries=record(data)?.object==='whatsapp_business_account'?(record(data)!.entry as unknown[]):[];
  for(const entry of Array.isArray(entries)?entries:[]){
    const changes=record(entry)?.changes;
    for(const change of Array.isArray(changes)?changes:[]){
      const c=record(change),v=record(c?.value);
      if(c?.field!=='messages'||!v)continue;
      const phoneId=record(v.metadata)?.phone_number_id;
      if(typeof phoneId!=='string'||!/^\d{5,30}$/.test(phoneId))continue;
      const contacts=Array.isArray(v.contacts)?v.contacts.map(record):[];
      for(const raw of Array.isArray(v.messages)?v.messages:[]){
        const m=record(raw);
        if(!m||typeof m.id!=='string'||m.id.length>200||typeof m.from!=='string'||!/^\d{8,15}$/.test(m.from))continue;
        const phone='+'+m.from;
        if(!E164.test(phone))continue;
        const contact=contacts.find(x=>x?.wa_id===m.from);
        const n=record(contact?.profile)?.name;
        const name=typeof n==='string'&&n.length<=100?n:undefined;
        const quotedId=record(m.context)?.id;
        const base={channel:'meta_cloud' as const,endpoint:phoneId,messageId:m.id,phone,...(name?{name}:{}),receivedAtMs:seconds(m.timestamp,now),
          ...(typeof quotedId==='string'&&quotedId.length>0&&quotedId.length<=200?{replyTo:{messageId:quotedId}}:{})};
        if(m.type==='text'&&typeof record(m.text)?.body==='string'){
          out.push({...base,type:'text',text:(record(m.text)!.body as string).slice(0,4096)});continue;
        }
        if(m.type==='image'||m.type==='audio'){
          const media=record(m[m.type]);
          const id=media?.id,mime=typeof media?.mime_type==='string'?media.mime_type.toLowerCase():'';
          if(typeof id==='string'&&/^\d{1,40}$/.test(id)&&MIME.test(mime)){
            const caption=typeof media?.caption==='string'?media.caption.slice(0,4096):undefined;
            out.push({...base,type:m.type,...(caption?{text:caption}:{}),media:{ref:id,mime}});continue;
          }
        }
        // Other types (interactive, button, document...) carry no MVP payload: not forwarded.
      }
    }
  }
  return out;
}

// --- Temporary media URLs: stateless token = base64url(claims).hex(HMAC) -------------------
interface MediaClaims {c:TenantChannel;s:string;r:string;m:string;e:number}
const b64url=(s:string)=>btoa(String.fromCharCode(...new TextEncoder().encode(s)))
  .replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb64url=(s:string)=>new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0)));
function mediaKey(env:TenantInboundEnv):string {
  const key=typeof env.NOTIFY_MEDIA_URL_KEY==='string'?env.NOTIFY_MEDIA_URL_KEY.trim():'';
  return key.length>=32?key:'';
}
export async function mediaUrl(env:TenantInboundEnv,origin:string,m:InboundMessage,now=Date.now()):Promise<string|null> {
  const key=mediaKey(env);
  if(!m.media||!key)return null;
  const ttl=Math.min(Math.max(Number(env.NOTIFY_MEDIA_URL_TTL_S)||3600,60),86400);
  const claims=b64url(JSON.stringify({c:m.channel,s:m.endpoint,r:m.media.ref,m:m.media.mime,e:Math.floor(now/1000)+ttl}));
  return `${origin}/v1/media/${claims}.${await hmacHex(key,'media:v1:'+claims)}`;
}
export async function verifyMediaToken(env:TenantInboundEnv,token:string,now=Date.now()):Promise<MediaClaims|null> {
  const key=mediaKey(env),match=/^([A-Za-z0-9_-]{10,2048})\.([0-9a-f]{64})$/.exec(token);
  if(!key||!match||!equalSecret(match[2],await hmacHex(key,'media:v1:'+match[1])))return null;
  try{
    const c=JSON.parse(unb64url(match[1])) as MediaClaims;
    return typeof c.e==='number'&&c.e*1000>now&&(c.c==='waha'||c.c==='meta_cloud')&&typeof c.r==='string'&&MIME.test(c.m)?c:null;
  }catch{return null;}
}
const META_MEDIA_HOST=/(^|\.)(fbsbx\.com|fbcdn\.net|whatsapp\.net)$/;
/** GET /v1/media/{token}: streams the provider file; the provider credential never leaves Notify. */
export async function handleMedia(request:Request,env:TenantInboundEnv,token:string,http:typeof fetch,now=Date.now()):Promise<Response> {
  if(request.method!=='GET')return fail(405,'method_not_allowed','use GET',{allow:'GET'});
  const claims=await verifyMediaToken(env,token,now);
  if(!claims)return fail(404,'media_expired','the media link is invalid or expired');
  let upstream:Response;
  try{
    if(claims.c==='waha'){
      const waha=wahaInstanceFor(env,claims.s);
      if(!waha.baseUrl||!waha.apiKey||!claims.r.startsWith('/api/files/'))return fail(503,'not_configured','WAHA media access is not configured');
      upstream=await http(new URL(claims.r,httpsOrigin(waha.baseUrl)).href,{headers:wahaAuthHeaders(waha),redirect:'manual',signal:AbortSignal.timeout(15000)});
    }else{
      const token_=env.META_CLOUD_ACCESS_TOKEN,version=env.META_CLOUD_API_VERSION;
      if(!token_||!version||!/^v\d{1,3}\.\d{1,2}$/.test(version))return fail(503,'not_configured','Meta media access is not configured');
      const auth={authorization:`Bearer ${token_}`};
      const meta=await http(`https://graph.facebook.com/${version}/${claims.r}`,{headers:auth,redirect:'manual',signal:AbortSignal.timeout(10000)});
      const url=meta.ok?record(await meta.json())?.url:undefined;
      let parsed:URL|null=null;
      try{parsed=typeof url==='string'?new URL(url):null;}catch{parsed=null;}
      if(!parsed||parsed.protocol!=='https:'||!META_MEDIA_HOST.test(parsed.hostname))return fail(502,'media_unavailable','the provider did not return the media');
      upstream=await http(parsed.href,{headers:auth,redirect:'manual',signal:AbortSignal.timeout(15000)});
    }
  }catch{return fail(502,'media_unavailable','the provider did not return the media');}
  const size=Number(upstream.headers.get('content-length')||0);
  if(!upstream.ok||!upstream.body||size>MEDIA_MAX_BYTES)return fail(502,'media_unavailable','the provider did not return the media');
  return new Response(upstream.body,{status:200,headers:{'content-type':claims.m,'cache-control':'private, no-store',
    'x-content-type-options':'nosniff','content-disposition':'inline'}});
}

// --- Dedup + forward ---------------------------------------------------------------------
type Outcome='forwarded'|'duplicate'|'dropped'|'retry';
async function claim(db:NotifyDatabase,m:InboundMessage,product:string,tenantId:string|null,now:number):Promise<string|null> {
  const token=crypto.randomUUID();
  const row=await db.prepare(`INSERT INTO notify_inbound_messages(channel,message_id,product,tenant_id,state,claim_token,attempts,
      lease_until_ms,created_at_ms,updated_at_ms) VALUES(?1,?2,?3,?4,'forwarding',?5,1,?6,?7,?7)
    ON CONFLICT(channel,message_id) DO UPDATE SET state='forwarding',claim_token=excluded.claim_token,
      attempts=notify_inbound_messages.attempts+1,lease_until_ms=excluded.lease_until_ms,updated_at_ms=excluded.updated_at_ms
    WHERE notify_inbound_messages.state='failed'
      OR (notify_inbound_messages.state='forwarding' AND notify_inbound_messages.lease_until_ms<=excluded.updated_at_ms)
    RETURNING claim_token`).bind(m.channel,m.messageId,product,tenantId,token,now+INBOUND_LEASE_MS,now).first<{claim_token:string}>();
  return row?.claim_token===token?token:null;
}
async function settle(db:NotifyDatabase,m:InboundMessage,token:string,state:'forwarded'|'failed'|'dropped',now:number) {
  await db.prepare(`UPDATE notify_inbound_messages SET state=?1,lease_until_ms=0,updated_at_ms=?2
    WHERE channel=?3 AND message_id=?4 AND claim_token=?5`).bind(state,now,m.channel,m.messageId,token).run();
}

/** Contract §1 body. */
export async function inboundBody(env:TenantInboundEnv,origin:string,m:InboundMessage,tenantId:string|null,now=Date.now()) {
  const media=m.media?await mediaUrl(env,origin,m,now):null;
  // Without a media key the media cannot be exposed: degrade to text (caption) rather than leak provider URLs.
  const type=media?m.type:'text';
  return {tenant_id:tenantId,channel:m.channel,message_id:m.messageId,from:{phone:m.phone,...(m.name?{name:m.name}:{})},
    type,...(m.text!==undefined?{text:m.text}:{}),...(media?{media_url:media,media_mime:m.media!.mime}:{}),
    ...(m.replyTo?{reply_to:{message_id:m.replyTo.messageId,...(m.replyTo.text!==undefined?{text:m.replyTo.text}:{})}}:{}),
    ...(m.listReply?{list_reply:{selected_row_id:m.listReply.selectedRowId,...(m.listReply.stanzaId?{stanza_id:m.listReply.stanzaId}:{})}}:{}),
    received_at:localIso(m.receivedAtMs)};
}

export async function routeInbound(env:TenantInboundEnv,m:InboundMessage,origin:string,http:typeof fetch,now=Date.now()):Promise<Outcome> {
  const db=env.NOTIFY_DB!;
  const product=await productForEndpoint(db,m.channel,m.endpoint);
  if(!product)return 'dropped'; // Endpoint not registered: not ours to route.
  const tenant=await tenantForContact(db,env,product.product,m.phone);
  if(!tenant&&product.unattached_sender==='drop'){
    console.log(JSON.stringify({event:'notify.inbound_unattached',channel:m.channel,from:maskPhone(m.phone)}));
    return 'dropped';
  }
  const token=await claim(db,m,product.product,tenant?.tenant_id??null,now);
  if(!token)return 'duplicate';
  if(tenant&&m.channel==='meta_cloud')
    await db.prepare(`INSERT INTO notify_contact_windows(tenant_id,contact_hash,last_inbound_ms) VALUES(?1,?2,?3)
      ON CONFLICT(tenant_id,contact_hash) DO UPDATE SET last_inbound_ms=max(last_inbound_ms,excluded.last_inbound_ms)`)
      .bind(tenant.tenant_id,await contactHash(env,m.phone),Math.min(m.receivedAtMs,now)).run();
  const outcome=await forward(env,product,await inboundBody(env,origin,m,tenant?.tenant_id??null,now),m,http,now);
  await settle(db,m,token,outcome==='retry'?'failed':outcome,Date.now());
  return outcome;
}

async function forward(env:TenantInboundEnv,product:ProductRow,body:object,m:InboundMessage,http:typeof fetch,now:number):Promise<'forwarded'|'dropped'|'retry'> {
  const secret=secretFrom(env,product.inbound_secret_env);
  if(!product.inbound_url||secret.length<32){
    console.warn(JSON.stringify({event:'notify.inbound_not_configured',product:product.product}));
    return 'retry';
  }
  const raw=JSON.stringify(body),timestamp=String(Math.floor(now/1000));
  try{
    const response=await http(product.inbound_url,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      headers:{'content-type':'application/json','x-timestamp':timestamp,'x-signature':await signContract(secret,timestamp,raw),
        'x-request-id':`inbound:${m.channel}:${m.messageId}`},body:raw});
    if(response.ok)return 'forwarded';
    console.warn(JSON.stringify({event:'notify.inbound_forward_rejected',product:product.product,status:response.status}));
    return response.status>=500||response.status===408||response.status===429?'retry':'dropped';
  }catch{
    console.warn(JSON.stringify({event:'notify.inbound_forward_unavailable',product:product.product}));
    return 'retry';
  }
}

const respondOutcome=(outcomes:Outcome[])=>outcomes.includes('retry')
  ?fail(503,'forward_failed','the product did not accept the message; retry later',{'retry-after':'30'})
  :json(200,{accepted:true,forwarded:outcomes.filter(o=>o==='forwarded').length,duplicate:outcomes.filter(o=>o==='duplicate').length});

/** Signed WAHA `message` event for a one-to-one chat (the group webhook authenticated it). */
export async function handleWahaInbound(data:unknown,env:TenantInboundEnv,origin:string,http:typeof fetch,now=Date.now()):Promise<Response|null> {
  if(!enabled(env)||!env.NOTIFY_DB)return null;
  // Sessions not attached to a product keep the existing (staff) path untouched, with no extra lookup.
  const session=record(data)?.session;
  if(typeof session!=='string'||!await productForEndpoint(env.NOTIFY_DB,'waha',session))return null;
  const m=await parseWahaInbound(data,env,http,now);
  if(!m)return null;
  return respondOutcome([await routeInbound(env,m,origin,http,now)]);
}

/** GET (subscription challenge) and POST (X-Hub-Signature-256) of the Meta Cloud API webhook. */
export async function handleMetaWebhook(request:Request,env:TenantInboundEnv,http:typeof fetch,now=Date.now()):Promise<Response> {
  if(!enabled(env))return fail(404,'not_found','tenant platform is disabled (NOTIFY_TENANTS_ENABLED)');
  const url=new URL(request.url);
  if(request.method==='GET'){
    const verify=typeof env.META_WEBHOOK_VERIFY_TOKEN==='string'?env.META_WEBHOOK_VERIFY_TOKEN:'';
    const challenge=url.searchParams.get('hub.challenge')??'';
    if(url.searchParams.get('hub.mode')!=='subscribe'||verify.length<16||!equalSecret(url.searchParams.get('hub.verify_token')??'',verify)||
      !/^[A-Za-z0-9_-]{1,128}$/.test(challenge))return fail(403,'forbidden','invalid verification request');
    return new Response(challenge,{status:200,headers:{'content-type':'text/plain'}});
  }
  if(request.method!=='POST')return fail(405,'method_not_allowed','use GET or POST',{allow:'GET, POST'});
  if(!env.NOTIFY_DB)return fail(503,'storage_unavailable','NOTIFY_DB binding is missing');
  const raw=await readBody(request,262144);
  if(raw===null)return fail(413,'body_too_large','body exceeds 256 KiB');
  const secret=typeof env.META_APP_SECRET==='string'?env.META_APP_SECRET.trim():'';
  const signature=(request.headers.get('x-hub-signature-256')??'').toLowerCase();
  if(secret.length<16||!/^sha256=[0-9a-f]{64}$/.test(signature)||!equalSecret(signature,'sha256='+await hmacHex(secret,raw)))
    return fail(401,'unauthorized','X-Hub-Signature-256 is missing or invalid');
  let data:unknown;
  try{data=JSON.parse(raw);}catch{return fail(400,'invalid_json','body must be JSON');}
  const outcomes:Outcome[]=[];
  for(const m of parseMetaInbound(data,now))outcomes.push(await routeInbound(env,m,url.origin,http,now));
  return respondOutcome(outcomes);
}

export async function cleanupInbound(db:NotifyDatabase,now=Date.now(),retentionMs=7*86400000) {
  await db.prepare('DELETE FROM notify_inbound_messages WHERE created_at_ms<?1 AND state!=\'forwarding\'').bind(now-retentionMs).run();
}
