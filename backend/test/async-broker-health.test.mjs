import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {expectedNames,normalizeMetrics,inspectBroker} from '../scripts/async-broker-health.mjs';
const config=JSON.parse(readFileSync(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
const names=expectedNames(config),now=1796206000000;
const ids=names.map((_,i)=>(i+1).toString(16).padStart(32,'0'));
const response=result=>Response.json({success:true,result});
test('staging topology and metrics validation fail closed',()=>{
  assert.equal(names.length,6);
  assert.throws(()=>expectedNames({...config,workers_dev:true}),/INVALID_STAGING_CONFIG/);
  assert.throws(()=>expectedNames({...config,queues:{}}),/INVALID_QUEUE_TOPOLOGY/);
  assert.throws(()=>normalizeMetrics({backlog_count:-1,backlog_bytes:0,oldest_message_timestamp_ms:0},now),/INVALID_METRICS/);
  assert.deepEqual(normalizeMetrics({backlog_count:1,backlog_bytes:141,oldest_message_timestamp_ms:0},now),{count:1,bytes:141,oldestAgeMs:null});
});
test('native queue inspection is read-only and distinguishes DLQ, age and missing metrics',async()=>{
  const calls=[];
  const http=async(url,init)=>{
    calls.push({url,method:init.method??'GET'});
    assert.equal(init.redirect,'manual');
    assert.equal(init.headers.Authorization,'Bearer fixture');
    const u=new URL(url);assert.equal(u.hostname,'api.cloudflare.com');
    if(u.searchParams.has('page'))return response(names.map((queue_name,i)=>({queue_name,queue_id:ids[i]})));
    const id=u.pathname.split('/').at(-2),i=ids.indexOf(id);
    if(i===4)return new Response(null,{status:403});
    const values=[
      {backlog_count:3,backlog_bytes:300,oldest_message_timestamp_ms:now-31000},
      {backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0},
      {backlog_count:1,backlog_bytes:100,oldest_message_timestamp_ms:0},
      {backlog_count:1,backlog_bytes:141,oldest_message_timestamp_ms:0},
      null,{backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0}];
    return response(values[i]);
  };
  const report=await inspectBroker(config,'fixture',http,now);
  assert.equal(report.queues.length,6);assert.equal(calls.length,7);
  assert.ok(calls.every(x=>x.method==='GET'));
  assert.deepEqual(report.signals.map(s=>s.code),['BROKER_BACKLOG_AGE','OLDEST_AGE_UNKNOWN','DLQ_NONEMPTY','METRICS_UNAVAILABLE']);
  assert.doesNotMatch(JSON.stringify(report),/Bearer|fixture/);
});
test('missing queue is reported rather than silently treated as empty',async()=>{
  const report=await inspectBroker(config,'fixture',async()=>response([]),now);
  assert.equal(report.signals.length,6);
  assert.ok(report.signals.every(s=>s.code==='METRICS_UNAVAILABLE'));
});

test('native observation uses response-time clock for newly enqueued messages',async()=>{
 let t=now;
 const report=await inspectBroker(config,'fixture',async url=>{
   const u=new URL(url);
   if(u.searchParams.has('page'))return response(names.map((queue_name,i)=>({queue_name,queue_id:ids[i]})));
   t=now+50;
   return response({backlog_count:1,backlog_bytes:100,oldest_message_timestamp_ms:now+25});
 },()=>t);
 assert.equal(report.queues[0].oldestAgeMs,25);
 assert.ok(!report.signals.some(x=>x.code==='OLDEST_AGE_UNKNOWN'));
});
