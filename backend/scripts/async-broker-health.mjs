import {pathToFileURL} from 'node:url';
import {readFile} from 'node:fs/promises';

const PRIORITIES=['critical','transactional','bulk'];
export const THRESHOLDS={critical:30000,transactional:120000,bulk:600000};
/** Explicit staging allowlist derived from the checked-in Wrangler config. Never mutate queues. */
export function expectedNames(config){
  const names=PRIORITIES.flatMap(p=>['notify-async-'+p+'-staging','notify-async-'+p+'-staging-dlq']);
  if(config.name!=='trigenys-notify-async-staging'||config.workers_dev!==false||config.preview_urls!==false||
    !/^[a-f0-9]{32}$/.test(config.account_id))throw Error('INVALID_STAGING_CONFIG');
  for(const p of PRIORITIES){
    const queue='notify-async-'+p+'-staging';
    if(!config.queues?.producers?.some(x=>x.queue===queue)||!config.queues?.consumers?.some(x=>x.queue===queue&&x.dead_letter_queue===queue+'-dlq'))throw Error('INVALID_QUEUE_TOPOLOGY');
  }
  return names;
}
function counter(n){return Number.isSafeInteger(n)&&n>=0;}
export function normalizeMetrics(raw,now){
  if(!raw||!counter(raw.backlog_count)||!counter(raw.backlog_bytes)||!counter(raw.oldest_message_timestamp_ms))throw Error('INVALID_METRICS');
  const age=raw.backlog_count===0?0:raw.oldest_message_timestamp_ms>0&&raw.oldest_message_timestamp_ms<=now?now-raw.oldest_message_timestamp_ms:null;
  return {count:raw.backlog_count,bytes:raw.backlog_bytes,oldestAgeMs:age};
}
export async function inspectBroker(config,token,http=fetch,clock=Date.now){
  const now=typeof clock==='function'?clock():clock;
  const readTime=typeof clock==='function'?clock:()=>clock;
  if(typeof token!=='string'||!token.trim())throw Error('CLOUDFLARE_API_TOKEN_REQUIRED');
  const names=expectedNames(config);
  const base='https://api.cloudflare.com/client/v4/accounts/'+config.account_id+'/queues';
  async function get(path){
    const r=await http(base+path,{headers:{Authorization:'Bearer '+token,accept:'application/json'},redirect:'manual',signal:AbortSignal.timeout(10000)});
    if(!r.ok)throw Error('CLOUDFLARE_HTTP_'+r.status);
    const body=await r.json();if(body.success!==true)throw Error('CLOUDFLARE_API_FAILURE');return body;
  }
  const found=new Map();
  for(let page=1;page<=100;page++){
    const body=await get('?page='+page+'&per_page=100');
    if(!Array.isArray(body.result))throw Error('INVALID_QUEUE_LIST');
    for(const q of body.result)if(names.includes(q.queue_name)){
      if(!/^[a-f0-9]{32}$/.test(q.queue_id)||found.has(q.queue_name))throw Error('INVALID_QUEUE_ID');
      found.set(q.queue_name,q.queue_id);
    }
    if(found.size===names.length||body.result.length<100)break;
  }
  const queues=await Promise.all(names.map(async name=>{
    const priority=PRIORITIES.find(p=>name.startsWith('notify-async-'+p+'-'));
    const dlq=name.endsWith('-dlq');
    try{
      if(!found.has(name))throw Error('QUEUE_NOT_FOUND');
      const body=await get('/'+found.get(name)+'/metrics');
      const metrics=normalizeMetrics(body.result,readTime());
      return {name,priority,dlq,...metrics,oldestMessageTimestampMs:metrics.count>0&&metrics.oldestAgeMs!==null?body.result.oldest_message_timestamp_ms:null};
    }catch{return {name,priority,dlq,unavailable:true};}
  }));
  const signals=[];
  for(const q of queues){
    if(q.unavailable){signals.push({queue:q.name,code:'METRICS_UNAVAILABLE'});continue;}
    if(q.dlq&&q.count>0)signals.push({queue:q.name,code:'DLQ_NONEMPTY',value:q.count});
    if(!q.dlq&&q.count>0&&q.oldestAgeMs===null)signals.push({queue:q.name,code:'OLDEST_AGE_UNKNOWN'});
    if(!q.dlq&&q.oldestAgeMs!==null&&q.oldestAgeMs>=THRESHOLDS[q.priority])signals.push({queue:q.name,code:'BROKER_BACKLOG_AGE',value:q.oldestAgeMs});
  }
  return {observedAt:now,queues,signals};
}
async function main(){
  try{
    const config=JSON.parse(await readFile(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
    const report=await inspectBroker(config,process.env.CLOUDFLARE_API_TOKEN);
    console.log(JSON.stringify(report,null,2));
    process.exitCode=report.signals.some(s=>s.code==='METRICS_UNAVAILABLE'||s.code==='OLDEST_AGE_UNKNOWN')?1:report.signals.length?2:0;
  }catch{console.error('notify.broker_metrics_unavailable');process.exitCode=1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
