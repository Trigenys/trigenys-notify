import {pathToFileURL} from 'node:url';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {expectedNames, inspectBroker, THRESHOLDS} from './async-broker-health.mjs';

const priorities=Object.keys(THRESHOLDS);
const MIN_INTERVAL=30000, MAX_INTERVAL=120000;
const databaseId='6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad';
const sql="SELECT priority,count(*) AS due,min(max(due_at_ms,publish_after_ms)) AS oldestDue FROM notify_async_jobs WHERE state='pending' AND due_at_ms<=?1 AND publish_after_ms<=?1 AND expires_at_ms>?1 GROUP BY priority";
const validCount=n=>Number.isSafeInteger(n)&&n>=0;
const CRON_PROPAGATION_MS=15*60000;
// Deliberately support only a single evenly spaced staging minute trigger.
// Unknown cron grammar or missing revision timestamps must not be interpreted
// as a healthy or stalled scheduler.
export function scheduleTiming(schedules,now){
  if(!Array.isArray(schedules)||schedules.length!==1)return null;
  const s=schedules[0];
  if(typeof s?.cron!=='string')return null;
  const cron=s.cron.trim().replace(/\s+/g,' ');
  const match=/^\*\/([1-9]\d?) \* \* \* \*$/.exec(cron);
  const minutes=cron==='* * * * *'?1:match?Number(match[1]):0;
  if(!minutes||60%minutes!==0)return null;
  const created=Date.parse(s.created_on),modified=Date.parse(s.modified_on??s.created_on);
  if(!Number.isSafeInteger(created)||!Number.isSafeInteger(modified)||created<=0||modified<created||modified>now)return null;
  return {cron,periodMs:minutes*60000,readyAt:modified+CRON_PROPAGATION_MS,revision:modified};
}

