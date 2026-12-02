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
