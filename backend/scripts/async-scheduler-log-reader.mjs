import {reconcileTicks} from './async-scheduler-evidence.mjs';
import {pathToFileURL} from 'node:url';
import {readStagingTelemetry} from './async-staging-telemetry.mjs';
const MESSAGE='notify.async_pump_tick';
const fail=code=>{throw Error(code);};
export async function readSchedulerEvidence({token,from,to,http=fetch,now=Date.now,pageSize=100,maxPages=10}={}){
 const result=await readStagingTelemetry({kind:'scheduler',token,from,to,http,now,pageSize,maxPages});
 const records=[],versions=new Map(),requests=new Map();
 let sampled=0,unknownSampling=0;
 for(const e of result.records){
   const m=e.$metadata,w=e.$workers,s=e.source;
   if(s?.message!==MESSAGE||w.truncated!==false||typeof w.scriptVersion?.id!=='string'||!w.scriptVersion.id||
      typeof m.requestId!=='string'||!m.requestId||!s.tickId)fail('TELEMETRY_SCOPE_OR_SHAPE_INVALID');
   if(versions.has(s.tickId)&&versions.get(s.tickId)!==w.scriptVersion.id||
      requests.has(s.tickId)&&requests.get(s.tickId)!==m.requestId)fail('TELEMETRY_INVOCATION_CONFLICT');
   versions.set(s.tickId,w.scriptVersion.id);requests.set(s.tickId,m.requestId);
   if(e.sampleInterval===undefined||e.sampleInterval===null)unknownSampling++;
   else if(typeof e.sampleInterval!=='number'||!Number.isFinite(e.sampleInterval)||e.sampleInterval<1)fail('TELEMETRY_SAMPLING_INVALID');
   else if(e.sampleInterval>1)sampled++;
   records.push(s);
 }
 const report=reconcileTicks(records,{asOf:to});
 return {...report,window:{from,to},retrievedAt:now(),pages:result.pages,events:records.length,
   retrieval:result.retrieval,sampledEvents:sampled,samplingUnknownEvents:unknownSampling,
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