export async function sample(config,token,http=fetch,clock=Date.now){
  const readTime=typeof clock==='function'?clock:()=>clock;
  const now=readTime();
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
  const [db,broker,settings,schedules]=await Promise.all([
    read('/d1/database/'+databaseId+'/query',{sql,params:[now]}),
    inspectBroker(config,token,http,readTime),
    read('/workers/scripts/'+config.name+'/settings'),
    read('/workers/scripts/'+config.name+'/schedules')
  ]);
  const bindings=settings?.bindings;
  if(!Array.isArray(bindings)||!bindings.some(x=>x.name==='NOTIFY_DB'&&x.type==='d1'&&x.id===databaseId))throw Error('STAGING_BINDING_MISMATCH');
  const flags=bindings.filter(x=>x.name==='NOTIFY_ASYNC_STAGING_ENABLED'&&x.type==='plain_text');
  if(flags.length!==1)throw Error('STAGING_FLAG_UNKNOWN');
  const flag=flags[0].text;
  // A disabled or expired staging worker is not an incident.
  const match=typeof flag==='string'&&/^until:(\d{13})$/.exec(flag);
  if(flag!=='true'&&flag!=='false'&&!match)throw Error('STAGING_FLAG_UNKNOWN');
  const observedAt=readTime();
  if(!Number.isSafeInteger(observedAt)||observedAt<now||observedAt-now>10000)throw Error('SAMPLE_WINDOW_INVALID');
  if(!Array.isArray(schedules?.schedules))throw Error('STAGING_SCHEDULE_UNKNOWN');
  const timed=Boolean(match&&Number(match[1])>observedAt&&Number(match[1])<=now+45*60000);
  const queueActive=flag==='true'||timed;
  // A manual queue smoke has no scheduled pump. A timed activation
  // without a trigger is a configuration gap, not proof of a stuck pump.
  const pumpActive=timed&&schedules.schedules.length>0;
  const pumpTiming=pumpActive?scheduleTiming(schedules.schedules,observedAt):null;
  const activationDeadline=timed?Number(match[1]):null;
  const rows=db?.[0]?.results;
  if(db?.length!==1||db[0].success!==true||!Array.isArray(rows)||new Set(rows.map(r=>r.priority)).size!==rows.length||
    rows.some(r=>!priorities.includes(r.priority)||!validCount(r.due)||r.due===0||!validCount(r.oldestDue)||r.oldestDue>now))throw Error('D1_HEALTH_UNAVAILABLE');
  return {observedAt,eligibilityObservedAt:now,queueActive,pumpActive,pumpTiming,activationDeadline,pumpUnscheduled:timed&&!pumpActive,lanes:priorities.map(priority=>{
    const row=rows.find(x=>x.priority===priority),q=broker.queues.find(x=>x.priority===priority&&!x.dlq);
    return {priority,due:row?.due??0,oldestDue:row?.oldestDue??null,
      backlog:q&&!q.unavailable?q.count:null,oldestAgeMs:q&&!q.unavailable?q.oldestAgeMs:null,oldestBrokerAt:q&&!q.unavailable?q.oldestMessageTimestampMs??null:null};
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
    if(!first.queueActive||!second.queueActive)continue;
    const limit=THRESHOLDS[priority];
    if(a.due>0&&b.due>=a.due&&a.oldestDue===b.oldestDue&&first.eligibilityObservedAt-a.oldestDue>=limit&&a.backlog===0&&b.backlog===0){
      if(first.pumpActive&&second.pumpActive){
        const x=first.pumpTiming,y=second.pumpTiming;
        if(!x||!y||x.cron!==y.cron||x.revision!==y.revision||x.periodMs!==y.periodMs||
           first.activationDeadline!==second.activationDeadline){
          signals.push({priority,code:'OBSERVATION_INCOMPLETE'});continue;
        }
        // Wait for propagation, then allow two full nominal cron intervals
        // with eligible work. The lane age limit is not a cron heartbeat SLA.
        const eligibleSince=Math.max(a.oldestDue,x.readyAt);
        if(first.eligibilityObservedAt-eligibleSince>=Math.max(limit,2*x.periodMs))
          signals.push({priority,code:'SUSPECTED_OUTBOX_STALL',ageMs:second.eligibilityObservedAt-b.oldestDue});
      }
      else if(first.pumpUnscheduled&&second.pumpUnscheduled)signals.push({priority,code:'OUTBOX_PUMP_UNSCHEDULED',ageMs:second.eligibilityObservedAt-b.oldestDue});
    }
    // Equal oldest timestamps across observations suggest no oldest-message progress;
    // aggregate counts cannot identify a specific message or prove no consumption.
    if(a.backlog>0&&b.backlog>=a.backlog&&a.oldestAgeMs>=limit&&b.oldestAgeMs!==null&&
       Number.isSafeInteger(a.oldestBrokerAt)&&a.oldestBrokerAt>0&&a.oldestBrokerAt===b.oldestBrokerAt)
      signals.push({priority,code:'SUSPECTED_BROKER_STALL',ageMs:b.oldestAgeMs});
  }
  // An empty signal array does not certify scheduler health: absence of
  // eligible work, propagation and incomplete observations are distinct.
  const scheduler=assessScheduler(first,second,signals);
  return {observedAt:second.observedAt,elapsedMs:elapsed,queueActiveBoth:first.queueActive&&second.queueActive,pumpActiveBoth:first.pumpActive&&second.pumpActive,scheduler,signals};
}

export function assessScheduler(first,second,signals){
  if(!first.queueActive&&!second.queueActive)return {status:'inactive'};
  if(first.queueActive!==second.queueActive||first.activationDeadline!==second.activationDeadline||
     first.pumpActive!==second.pumpActive||first.pumpUnscheduled!==second.pumpUnscheduled)return {status:'configuration_changed'};
  if(signals.some(s=>s.code==='OBSERVATION_INCOMPLETE'))return {status:'observation_incomplete'};
  if(!second.pumpActive)return {status:second.pumpUnscheduled?'unscheduled':'manual_only'};
  const x=first.pumpTiming,y=second.pumpTiming;
  if(!x||!y||x.cron!==y.cron||x.revision!==y.revision||x.periodMs!==y.periodMs)return {status:'observation_incomplete'};
  if(first.eligibilityObservedAt<x.readyAt)return {status:'propagating',readyAt:x.readyAt};
  if(signals.some(s=>s.code==='SUSPECTED_OUTBOX_STALL'))return {status:'suspected_stall'};
  if(second.lanes.every(l=>l.due===0))return {status:'no_eligible_work'};
  return {status:'observing'};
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
    process.exitCode=report.signals.some(x=>x.code==='OBSERVATION_INCOMPLETE')||['observation_incomplete','configuration_changed'].includes(report.scheduler.status)?1:report.signals.length?2:0;
  }catch{console.error('notify.stall_observation_unavailable');process.exitCode=1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
