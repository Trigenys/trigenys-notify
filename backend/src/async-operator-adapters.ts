import {createRemoteJWKSet,customFetch,decodeProtectedHeader,jwtVerify} from 'jose';
import type {OperatorDependencies,VerifiedOperator,BrokerRecord} from '../../src/core/async-operator.js';

type OidcConfig={issuer:string;audience:string;clientId:string;maxAgeSeconds?:number};
function https(value:string){
  const u=new URL(value);
  if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)throw Error('OPERATOR_CONFIG_INVALID');
  return u;
}
function stringArray(value:unknown):string[]{
  return Array.isArray(value)&&value.length<=100&&value.every(v=>typeof v==='string')?value:[];
}
const invalid=()=>Error('OPERATOR_TOKEN_INVALID');
/** Same JOSE version as Trigenys Auth, remote discovery/JWKS with cached keys,
 * exact dedicated client and audience, no acceptance of machine or ID tokens. */
export function createOperatorTokenVerifier(config:OidcConfig,http:typeof fetch=fetch):OperatorDependencies['verifyAccessToken']{
  const issuer=https(config.issuer);https(config.audience);
  if(config.issuer.endsWith('/')||config.clientId!=='trigenys-notify-ops')throw Error('OPERATOR_CONFIG_INVALID');
  const maxAge=config.maxAgeSeconds??900;
  if(!Number.isSafeInteger(maxAge)||maxAge<60||maxAge>900)throw Error('OPERATOR_CONFIG_INVALID');
  let discovery:Promise<{keys:ReturnType<typeof createRemoteJWKSet>;algorithms:string[]}>|null=null;
  async function load(){
    discovery??=(async()=>{
      const response=await http(config.issuer+'/.well-known/openid-configuration',{headers:{accept:'application/json'},redirect:'manual',signal:AbortSignal.timeout(5000)});
      if(!response.ok)throw invalid();
      const data=await response.json() as Record<string,unknown>;
      if(data.issuer!==config.issuer||typeof data.jwks_uri!=='string')throw invalid();
      const uri=https(data.jwks_uri);
      if(uri.origin!==issuer.origin)throw invalid();
      const algorithms=stringArray(data.id_token_signing_alg_values_supported).filter(a=>a==='EdDSA'||a==='RS256');
      if(!algorithms.length)throw invalid();
      const keys=createRemoteJWKSet(uri,{timeoutDuration:5000,cooldownDuration:30000,cacheMaxAge:300000,
        [customFetch]:async(url,options)=>{
          if(String(url)!==uri.href)throw invalid();
          return http(url,{...options,redirect:'manual'});
        }});
      return {keys,algorithms};
    })().catch(()=>{discovery=null;throw invalid();});
    return discovery;
  }
  return async token=>{
    try{
      if(typeof token!=='string'||token.length>8192)throw invalid();
      const h=decodeProtectedHeader(token);
      if(h.typ!=='at+jwt'||typeof h.kid!=='string'||h.kid.length>128||typeof h.alg!=='string'||!['EdDSA','RS256'].includes(h.alg))throw invalid();
      const {keys,algorithms}=await load();
      const {payload:p}=await jwtVerify(token,keys,{issuer:config.issuer,audience:config.audience,typ:'at+jwt',
        algorithms,requiredClaims:['sub','exp','iat','client_id'],maxTokenAge:maxAge,clockTolerance:5});
      if(p.app!=='trigenys-notify'||p.client_id!==config.clientId||(p.azp!==undefined&&p.azp!==config.clientId)||
        typeof p.sub!=='string'||p.sub===p.client_id||p.sub===p.azp||
        typeof p.exp!=='number'||!Number.isSafeInteger(p.exp)||p.exp*1000<=Date.now())throw invalid();
      const org=p.org as {id?:unknown}|undefined;
      if(typeof org?.id!=='string')throw invalid();
      const scopes=typeof p.scope==='string'?p.scope.split(/\s+/).filter(Boolean):stringArray(p.scope);
      if(!['openid','org','roles'].every(s=>scopes.includes(s)))throw invalid();
      const verified:VerifiedOperator={issuer:config.issuer,audiences:typeof p.aud==='string'?[p.aud]:stringArray(p.aud),
        app:'trigenys-notify',subject:p.sub,organizationId:org.id,roles:stringArray(p.roles),scopes,
        expiresAtMs:p.exp*1000,human:true};
      return verified;
    }catch{throw invalid();}
  };
}
type DlqConfig={accountId:string;queues:Readonly<Record<string,string>>};
/** Explicit staging-only allowlist. A read-only peek can miss an older record;
 * that is a safe denial, never a reason to pull/ack/purge. No metadata from caller. */
export function createDlqRecordReader(config:DlqConfig,token:string,http:typeof fetch=fetch):OperatorDependencies['readDlqRecord']{
  const allowed=['critical','transactional','bulk'].map(p=>'notify-async-'+p+'-staging-dlq');
  if(!/^[a-f0-9]{32}$/.test(config.accountId)||typeof token!=='string'||!token.trim()||
    Object.keys(config.queues).length!==3||allowed.some(n=>!Object.hasOwn(config.queues,n)||!/^[a-f0-9]{32}$/.test(config.queues[n]))||
    new Set(Object.values(config.queues)).size!==3)throw Error('OPERATOR_BROKER_CONFIG_INVALID');
  return async(queue,messageId)=>{
    if(!allowed.includes(queue)||!/^[a-f0-9]{32}$/.test(messageId))return null;
    const base='https://api.cloudflare.com/client/v4/accounts/'+config.accountId+'/queues/'+config.queues[queue];
    const queueResponse=await http(base,{headers:{authorization:'Bearer '+token,accept:'application/json'},redirect:'manual',signal:AbortSignal.timeout(10000)});
    if(!queueResponse.ok)throw Error('OPERATOR_BROKER_UNAVAILABLE');
    const actual=await queueResponse.json() as {success?:boolean;result?:{queue_name?:string}};
    if(actual.success!==true||actual.result?.queue_name!==queue)return null;
    const response=await http(base+'/messages/peek',
      {method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json'},
        body:JSON.stringify({batch_size:10}),redirect:'manual',signal:AbortSignal.timeout(10000)});
    if(!response.ok)throw Error('OPERATOR_BROKER_UNAVAILABLE');
    const b=await response.json() as {success?:boolean;result?:{messages?:unknown[]}};
    if(b.success!==true||!Array.isArray(b.result?.messages))throw Error('OPERATOR_BROKER_UNAVAILABLE');
    type Message={id?:unknown;body?:unknown;metadata?:Record<string,unknown>};
    const matches=(b.result.messages as Message[]).filter(m=>m.id===messageId);
    if(matches.length!==1)return null;
    const m=matches[0],origin=m.metadata?.['CF-sourceQueueName'];
    if(origin!==queue.slice(0,-4)||m.metadata?.['CF-Content-Type']!=='json'||
       typeof m.metadata?.['CF-sourceMessageId']!=='string'||!/^[a-f0-9]{32}$/.test(m.metadata['CF-sourceMessageId'])||
       typeof m.body!=='string'||m.body.length>2048)return null;
    let body:unknown;try{body=JSON.parse(m.body);}catch{return null;}
    const record:BrokerRecord={id:messageId,queue,sourceQueue:origin as string,body};
    return record;
  };
}
