import {pathToFileURL} from 'node:url';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {expectedNames, inspectBroker, THRESHOLDS} from './async-broker-health.mjs';

const priorities=Object.keys(THRESHOLDS);
const MIN_INTERVAL=30000, MAX_INTERVAL=120000;
const databaseId='6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad';
const sql="SELECT priority,count(*) AS due,min(max(due_at_ms,publish_after_ms)) AS oldestDue FROM notify_async_jobs WHERE state='pending' AND due_at_ms<=?1 AND publish_after_ms<=?1 AND expires_at_ms>?1 GROUP BY priority";
const validCount=n=>Number.isSafeInteger(n)&&n>=0;

export async function sample(config,token,http=fetch,now=Date.now()){
  expectedNames(config);
  if(config.account_id!=='28007ba3301ed34cfeb04c2a19b68e9f'||
     config.d1_databases?.find(x=>x.binding==='NOTIFY_DB')?.database_id!==databaseId||
     typeof token!=='string'||!token.trim()||!Number.isSafeInteger(now)||now<=0)throw Error('INVALID_STAGING_CONFIG');
  const base='https://api.cloudflare.com/client/v4/accounts/'+config.account_id;
  const headers={Authorization:'Bearer '+token,accept:'application/json','content-type':'application/json'};
  async function read(path,body){
    const r=await http(base+path,{method:body?'POST':'GET',headers,redirect:'manual',signal:AbortSignal.timeout(10000),...(body?{body:JSON.stringify(body)}:{})});
    if(!r.ok)throw Error('HEALTH_UNAVAILABLE');
    const b=await r.json();if(b.success!==true)throw Error('HEALTH_UNAVAILABLE');return b.result;
  }
  const [db,broker,settings]=await Promise.all([
    read('/d1/database/'+databaseId+'/query',{sql,params:[now]}),
    inspectBroker(config,token,http,now),
    read('/workers/scripts/'+config.name+'/settings')
  ]);
  const bindings=settings?.bindings;
  if(!Array.isArray(bindings)||!bindings.some(x=>x.name==='NOTIFY_DB'&&x.type==='d1'&&x.id===databaseId))throw Error('STAGING_BINDING_MISMATCH');
  const flags=bindings.filter(x=>x.name==='NOTIFY_ASYNC_STAGING_ENABLED'&&x.type==='plain_text');
  if(flags.length!==1)throw Error('STAGING_FLAG_UNKNOWN');
  const flag=flags[0].text;
  // A disabled or expired staging worker is not an incident.
  const match=typeof flag==='string'&&/^until:(\d{13})$/.exec(flag);
  if(flag!=='true'&&flag!=='false'&&!match)throw Error('STAGING_FLAG_UNKNOWN');
  const active=flag==='true'||Boolean(match&&Number(match[1])>now&&Number(match[1])<=now+45*60000);
  const rows=db?.[0]?.results;
  if(db?.length!==1||db[0].success!==true||!Array.isArray(rows)||new Set(rows.map(r=>r.priority)).size!==rows.length||
    rows.some(r=>!priorities.includes(r.priority)||!validCount(r.due)||r.due===0||!validCount(r.oldestDue)||r.oldestDue>now))throw Error('D1_HEALTH_UNAVAILABLE');
  return {observedAt:now,active,lanes:priorities.map(priority=>{
    const row=rows.find(x=>x.priority===priority),q=broker.queues.find(x=>x.priority===priority&&!x.dlq);
    return {priority,due:row?.due??0,oldestDue:row?.oldestDue??null,
      backlog:q&&!q.unavailable?q.count:null,oldestAgeMs:q&&!q.unavailable?q.oldestAgeMs:null};
  }),brokerSignals:broker.signals};
}

export function correlate(first,second){
  const elapsed=second.observedAt-first.observedAt;
  if(!Number.isSafeInteger(elapsed)||elapsed<MIN_INTERVAL||elapsed>MAX_INTERVAL)throw Error('INVALID_SAMPLE_INTERVAL');
  const signals=[];
  for(const priority of priorities){
    const a=first.lanes.find(x=>x.priority===priority),b=second.lanes.find(x=>x.priority===priority);
    if(!a||!b||a.backlog===null||b.backlog===null||(a.backlog>0&&a.oldestAgeMs===null)||(b.backlog>0&&b.oldestAgeMs===null)){
      signals.push({priority,code:'OBSERVATION_INCOMPLETE'});continue;
    }
    if(!first.active||!second.active)continue;
    const limit=THRESHOLDS[priority];
    if(a.due>0&&b.due>=a.due&&a.oldestDue===b.oldestDue&&first.observedAt-a.oldestDue>=limit&&a.backlog===0&&b.backlog===0)
      signals.push({priority,code:'SUSPECTED_OUTBOX_STALL',ageMs:second.observedAt-b.oldestDue});
    // Equal oldest timestamps across observations suggest no oldest-message progress;
    // aggregate counts cannot identify a specific message or prove no consumption.
    if(a.backlog>0&&b.backlog>=a.backlog&&a.oldestAgeMs>=limit&&b.oldestAgeMs!==null&&
       first.observedAt-a.oldestAgeMs===second.observedAt-b.oldestAgeMs)
      signals.push({priority,code:'SUSPECTED_BROKER_STALL',ageMs:b.oldestAgeMs});
  }
  return {observedAt:second.observedAt,elapsedMs:elapsed,activeBoth:first.active&&second.active,signals};
}

async function main(){
  try{
    const config=JSON.parse(await readFile(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
    const token=process.env.CLOUDFLARE_API_TOKEN;
    const first=await sample(config,token);
    await sleep(MIN_INTERVAL);
    const second=await sample(config,token);
    const report=correlate(first,second);
    console.log(JSON.stringify({...report,brokerSignals:second.brokerSignals},null,2));
    process.exitCode=report.signals.some(x=>x.code==='OBSERVATION_INCOMPLETE')?1:report.signals.length?2:0;
  }catch{console.error('notify.stall_observation_unavailable');process.exitCode=1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
