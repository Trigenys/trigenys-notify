import {reconcileTicks} from './async-scheduler-evidence.mjs';
import {pathToFileURL} from 'node:url';
const ACCOUNT='28007ba3301ed34cfeb04c2a19b68e9f';
const SERVICE='trigenys-notify-async-staging',MESSAGE='notify.async_pump_tick';
const PAGE_SIZE=100,MAX_PAGES=10,MAX_WINDOW=3600000;
const epoch=n=>Number.isSafeInteger(n)&&n>0;
const filter=(key,value)=>({key,operation:'eq',type:'string',value});
const fail=code=>{throw Error(code);};
// Dry, narrowly scoped telemetry queries. A finite response or end cursor
// proves only retrieval of the visible dataset, never complete log coverage.
export async function readSchedulerEvidence({token,from,to,http=fetch,now=Date.now,pageSize=PAGE_SIZE,maxPages=MAX_PAGES}={}){
 const asOf=now();
 if(typeof token!=='string'||!token.trim()||!epoch(from)||!epoch(to)||!epoch(asOf)||from>=to||to>asOf||to-from>MAX_WINDOW||
    !Number.isInteger(pageSize)||pageSize<1||pageSize>PAGE_SIZE||!Number.isInteger(maxPages)||maxPages<1||maxPages>MAX_PAGES)fail('INVALID_TELEMETRY_WINDOW');
 const path='https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT+'/workers/observability/telemetry/query';
 const base={queryId:'notify-scheduler-evidence-readonly',timeframe:{from,to},view:'events',dry:true,limit:pageSize,
   parameters:{filters:[filter('$metadata.service',SERVICE),filter('$metadata.message',MESSAGE)]}};
 const records=[],seen=new Set(),versions=new Map(),requests=new Map();
 let cursor=null,pages=0,endOfResults=false,sampled=0,unknownSampling=0;
 while(pages<maxPages){
  const r=await http(path,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(10000),
    headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json'},
    body:JSON.stringify({...base,...(cursor?{offset:cursor,offsetDirection:'next'}:{})})});
  if(!r.ok)fail('TELEMETRY_UNAVAILABLE');
  const b=await r.json(),x=b?.result,rows=x?.events?.events;
  if(b.success!==true||x?.run?.status!=='COMPLETED'||x.run.dry!==true||x.run.accountId!==ACCOUNT||
     x.run.timeframe?.from!==from||x.run.timeframe?.to!==to||!Array.isArray(rows)||rows.length>pageSize)fail('TELEMETRY_RESPONSE_INVALID');
  pages++;
  if(!rows.length){endOfResults=true;break;}
  for(const e of rows){
   const m=e?.$metadata,w=e?.$workers,s=e?.source;
   if(m?.service!==SERVICE||m.account!==ACCOUNT||m.message!==MESSAGE||w?.scriptName!==SERVICE||s?.message!==MESSAGE||
     typeof m.id!=='string'||!m.id||m.id.length>128||!epoch(e.timestamp)||e.timestamp<from||e.timestamp>to||
     w.truncated!==false||typeof w.scriptVersion?.id!=='string'||!w.scriptVersion.id||
     typeof m.requestId!=='string'||!m.requestId||!s.tickId)fail('TELEMETRY_SCOPE_OR_SHAPE_INVALID');
   if(seen.has(m.id))fail('TELEMETRY_CURSOR_REPEATED');
   seen.add(m.id);
   if(versions.has(s.tickId)&&versions.get(s.tickId)!==w.scriptVersion.id||
      requests.has(s.tickId)&&requests.get(s.tickId)!==m.requestId)fail('TELEMETRY_INVOCATION_CONFLICT');
   versions.set(s.tickId,w.scriptVersion.id);requests.set(s.tickId,m.requestId);
   if(e.sampleInterval===undefined||e.sampleInterval===null)unknownSampling++;
   else if(typeof e.sampleInterval!=='number'||!Number.isFinite(e.sampleInterval)||e.sampleInterval<1)fail('TELEMETRY_SAMPLING_INVALID');
   else if(e.sampleInterval>1)sampled++;
   records.push(s);
  }
  cursor=rows.at(-1).$metadata.id;
  // Require an explicit empty page: a short page need not prove exhaustion.
 }
 const report=reconcileTicks(records,{asOf:to});
 return {...report,window:{from,to},retrievedAt:now(),pages,events:records.length,
   retrieval:endOfResults?'VISIBLE_RESULTS_EXHAUSTED':'PAGE_LIMIT_REACHED',
   sampledEvents:sampled,samplingUnknownEvents:unknownSampling,
   ticks:report.ticks.map(t=>({...t,scriptVersion:versions.get(t.tickId)}))};
}

async function main(){
 try{
  const to=Date.now(),minutes=Number(process.argv[2]??15);
  if(!Number.isInteger(minutes)||minutes<1||minutes>60||process.argv.length>3)fail('INVALID_TELEMETRY_WINDOW');
  const report=await readSchedulerEvidence({token:process.env.CLOUDFLARE_API_TOKEN,from:to-minutes*60000,to});
  console.log(JSON.stringify(report,null,2));
  process.exitCode=report.retrieval==='PAGE_LIMIT_REACHED'||report.ticks.some(t=>t.status.endsWith('_unobserved'))?1:report.ticks.some(t=>t.status==='failed')?2:0;
 }catch{console.error('notify.scheduler_evidence_unavailable');process.exitCode=1;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();
