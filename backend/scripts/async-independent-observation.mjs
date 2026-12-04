import {pathToFileURL} from 'node:url';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {sample,correlate} from './async-stall-diagnostics.mjs';
import {readSchedulerEvidence} from './async-scheduler-log-reader.mjs';
import {expectedNames} from './async-broker-health.mjs';
const account='28007ba3301ed34cfeb04c2a19b68e9f';
const service='trigenys-notify-async-staging';
const automationId='4f6ef3bf-a0d5-4000-b4cc-759b8659d485';
const policyId='cba658b912504012afeb282c8a10eeb2';
const count=n=>Number.isSafeInteger(n)&&n>=0;
const unavailable=()=>{throw Error('WORKER_ISSUE_OBSERVATION_UNAVAILABLE');};
// Fixed scope, independent control-plane read; never send a test notification.
export async function inspectWorkerIssues(config,token,http=fetch){
 expectedNames(config);
 if(config.account_id!==account||config.name!==service||typeof token!=='string'||!token.trim())unavailable();
 const base='https://api.cloudflare.com/client/v4/accounts/'+account+'/workers/observability/issues';
 async function get(path){
  const r=await http(base+path,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(10000),headers:{authorization:'Bearer '+token,accept:'application/json'}});
  if(!r.ok)unavailable();const b=await r.json();if(b.success!==true)unavailable();return b.result;
 }
 const [s,a]=await Promise.all([get('/summary?service='+service),get('/automations/'+automationId)]);
 const v=a?.automation;
 if(!s||!count(s.activeIssues)||!count(s.activeOccurrences)||!count(s.resolvedIssues)||
   !v||v.id!==automationId||v.scope!=='service'||v.service!==service||v.serviceType!=='workers'||
   v.ansPolicyId!==policyId||v.triggerType!=='occurrence_threshold'||v.threshold!==1||typeof v.enabled!=='boolean')unavailable();
 return {activeIssues:s.activeIssues,activeOccurrences:s.activeOccurrences,resolvedIssues:s.resolvedIssues,automationEnabled:v.enabled,
   notificationReceipt:'NOT_VERIFIED_BY_CONFIGURATION'};
}
const knownPriorities=['critical','transactional','bulk'];
const knownStall=['SUSPECTED_OUTBOX_STALL','SUSPECTED_BROKER_STALL','OUTBOX_PUMP_UNSCHEDULED'];
export function summarizeObservation({first,second,diagnostic,scheduler,issues}){
 const gaps=new Set(),incidents=new Map();
 const incident=(code,priority=null)=>incidents.set(code+':'+(priority??''),{code,...(priority?{priority}:{})});
 if(!first||!second||!diagnostic)gaps.add('STALL_OBSERVATION_UNAVAILABLE');
 if(diagnostic){
  for(const s of diagnostic.signals){
   if(s.code==='OBSERVATION_INCOMPLETE')gaps.add('STALL_OBSERVATION_INCOMPLETE');
   else if(knownStall.includes(s.code)&&knownPriorities.includes(s.priority))incident(s.code,s.priority);
  }
  if(['observation_incomplete','configuration_changed'].includes(diagnostic.scheduler.status))gaps.add('SCHEDULER_CONFIGURATION_OR_OBSERVATION_INCOMPLETE');
 }
 const inventory=[];
 for(const p of knownPriorities){
  const name='notify-async-'+p+'-staging-dlq';
  const inspect=s=>{
   if(!s)return null;
   const signals=s.brokerSignals.filter(x=>x.queue===name);
   if(signals.some(x=>x.code==='METRICS_UNAVAILABLE'))return null;
   const nonempty=signals.find(x=>x.code==='DLQ_NONEMPTY');
   return nonempty?(count(nonempty.value)?nonempty.value:null):0;
  };
  const a=inspect(first),b=inspect(second);
  inventory.push({priority:p,before:a,after:b,delta:a===null||b===null?null:b-a});
  if(a===null||b===null)gaps.add('DLQ_OBSERVATION_UNAVAILABLE');
  else if(b>a)incident('DLQ_COUNT_INCREASE',p);
 }
 for(const s of [first,second])if(s?.brokerSignals.some(x=>['METRICS_UNAVAILABLE','OLDEST_AGE_UNKNOWN'].includes(x.code)))gaps.add('BROKER_OBSERVATION_INCOMPLETE');
 let ticks=null;
 if(!scheduler)gaps.add('SCHEDULER_TELEMETRY_UNAVAILABLE');
 else{
  ticks={observed:scheduler.ticks.length,failed:0,incomplete:0,skipped:0,sampledEvents:scheduler.sampledEvents,unknownSamplingEvents:scheduler.samplingUnknownEvents,retrieval:scheduler.retrieval};
  if(scheduler.retrieval!=='VISIBLE_RESULTS_EXHAUSTED')gaps.add('SCHEDULER_TELEMETRY_CAPPED');
  for(const t of scheduler.ticks){
   if(t.status==='failed'||t.observedOutcome==='failed')ticks.failed++;
   if(t.status.endsWith('_unobserved'))ticks.incomplete++;
   if(t.status==='skipped')ticks.skipped++;
   if(t.healthUnavailable||t.brokerObservationIncomplete)gaps.add('SCHEDULED_HEALTH_OBSERVATION_INCOMPLETE');
  }
  if(ticks.failed)incident('SCHEDULED_PUMP_FAILURE_OBSERVED');
  if(ticks.incomplete)gaps.add('SCHEDULER_TICK_PAIR_INCOMPLETE');
  if(diagnostic?.pumpActiveBoth&&ticks.observed===0)gaps.add('NO_VISIBLE_TICKS_WHILE_PUMP_ACTIVE');
 }
 if(!issues)gaps.add('WORKER_ISSUE_OBSERVATION_UNAVAILABLE');
 else{
  if(!issues.automationEnabled)gaps.add('WORKER_ISSUE_AUTOMATION_DISABLED');
  if(issues.activeIssues>0)incident('WORKER_ISSUE_ACTIVE');
 }
 return {schema:1,scope:'ISOLATED_STAGING_READ_ONLY',status:gaps.size?'OBSERVATION_INCOMPLETE':incidents.size?'INCIDENT_OBSERVED':
   diagnostic?.scheduler.status==='inactive'?'INACTIVE_NO_NEW_SIGNAL':'NO_NEW_SIGNAL_OBSERVED',
   schedulerStatus:diagnostic?.scheduler.status??'unavailable',observedAt:second?.observedAt??null,
   incidents:[...incidents.values()],gaps:[...gaps],dlqInventory:inventory,ticks,workerIssues:issues??null,
   coverage:'NOT_ESTABLISHED',alertDelivery:'NOT_ESTABLISHED',resolution:'NOT_INFERRED_FROM_ABSENCE'};
}
export async function observeOnce({config,token,http=fetch,clock=Date.now,wait=sleep}){
 expectedNames(config);
 if(config.account_id!==account||config.name!==service||config.d1_databases?.find(x=>x.binding==='NOTIFY_DB')?.database_id!=='6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad'||typeof token!=='string'||!token.trim())throw Error('INVALID_STAGING_CONFIG');
 let first=null,second=null,diagnostic=null,scheduler=null,issues=null;
 try{first=await sample(config,token,http,clock);await wait(30000);second=await sample(config,token,http,clock);diagnostic=correlate(first,second);}catch{/* explicit gap below */}
 const to=clock();
 const r=await Promise.allSettled([readSchedulerEvidence({token,from:to-15*60000,to,http,now:clock}),inspectWorkerIssues(config,token,http)]);
 if(r[0].status==='fulfilled')scheduler=r[0].value;
 if(r[1].status==='fulfilled')issues=r[1].value;
 return summarizeObservation({first,second,diagnostic,scheduler,issues});
}
async function main(){
 try{
  if(process.argv.length!==2)throw Error('INVALID_ARGUMENTS');
  const config=JSON.parse(await readFile(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
  const r=await observeOnce({config,token:process.env.CLOUDFLARE_API_TOKEN});
  console.log(JSON.stringify(r,null,2));
  process.exitCode=r.gaps.length?1:r.incidents.length?2:0;
 }catch{console.error('notify.independent_observation_unavailable');process.exitCode=1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
