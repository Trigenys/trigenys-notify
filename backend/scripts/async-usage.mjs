import {pathToFileURL} from 'node:url';
import {readFile} from 'node:fs/promises';
import {expectedNames} from './async-broker-health.mjs';

export async function inspectUsage(config,token,http=fetch,now=Date.now()){
  const names=expectedNames(config);
  const database=config.d1_databases?.find(x=>x.binding==='NOTIFY_DB');
  if(database?.database_name!=='trigenys-notify-async-staging'||!/^[-a-f0-9]{36}$/.test(database.database_id)||
    typeof token!=='string'||!token.trim()||!Number.isSafeInteger(now))throw Error('INVALID_USAGE_CONFIG');
  const headers={Authorization:'Bearer '+token,accept:'application/json','content-type':'application/json'};
  const api='https://api.cloudflare.com/client/v4';
  async function read(path,body){
    const r=await http(api+path,{method:body?'POST':'GET',headers,redirect:'manual',signal:AbortSignal.timeout(15000),...(body?{body:JSON.stringify(body)}:{})});
    if(!r.ok)throw Error('USAGE_HTTP_ERROR');
    return r.json();
  }
  const found=new Map();
  for(let page=1;page<=100;page++){
    const b=await read('/accounts/'+config.account_id+'/queues?page='+page+'&per_page=100');
    if(!b.success||!Array.isArray(b.result))throw Error('QUEUE_LIST_UNAVAILABLE');
    for(const q of b.result)if(names.includes(q.queue_name)){
      if(!/^[a-f0-9]{32}$/.test(q.queue_id)||found.has(q.queue_name))throw Error('INVALID_QUEUE_ID');
      found.set(q.queue_name,q.queue_id);
    }
    if(found.size===names.length||b.result.length<100)break;
  }
  if(found.size!==names.length)throw Error('QUEUE_TOPOLOGY_INCOMPLETE');
  const start=new Date(now-86400000).toISOString(),end=new Date(now).toISOString();
  const filter='datetime_geq:'+JSON.stringify(start)+',datetime_lt:'+JSON.stringify(end);
  const prefix='query { viewer { accounts(filter:{accountTag:'+JSON.stringify(config.account_id)+'}) {';
  const suffix='} } }';
  const fields={
    queues:'queueMessageOperationsAdaptiveGroups(limit:100,filter:{'+filter+',queueId_in:'+JSON.stringify([...found.values()])+'}) { dimensions {queueId actionType} sum {billableOperations bytes} }',
    d1:'d1AnalyticsAdaptiveGroups(limit:10,filter:{'+filter+',databaseId:'+JSON.stringify(database.database_id)+'}) { sum {rowsRead rowsWritten readQueries writeQueries} }',
    worker:'workersInvocationsAdaptive(limit:10,filter:{'+filter+',scriptName:'+JSON.stringify(config.name)+'}) { sum {requests errors cpuTimeUs} }'
  };
  const result={start,end,sampling:'adaptive; not an invoice'};
  for(const [name,field] of Object.entries(fields)){
    const b=await read('/graphql',{query:prefix+field+suffix});
    const rows=b.data?.viewer?.accounts?.[0]?.[field.split('(')[0]];
    if(b.errors?.length||!Array.isArray(rows))throw Error('USAGE_DATA_UNAVAILABLE');
    const keys=name==='queues'?['billableOperations','bytes']:name==='d1'?['rowsRead','rowsWritten','readQueries','writeQueries']:['requests','errors','cpuTimeUs'];
    if(rows.some(row=>keys.some(k=>typeof row.sum?.[k]!=='number'||!Number.isFinite(row.sum[k])||row.sum[k]<0)))throw Error('INVALID_USAGE_DATA');
    result[name]={groups:rows.length,totals:Object.fromEntries(keys.map(k=>[k,rows.reduce((a,r)=>a+r.sum[k],0)]))};
  }
  return result;
}
async function main(){
 try{const config=JSON.parse(await readFile(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
 console.log(JSON.stringify(await inspectUsage(config,process.env.CLOUDFLARE_API_TOKEN),null,2));}
 catch{console.error('notify.usage_unavailable');process.exitCode=1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();

// Account-day adaptive counters are a conservative operator gate, not a
// subscription entitlement or real-time spending guarantee. Empty/malformed
// groups cannot prove remaining budget.
export async function inspectAccountDay(config,token,http=fetch,now=Date.now()){
 expectedNames(config);
 if(typeof token!=='string'||!token.trim()||!Number.isSafeInteger(now))throw Error('INVALID_USAGE_CONFIG');
 const day=new Date(now);day.setUTCHours(0,0,0,0);
 const start=day.toISOString(),end=new Date(now).toISOString();
 const filter='datetime_geq:'+JSON.stringify(start)+',datetime_lt:'+JSON.stringify(end);
 const fields={queues:['queueMessageOperationsAdaptiveGroups',['billableOperations']],d1:['d1AnalyticsAdaptiveGroups',['rowsRead','rowsWritten']],worker:['workersInvocationsAdaptive',['requests']]};
 const totals={};
 for(const [name,[field,keys]] of Object.entries(fields)){
  const query='query { viewer { accounts(filter:{accountTag:'+JSON.stringify(config.account_id)+'}) { '+field+'(limit:100,filter:{'+filter+'}) { sum { '+keys.join(' ')+' } } } } }';
  const r=await http('https://api.cloudflare.com/client/v4/graphql',{method:'POST',headers:{Authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json'},redirect:'manual',signal:AbortSignal.timeout(12000),body:JSON.stringify({query})});
  if(!r.ok)throw Error('USAGE_HTTP_ERROR');
  const b=await r.json(),accounts=b.data?.viewer?.accounts,rows=accounts?.[0]?.[field];
  if(b.errors?.length||accounts?.length!==1||!Array.isArray(rows)||!rows.length||rows.length>=100||rows.some(row=>keys.some(k=>!Number.isFinite(row.sum?.[k])||row.sum[k]<0)))throw Error('ACCOUNT_USAGE_UNKNOWN');
  totals[name]=Object.fromEntries(keys.map(k=>[k,rows.reduce((n,r)=>n+r.sum[k],0)]));
 }
 return {start,end,totals,sampling:'adaptive; not an invoice'};
}
export function assertTraceHeadroom(report){
 const t=report?.totals,checks=[[t?.queues?.billableOperations,4400],[t?.d1?.rowsRead,900000],[t?.d1?.rowsWritten,44000],[t?.worker?.requests,44000]];
 if(!checks.every(([n,max])=>Number.isFinite(n)&&n>=0&&n<max))throw Error('ACCOUNT_HEADROOM_GATE');
}
