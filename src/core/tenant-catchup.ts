/**
 * History catch-up: when a number becomes routable (attached to an enabled tenant, or its tenant is
 * re-enabled), the private messages it sent in the last 24 h are read from WAHA's history and pushed
 * through the live path (parseWahaInbound → routeInbound). Same message_id, same (channel, message_id)
 * claim, so a message already forwarded is never sent twice. Nothing is stored beyond that claim.
 * Best effort: WAHA or the product unavailable ends the run; the next trigger resumes it.
 */
import {wahaAuthHeaders,wahaInstanceFor} from './waha-instances.js';
import {contactHash,enabled,maskPhone,record} from './tenant-common.js';
import {getTenant} from './tenant-registry.js';
import {parseWahaInbound,routeInbound,seconds,type TenantInboundEnv} from './tenant-inbound.js';
import {normalizeActor,resolveActorPhone} from './whatsapp-staff-actions.js';
import {httpsOrigin} from './channels.js';

export const CATCHUP_WINDOW_MS=24*3600_000;
export const CATCHUP_MAX_MESSAGES=10;
const CATCHUP_BUDGET_MS=20_000; // waitUntil allows ~30 s; one forward may take 10 s.
const WAHA_TIMEOUT_MS=15_000;
const OVERVIEW_LIMIT=50;

export interface CatchUpTrigger {tenantId:string;phone?:string}
export interface CatchUpResult {forwarded:number;duplicate:number;dropped:number;retry:number}

async function wahaGet(env:TenantInboundEnv,session:string,path:string,params:Record<string,string>,http:typeof fetch):Promise<unknown> {
  const waha=wahaInstanceFor(env,session);
  if(!waha.baseUrl||!waha.apiKey)return null;
  try{
    const url=new URL(path,httpsOrigin(waha.baseUrl));
    for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
    const response=await http(url.href,{headers:{accept:'application/json',...wahaAuthHeaders(waha)},
      redirect:'manual',signal:AbortSignal.timeout(WAHA_TIMEOUT_MS)});
    return response.ok?await response.json():null;
  }catch{return null;}
}

/** Newest private messages received from `digits` within the window, oldest first. */
async function history(env:TenantInboundEnv,session:string,digits:string,http:typeof fetch,now:number):Promise<Record<string,unknown>[]> {
  const since=now-CATCHUP_WINDOW_MS;
  const items=await wahaGet(env,session,`/api/${session}/chats/${digits}@c.us/messages`,{limit:String(CATCHUP_MAX_MESSAGES),
    downloadMedia:'true','filter.fromMe':'false','filter.timestamp.gte':String(Math.floor(since/1000))},http);
  if(!Array.isArray(items))return [];
  // WAHA filters are not trusted: the window, the direction and the cap are enforced here.
  return items.map(record).filter((i):i is Record<string,unknown>=>!!i&&i.fromMe!==true&&seconds(i.timestamp,0)>=since)
    .sort((a,b)=>seconds(b.timestamp,0)-seconds(a.timestamp,0)).slice(0,CATCHUP_MAX_MESSAGES).reverse();
}

/** Tenant contacts with a chat active in the window. Contacts are stored hashed, so they are found from WAHA's chats. */
async function recentContacts(env:TenantInboundEnv,session:string,tenantId:string,http:typeof fetch,now:number):Promise<string[]> {
  const rows=await env.NOTIFY_DB!.prepare('SELECT contact_hash FROM notify_tenant_contacts WHERE tenant_id=?1').bind(tenantId)
    .all<{contact_hash:string}>();
  const hashes=new Set((rows.results??[]).map(r=>r.contact_hash));
  if(!hashes.size)return [];
  const chats=await wahaGet(env,session,`/api/${session}/chats/overview`,{limit:String(OVERVIEW_LIMIT)},http);
  if(!Array.isArray(chats))return [];
  const phones:string[]=[];
  for(const c of chats.map(record)){
    const id=normalizeActor(typeof c?.id==='string'?c.id:record(c?.id)?._serialized);
    if(!id||seconds(record(c?.lastMessage)?.timestamp,0)<now-CATCHUP_WINDOW_MS)continue;
    const digits=await resolveActorPhone(env,session,id,http);
    if(digits&&!phones.includes('+'+digits)&&hashes.has(await contactHash(env,'+'+digits)))phones.push('+'+digits);
  }
  return phones;
}

export async function catchUpInbound(env:TenantInboundEnv,trigger:CatchUpTrigger,origin:string,http:typeof fetch,now=Date.now()):Promise<CatchUpResult> {
  const result:CatchUpResult={forwarded:0,duplicate:0,dropped:0,retry:0};
  if(!enabled(env)||!env.NOTIFY_DB)return result;
  const tenant=await getTenant(env.NOTIFY_DB,trigger.tenantId);
  if(!tenant||tenant.enabled!==1)return result;
  // Only WAHA keeps a history: a product with Meta endpoints only has no session here, so this is a no-op.
  const sessions=await env.NOTIFY_DB.prepare(`SELECT endpoint FROM notify_inbound_endpoints WHERE channel='waha' AND product=?1`)
    .bind(tenant.product).all<{endpoint:string}>();
  const start=Date.now();
  for(const {endpoint:session} of sessions.results??[]){
    const phones=trigger.phone?[trigger.phone]:await recentContacts(env,session,tenant.tenant_id,http,now);
    for(const phone of phones){
      const digits=phone.slice(1);
      let stop=false;
      for(const item of await history(env,session,digits,http,now)){
        // The chat is this number's: `from` is set to it, which skips one LID lookup per message.
        const m=await parseWahaInbound({event:'message',session,payload:{...item,from:digits+'@c.us'}},env,http,now);
        if(!m)continue;
        const outcome=await routeInbound(env,m,origin,http,now);
        result[outcome]++;
        if(outcome==='retry'||Date.now()-start>CATCHUP_BUDGET_MS){stop=true;break;}
      }
      console.log(JSON.stringify({event:'notify.inbound_catchup',tenant_id:tenant.tenant_id,session,from:maskPhone(phone),...result}));
      if(stop)return result;
    }
  }
  return result;
}
