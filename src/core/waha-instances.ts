/**
 * WAHA instance registry.
 *
 * The historical single-instance variables (WAHA_BASE_URL, WAHA_API_KEY, WAHA_SESSION,
 * WAHA_WEBHOOK_HMAC_KEY) stay the default instance, unchanged. WAHA_INSTANCES_JSON declares
 * further instances; each owns an explicit list of sessions and names the Worker secrets that
 * hold its API key and webhook HMAC key (names only, never values):
 *
 *   [{"name":"bot","base_url":"https://waha-bot.example","api_key_env":"WAHA_BOT_API_KEY",
 *     "webhook_hmac_env":"WAHA_BOT_WEBHOOK_HMAC_KEY","sessions":["benskin-bot"],
 *     "access_client_id_env":"WAHA_BOT_ACCESS_CLIENT_ID","access_client_secret_env":"WAHA_BOT_ACCESS_CLIENT_SECRET"}]
 *
 * The optional access_* names add Cloudflare Access service-token headers to every call to that
 * instance, on top of its native X-Api-Key. Declared but unresolved, the instance has no API key
 * (calls are refused as not configured) rather than calling without Access credentials.
 * A session belongs to exactly one instance: the default session and sessions already claimed
 * by an earlier entry are ignored, and an invalid document declares no extra instance (fail closed).
 */
export interface WahaInstance {
  name:string;
  isDefault:boolean;
  baseUrl?:string;
  apiKey?:string;
  hmacKey?:string;
  /** Extra request headers (Cloudflare Access service token); empty for the default instance. */
  headers:Readonly<Record<string,string>>;
  /** Sessions owned by an extra instance; empty for the default instance (it serves every other session). */
  sessions:ReadonlySet<string>;
}
type Env=object;

const NAME=/^[a-z0-9][a-z0-9-]{0,31}$/;
const SESSION=/^[-_a-zA-Z0-9]{1,48}$/;
const SECRET_NAME=/^WAHA_[A-Z0-9_]{1,59}$/;

const read=(env:Env,key:string):string|undefined=>{
  const value=(env as Record<string,unknown>)[key];
  return typeof value==='string'&&value.length>0?value:undefined;
};
const secret=(env:Env,name:unknown)=>typeof name==='string'&&SECRET_NAME.test(name)?read(env,name):undefined;

export function defaultWahaInstance(env:Env):WahaInstance {
  return {name:'default',isDefault:true,baseUrl:read(env,'WAHA_BASE_URL'),apiKey:read(env,'WAHA_API_KEY'),
    hmacKey:read(env,'WAHA_WEBHOOK_HMAC_KEY'),headers:{},sessions:new Set()};
}

export function extraWahaInstances(env:Env):WahaInstance[] {
  let raw:unknown;
  try{raw=JSON.parse(read(env,'WAHA_INSTANCES_JSON')??'[]');}catch{return [];}
  if(!Array.isArray(raw))return [];
  const claimed=new Set<string>([read(env,'WAHA_SESSION')??'']),names=new Set(['default']);
  const out:WahaInstance[]=[];
  for(const item of raw){
    if(!item||typeof item!=='object')continue;
    const c=item as Record<string,unknown>;
    if(typeof c.name!=='string'||!NAME.test(c.name)||names.has(c.name)||typeof c.base_url!=='string'||
      !/^https:\/\/[^/?#\s]+\/?$/.test(c.base_url)||!Array.isArray(c.sessions))continue;
    const sessions=new Set(c.sessions.filter((s):s is string=>typeof s==='string'&&SESSION.test(s)&&!claimed.has(s)));
    if(!sessions.size)continue;
    sessions.forEach(s=>claimed.add(s));
    names.add(c.name);
    const accessDeclared=c.access_client_id_env!==undefined||c.access_client_secret_env!==undefined;
    const id=secret(env,c.access_client_id_env),key=secret(env,c.access_client_secret_env);
    const headers:Record<string,string>=id&&key?{'CF-Access-Client-Id':id,'CF-Access-Client-Secret':key}:{};
    out.push({name:c.name,isDefault:false,baseUrl:c.base_url,
      apiKey:accessDeclared&&!(id&&key)?undefined:secret(env,c.api_key_env),
      hmacKey:secret(env,c.webhook_hmac_env),headers,sessions});
  }
  return out;
}

/** Authentication headers for every call to an instance: native WAHA key plus any Access token. */
export const wahaAuthHeaders=(i:WahaInstance):Record<string,string>=>({...i.headers,'X-Api-Key':i.apiKey??''});

/** Instance that owns a session: an extra instance that lists it, otherwise the default one. */
export function wahaInstanceFor(env:Env,session:string):WahaInstance {
  return extraWahaInstances(env).find(i=>i.sessions.has(session))??defaultWahaInstance(env);
}
