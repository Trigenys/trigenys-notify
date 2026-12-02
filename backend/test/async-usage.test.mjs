import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {expectedNames} from '../scripts/async-broker-health.mjs';
import {inspectUsage} from '../scripts/async-usage.mjs';
const config=JSON.parse(readFileSync(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
const names=expectedNames(config);
const ids=names.map((queue_name,i)=>({queue_name,queue_id:(i+1).toString(16).padStart(32,'0')}));
const now=1796211382930;
function mock(fail=false){
 const calls=[];
 const http=async(url,init)=>{
  calls.push({url,method:init.method});
  assert.equal(init.redirect,'manual');assert.equal(init.headers.Authorization,'Bearer fixture');
  if(init.method==='GET')return Response.json({success:true,result:ids});
  const {query}=JSON.parse(init.body);
  const node=query.includes('queueMessageOperationsAdaptiveGroups')?'queueMessageOperationsAdaptiveGroups':query.includes('d1AnalyticsAdaptiveGroups')?'d1AnalyticsAdaptiveGroups':'workersInvocationsAdaptive';
  if(fail)return Response.json({data:null,errors:[{message:'forbidden'}]});
  const sum=node==='queueMessageOperationsAdaptiveGroups'?{billableOperations:2,bytes:100}:node==='d1AnalyticsAdaptiveGroups'?{rowsRead:10,rowsWritten:2,readQueries:1,writeQueries:1}:{requests:1,errors:0,cpuTimeUs:500};
  return Response.json({data:{viewer:{accounts:[{[node]:[{sum}]}]}}});
 };
 return {http,calls};
}
test('usage query scopes to staging and returns aggregate usage without invoice claims',async()=>{
 const {http,calls}=mock();
 const usage=await inspectUsage(config,'fixture',http,now);
 assert.equal(usage.queues.totals.billableOperations,2);
 assert.equal(usage.d1.totals.rowsRead,10);
 assert.equal(usage.worker.totals.cpuTimeUs,500);
 assert.equal(calls.length,4);
 assert.doesNotMatch(JSON.stringify(usage),/Bearer|fixture/);
});
test('partial or missing analytics cannot be misreported as zero',async()=>{
 const {http}=mock(true);
 await assert.rejects(inspectUsage(config,'fixture',http,now),/USAGE_DATA_UNAVAILABLE/);
 await assert.rejects(inspectUsage({...config,name:'other-worker'},'fixture',http,now),/INVALID_STAGING_CONFIG/);
});
