// Shared, bounded, read-only staging telemetry pagination.
export const ACCOUNT='28007ba3301ed34cfeb04c2a19b68e9f';
export const SERVICE='trigenys-notify-async-staging';
export const filter=(key,value)=>({key,operation:'eq',type:'string',value});
export const epoch=n=>Number.isSafeInteger(n)&&n>0;
const fail=code=>{throw Error(code);};
const kinds={
 scheduler:[filter('$metadata.message','notify.async_pump_tick')],
 consumerNative:[filter('$workers.eventType','queue'),filter('$metadata.type','cf-worker-event')],
 consumerBatch:[filter('$workers.eventType','queue'),filter('$metadata.message','notify.async_batch')]
};
export async function readStagingTelemetry({kind,version,token,from,to,http=fetch,now=Date.now,pageSize=100,maxPages=10}={}){
 const asOf=now();
 if(!Object.hasOwn(kinds,kind)||typeof token!=='string'||!token.trim()||!epoch(from)||!epoch(to)||!epoch(asOf)||from>=to||to>asOf||to-from>3600000||
    !Number.isInteger(pageSize)||pageSize<1||pageSize>100||!Number.isInteger(maxPages)||maxPages<1||maxPages>10)fail('INVALID_TELEMETRY_WINDOW');
 // Scheduler keeps its original multi-version evidence contract. Consumer
 // queries must pin the version before applying the page limit.
 if(kind==='scheduler'?version!==undefined:typeof version!=='string'||!version||version.length>128)fail('INVALID_TELEMETRY_VERSION');
 const scopedFilters=[...kinds[kind],...(kind==='scheduler'?[]:[filter('$workers.scriptVersion.id',version)])];
 const path='https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT+'/workers/observability/telemetry/query';
 const base={queryId:kind==='scheduler'?'notify-scheduler-evidence-readonly':'notify-consumer-evidence-'+kind,timeframe:{from,to},view:'events',dry:true,limit:pageSize,
   parameters:{filters:[filter('$metadata.service',SERVICE),...scopedFilters]}};
 const records=[],seen=new Set();let cursor=null,pages=0,endOfResults=false;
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
     const m=e?.$metadata,w=e?.$workers;
     if(m?.service!==SERVICE||m.account!==ACCOUNT||w?.scriptName!==SERVICE||
        typeof m.id!=='string'||!m.id||m.id.length>128||!epoch(e.timestamp)||e.timestamp<from||e.timestamp>to||
        !scopedFilters.every(f=>f.key.split('.').reduce((value,key)=>value?.[key],e)===f.value))fail('TELEMETRY_SCOPE_OR_SHAPE_INVALID');
     if(seen.has(m.id))fail('TELEMETRY_CURSOR_REPEATED');
     seen.add(m.id);records.push(e);
   }
   cursor=rows.at(-1).$metadata.id;
 }
 return {records,pages,retrieval:endOfResults?'VISIBLE_RESULTS_EXHAUSTED':'PAGE_LIMIT_REACHED'};
}
