import {routingDb} from './notify-db.js';
import {handleTenantRegistry} from '../../src/core/tenant-registry.js';

export const NOW=Date.parse('2026-11-16T10:00:00Z');
export const ADMIN_KEY='a'.repeat(40);
export const ELI_TOKEN='e'.repeat(40);
export const INBOUND_SECRET='s'.repeat(40);
export const OWNER='+237600000012';
export const WAHA_SESSION='eli-session';
export const META_PHONE_ID='109876543210';

export function tenantEnv(extra:Record<string,unknown>={}){
  const store=routingDb('0017');
  const env:Record<string,unknown>={
    NOTIFY_TENANTS_ENABLED:'true',NOTIFY_DB:store.db,NOTIFY_ADMIN_KEY:ADMIN_KEY,
    NOTIFY_API_CALLERS_JSON:JSON.stringify({eli:{products:['eli-commerce']},other:{products:['other-product']}}),
    NOTIFY_CALLER_ELI_TOKEN:ELI_TOKEN,NOTIFY_CALLER_OTHER_TOKEN:'o'.repeat(40),
    NOTIFY_CONTACT_HASH_KEY:'h'.repeat(40),NOTIFY_MEDIA_URL_KEY:'m'.repeat(40),
    ELI_INBOUND_SECRET:INBOUND_SECRET,ELI_JOBS_TOKEN:'j'.repeat(40),ELI_PAYMENTS_TOKEN:'p'.repeat(40),
    WAHA_BASE_URL:'https://waha.test',WAHA_API_KEY:'k'.repeat(40),
    META_CLOUD_ACCESS_TOKEN:'t'.repeat(40),META_CLOUD_API_VERSION:'v21.0',META_APP_SECRET:'x'.repeat(32),
    ...extra
  };
  return {env,...store};
}

export interface Call {url:string;init:RequestInit|undefined}
export function fakeHttp(handler?:(url:string,init:RequestInit|undefined)=>Response|Promise<Response>){
  const calls:Call[]=[];
  const http=(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=typeof input==='string'?input:input instanceof URL?input.href:input.url;
    calls.push({url,init});
    return handler?handler(url,init):new Response('{"ok":true}',{status:200,headers:{'content-type':'application/json'}});
  }) as typeof fetch;
  return {http,calls};
}

export function req(path:string,method:string,body?:unknown,headers:Record<string,string>={}){
  return new Request('https://notify.test'+path,{method,headers:{'content-type':'application/json',...headers},
    ...(body===undefined?{}:{body:typeof body==='string'?body:JSON.stringify(body)})});
}
export const asAdmin={'x-notify-admin-key':ADMIN_KEY};
export const asEli={authorization:'Bearer '+ELI_TOKEN};

export async function registry(env:Record<string,unknown>,path:string,method:string,body?:unknown,headers:Record<string,string>=asEli){
  const response=await handleTenantRegistry(req(path,method,body,headers),env as never,new URL('https://notify.test'+path).pathname);
  if(!response)throw new Error('route not handled: '+path);
  return {status:response.status,body:await response.json() as Record<string,any>};
}

export const PRODUCT={
  inbound_url:'https://eli.test/v1/inbound',inbound_secret_env:'ELI_INBOUND_SECRET',
  jobs_base_url:'https://commerce.test',jobs_token_env:'ELI_JOBS_TOKEN',
  payments_base_url:'https://payments.test',payments_token_env:'ELI_PAYMENTS_TOKEN',
  settings:{renewal:{default_plan:'monthly',plans:{monthly:{months:1,amount_xaf:5000}}}}
};

/** Product + both endpoints + tenant `acct-1` with the owner number attached. */
export async function seed(env:Record<string,unknown>,channel:'waha'|'meta_cloud'='waha'){
  await registry(env,'/v1/admin/products/eli-commerce','PUT',PRODUCT,asAdmin);
  await registry(env,`/v1/admin/endpoints/waha/${WAHA_SESSION}`,'PUT',{product:'eli-commerce'},asAdmin);
  await registry(env,`/v1/admin/endpoints/meta_cloud/${META_PHONE_ID}`,'PUT',{product:'eli-commerce'},asAdmin);
  await registry(env,'/v1/tenants/acct-1','PUT',{product:'eli-commerce',channel,notify_to:OWNER});
  await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'attach'});
}
