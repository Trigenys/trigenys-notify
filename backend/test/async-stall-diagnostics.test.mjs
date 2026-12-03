import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {sample,correlate} from '../scripts/async-stall-diagnostics.mjs';
import {expectedNames} from '../scripts/async-broker-health.mjs';
const config=JSON.parse(readFileSync(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
const now=1796300000000;
const lane=(priority,fields={})=>({priority,due:0,oldestDue:null,backlog:0,oldestAgeMs:0,...fields});
const snapshot=(time,critical={},active=true)=>({observedAt:time,active,lanes:[lane('critical',critical),lane('transactional'),lane('bulk')]});
test('two independent observations detect outbox stall without broker traffic',()=>{
 const x={due:3,oldestDue:now-40000};
 assert.deepEqual(correlate(snapshot(now,x),snapshot(now+30000,x)).signals,[{priority:'critical',code:'SUSPECTED_OUTBOX_STALL',ageMs:70000}]);
 assert.equal(correlate(snapshot(now,x),snapshot(now+30000,{...x,due:2})).signals.length,0);
 assert.equal(correlate(snapshot(now,x),snapshot(now+30000,x,false)).signals.length,0);
});
test('persistent broker backlog is suspected only when oldest timestamp does not advance',()=>{
 const a=snapshot(now,{backlog:5,oldestAgeMs:40000});
 assert.equal(correlate(a,snapshot(now+30000,{backlog:5,oldestAgeMs:70000})).signals[0].code,'SUSPECTED_BROKER_STALL');
 assert.equal(correlate(a,snapshot(now+30000,{backlog:5,oldestAgeMs:50000})).signals.length,0);
 assert.equal(correlate(a,snapshot(now+30000,{backlog:5,oldestAgeMs:null})).signals[0].code,'OBSERVATION_INCOMPLETE');
 assert.throws(()=>correlate(a,snapshot(now+1)),/INVALID_SAMPLE_INTERVAL/);
});
test('real API shape adapter only uses isolated SELECT and read-only metric/settings endpoints',async()=>{
 const names=expectedNames(config),ids=names.map((_,i)=>(i+1).toString(16).padStart(32,'0'));
 const calls=[];
 const response=result=>Response.json({success:true,result});
 const http=async(url,init)=>{
   const u=new URL(url);calls.push({u,init});assert.equal(u.hostname,'api.cloudflare.com');assert.equal(init.redirect,'manual');
   if(u.pathname.endsWith('/query')){
     assert.equal(init.method,'POST');const b=JSON.parse(init.body);
     assert.match(b.sql,/^SELECT /);assert.deepEqual(b.params,[now]);
     return response([{success:true,results:[{priority:'critical',due:3,oldestDue:now-40000}]}]);
   }
   assert.equal(init.method??'GET','GET');
   if(u.pathname.endsWith('/settings'))return response({bindings:[{name:'NOTIFY_DB',type:'d1',id:config.d1_databases[0].database_id},{name:'NOTIFY_ASYNC_STAGING_ENABLED',type:'plain_text',text:'true'}]});
   if(u.searchParams.has('page'))return response(names.map((queue_name,i)=>({queue_name,queue_id:ids[i]})));
   return response({backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0});
 };
 const result=await sample(config,'fixture',http,now);
 assert.equal(result.active,true);assert.equal(result.lanes[0].due,3);assert.equal(result.lanes[0].backlog,0);assert.equal(calls.length,9);
 assert.doesNotMatch(JSON.stringify(result),/fixture/);
 await assert.rejects(sample({...config,d1_databases:[{binding:'NOTIFY_DB',database_id:'production'}]},'fixture',http,now),/INVALID_STAGING_CONFIG/);
});
