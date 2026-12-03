import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {readSchedulerEvidence} from './async-scheduler-log-reader.mjs';
const ACCOUNT='28007ba3301ed34cfeb04c2a19b68e9f',WORKER='trigenys-notify-async-staging';
const DB='6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad';
const QUEUES=['68219d148849479bbb2f5d79dc42c885','fde8a896f94843f59c24fd72f509bdeb','fa8f9ba1ae7f4d6f8283c1e93abbd2b8','71f01ea33531443ca73346577192aa60','519446e33a0843cea37b63b1c9c23db9','892d486101e24d45afccfdbdc4489560'];
const lanes=['critical','transactional','bulk'];
const check=(ok,code)=>{if(!ok)throw Error(code);};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
// One UTC calendar slot, not a continuous minute trigger. It can recur next
// year if forgotten; explicit removal is mandatory even with processing off.
export function planCronProbe(now){
 check(Number.isSafeInteger(now)&&now>0,'INVALID_CLOCK');
 const target=Math.ceil((now+16*60000)/60000)*60000,d=new Date(target);
 return {target,cron:[d.getUTCMinutes(),d.getUTCHours(),d.getUTCDate(),d.getUTCMonth()+1,'*'].join(' '),stop:target+120000};
}
export async function runCronProbe(port,{execute=false,now=Date.now,wait=sleep,onEvidence=()=>{},signal}={}){
 const baseline=await port.preflight(),plan=planCronProbe(now());
 if(!execute)return {status:'PLAN_ONLY',baseline,plan};
 let attempted=false,observed=null,error=null,cleanup=null;
 try{
  check(!signal?.aborted,'PROBE_INTERRUPTED');attempted=true;await port.install(plan.cron,baseline);
  // Measure from installation, not planning; abandon if the full propagation
  // allowance has been consumed by an unexpectedly slow setup.
  check(now()<=plan.target-15*60000,'PROPAGATION_WINDOW_LOST');
  await onEvidence({phase:'installed',plan,baseline});
  // Do not poll the control plane throughout propagation. The wait is
  // interruptible; verify the pinned scope before collecting evidence.
  await wait(Math.max(0,plan.target-now()));
  while(now()<plan.stop){
   check(!signal?.aborted,'PROBE_INTERRUPTED');
   await port.assertScope(baseline,plan.cron);
   const t=now();
   if(t>=plan.target){
    observed=await port.observe(plan.target-60000,t);
    if(observed.retrieval==='VISIBLE_RESULTS_EXHAUSTED'&&observed.ticks.some(x=>x.status==='skipped'&&x.scheduledAt===plan.target&&x.startedAt>=plan.target&&x.startedAt<=plan.stop&&x.scriptVersion===baseline.version)){
     await onEvidence({phase:'observed',observed});break;
    }
   }
   await wait(Math.min(15000,Math.max(0,plan.stop-now())));
  }
 }catch(e){error=/^[A-Z_0-9]+$/.test(e?.message??'')?e.message:'PROBE_INTERRUPTED';}
 finally{
  if(attempted)try{cleanup=await port.remove(plan.cron,baseline);}catch{cleanup={restored:false};}
 }
 const observedSkip=observed?.retrieval==='VISIBLE_RESULTS_EXHAUSTED'&&observed.ticks.some(x=>x.status==='skipped'&&x.scheduledAt===plan.target&&x.startedAt>=plan.target&&x.startedAt<=plan.stop&&x.scriptVersion===baseline.version);
 return {status:attempted&&cleanup?.restored!==true?'CLEANUP_UNVERIFIED':error?'INTERRUPTED':observedSkip?'NATIVE_SKIP_OBSERVED':'NOT_OBSERVED',plan,baseline,observed,error,cleanup};
}
export function createCronProbePort(token,{http=fetch}={}){
 check(typeof token==='string'&&token.trim(),'CLOUDFLARE_API_TOKEN_REQUIRED');
 const base='https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT,w='/workers/scripts/'+WORKER;
 async function call(path,method='GET',body){
  const r=await http(base+path,{method,redirect:'manual',signal:AbortSignal.timeout(10000),headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json'},...(body!==undefined?{body:JSON.stringify(body)}:{})});
  check(r.ok,'API_UNAVAILABLE');const x=await r.json();check(x.success===true,'API_FAILURE');return x.result;
 }
 async function scope(){
  const [s,c,u,d]=await Promise.all([call(w+'/settings'),call(w+'/schedules'),call(w+'/subdomain'),call(w+'/deployments')]);
  const expected=Object.fromEntries(lanes.map(p=>['NOTIFY_ASYNC_'+p.toUpperCase(),['queue','queue_name','notify-async-'+p+'-staging']]));
  expected.NOTIFY_DB=['d1','id',DB];
  check(Array.isArray(s.bindings)&&s.bindings.length===5&&new Set(s.bindings.map(x=>x.name)).size===5&&s.bindings.every(x=>x.name==='NOTIFY_ASYNC_STAGING_ENABLED'?x.type==='plain_text'&&x.text==='false':expected[x.name]&&x.type===expected[x.name][0]&&x[expected[x.name][1]]===expected[x.name][2])&&u.enabled===false&&u.previews_enabled===false,'SCOPE_DRIFT');
  const dep=d.deployments?.[0];check(dep?.versions?.length===1&&dep.versions[0].percentage===100&&typeof dep.id==='string'&&typeof dep.versions[0].version_id==='string'&&Array.isArray(c.schedules),'DEPLOYMENT_OR_SCHEDULE_UNKNOWN');
  return {deployment:dep.id,version:dep.versions[0].version_id,schedules:c.schedules.map(x=>x.cron)};
 }
 async function drain(){
  const q=await call('/d1/database/'+DB+'/query','POST',{sql:"SELECT count(*) AS n FROM notify_async_jobs WHERE state IN ('pending','sending')"});
  const metrics=await Promise.all(QUEUES.map(id=>call('/queues/'+id+'/metrics')));
  const counts=metrics.map(m=>m.backlog_count);
  check(q?.length===1&&q[0].success===true&&q[0].results?.[0]?.n===0&&counts.every(x=>Number.isSafeInteger(x)&&x>=0)&&counts.slice(0,3).every(x=>x===0),'DRAIN_DRIFT');
  return counts;
 }
 const sameVersion=(a,b)=>a.deployment===b.deployment&&a.version===b.version;
 return {
  preflight:async()=>{const s=await scope();check(s.schedules.length===0,'EXISTING_SCHEDULE');return {...s,counts:await drain()};},
  assertScope:async(b,cron)=>{const s=await scope();check(sameVersion(s,b)&&same(s.schedules,[cron]),'SCOPE_DRIFT');},
  install:async(cron,b)=>{const s=await scope();check(sameVersion(s,b)&&s.schedules.length===0&&same(await drain(),b.counts),'PREFLIGHT_DRIFT');await call(w+'/schedules','PUT',[{cron}]);const x=await scope();check(sameVersion(x,b)&&same(x.schedules,[cron]),'INSTALL_UNVERIFIED');},
  observe:(from,to)=>readSchedulerEvidence({token,from,to,http}),
  remove:async(cron,b)=>{const s=await scope();check(s.schedules.length===0||same(s.schedules,[cron]),'FOREIGN_SCHEDULE');if(s.schedules.length)await call(w+'/schedules','PUT',[]);const x=await scope();const counts=await drain();check(x.schedules.length===0&&sameVersion(x,b)&&same(counts,b.counts),'RESTORE_UNVERIFIED');return {restored:true,schedules:0,flag:'false',counts};}
 };
}
async function main(){
 const args=process.argv.slice(2),execute=args.includes('--execute');
 check(args.every(a=>['--execute','--budget-reviewed'].includes(a))&&new Set(args).size===args.length&&(!execute||args.includes('--budget-reviewed')),'INVALID_ARGUMENTS');
 const controller=new AbortController(),stop=()=>controller.abort();
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 try{
  const result=await runCronProbe(createCronProbePort(process.env.CLOUDFLARE_API_TOKEN),{execute,signal:controller.signal,wait:ms=>sleep(ms,undefined,{signal:controller.signal}),onEvidence:e=>console.log(JSON.stringify(e))});
  console.log(JSON.stringify(result,null,2));process.exitCode=['PLAN_ONLY','NATIVE_SKIP_OBSERVED'].includes(result.status)?0:1;
 }finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)try{await main();}catch{console.error('notify.cron_probe_unavailable');process.exitCode=1;}
