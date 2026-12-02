import type {NotifyDatabase,NotifyStatement} from '../../src/core/group-routing.js';
import {operatorReplay,type OperatorPolicy,type OperatorAction} from '../../src/core/async-operator.js';
import type {ReplayRequest} from '../../src/core/async-dlq-replay.js';
import {createOperatorTokenVerifier,createDlqRecordReader} from './async-operator-adapters.js';

export const STAGING_ACCOUNT='28007ba3301ed34cfeb04c2a19b68e9f';
export const STAGING_DATABASE='6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad';
const queues={
  'notify-async-critical-staging-dlq':'71f01ea33531443ca73346577192aa60',
  'notify-async-transactional-staging-dlq':'519446e33a0843cea37b63b1c9c23db9',
  'notify-async-bulk-staging-dlq':'892d486101e24d45afccfdbdc4489560'
};
type Statement={sql:string;params:(string|number|null)[]};
type Result={success?:boolean;results?:unknown[]};
/** REST adapter fixed to isolated staging D1. Only the server-side service
 * creates SQL statements; no arbitrary queries accepted from the command input. */
export function stagingOperatorDatabase(token:string,http:typeof fetch=fetch):NotifyDatabase{
  if(typeof token!=='string'||!token.trim())throw Error('OPERATOR_CREDENTIAL_REQUIRED');
  const url='https://api.cloudflare.com/client/v4/accounts/'+STAGING_ACCOUNT+'/d1/database/'+STAGING_DATABASE+'/query';
  const own=new WeakMap<NotifyStatement,Statement>();
  async function execute(statements:Statement[]){
    if(!statements.length||statements.length>10||statements.some(s=>s.params.length>100))throw Error('OPERATOR_DB_INVALID_BATCH');
    const response=await http(url,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({batch:statements}),redirect:'manual',signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw Error('OPERATOR_DB_UNAVAILABLE');
    const b=await response.json() as {success?:boolean;result?:Result[]};
    if(b.success!==true||!Array.isArray(b.result)||b.result.length!==statements.length||
      b.result.some(r=>r.success!==true||!Array.isArray(r.results)))throw Error('OPERATOR_DB_UNAVAILABLE');
    return b.result;
  }
  return {
    prepare(sql){return {bind(...params){
      const data={sql,params};
      const statement:NotifyStatement={
        async run(){return (await execute([data]))[0];},
        async first<T>(){return ((await execute([data]))[0].results?.[0]??null) as T|null;},
        async all<T>(){return {results:(await execute([data]))[0].results as T[]};}
      };
      own.set(statement,data);return statement;
    }};},
    async batch(statements){
      const data=statements.map(s=>{const item=own.get(s);if(!item)throw Error('OPERATOR_DB_FOREIGN_STATEMENT');return item;});
      return execute(data);
    }
  };
}
export interface StagingOperatorConfig {
  policy:OperatorPolicy;
  /** Existing privileged Cloudflare operator environment, not browser input. */
  cloudflareToken:string;
}
export function createStagingOperatorService(config:StagingOperatorConfig,http:typeof fetch=fetch){
  const p=config.policy;
  if(!p||p.enabled!==true||p.app!=='trigenys-notify'||!Array.isArray(p.grants)||p.grants.length>100||
    p.grants.some(g=>!g||typeof g.subject!=='string'||typeof g.organizationId!=='string'||
      !/^[a-z][a-z0-9-]{1,48}$/.test(g.project)||g.channel!=='telegram'||
      !Array.isArray(g.actions)||!g.actions.length||g.actions.some((a:unknown)=>a!=='inspect'&&a!=='rearm')))
    throw Error('OPERATOR_CONFIG_INVALID');
  // Copy trusted grants before handling any operation; no request-controlled grant mutation.
  const policy:OperatorPolicy=JSON.parse(JSON.stringify(p)) as OperatorPolicy;
  const db=stagingOperatorDatabase(config.cloudflareToken,http);
  const deps={
    verifyAccessToken:createOperatorTokenVerifier({issuer:policy.issuer,audience:policy.audience,clientId:'trigenys-notify-ops'},http),
    readDlqRecord:createDlqRecordReader({accountId:STAGING_ACCOUNT,queues},config.cloudflareToken,http)
  };
  return (accessToken:string,action:OperatorAction,input:ReplayRequest)=>operatorReplay(db,policy,deps,accessToken,action,input);
}
