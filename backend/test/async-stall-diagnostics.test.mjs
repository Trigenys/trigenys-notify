import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {sample,correlate,scheduleTiming} from '../scripts/async-stall-diagnostics.mjs';
import {expectedNames} from '../scripts/async-broker-health.mjs';
const config=JSON.parse(readFileSync(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
const now=1796300000000;
const lane=(priority,fields={})=>({priority,due:0,oldestDue:null,backlog:0,oldestAgeMs:0,oldestBrokerAt:null,...fields});
const snapshot=(time,critical={},active=true,pump=active,unscheduled=false)=>({observedAt:time,eligibilityObservedAt:time,queueActive:active,pumpActive:pump,pumpTiming:pump?{cron:'* * * * *',periodMs:60000,readyAt:now-3600000,revision:now-4500000}:null,activationDeadline:now+600000,pumpUnscheduled:unscheduled,lanes:[lane('critical',critical),lane('transactional'),lane('bulk')]});
test('two independent observations detect outbox stall without broker traffic',()=>{
 const x={due:3,oldestDue:now-120000};
 assert.deepEqual(correlate(snapshot(now,x),snapshot(now+30000,x)).signals,[{priority:'critical',code:'SUSPECTED_OUTBOX_STALL',ageMs:150000}]);
 assert.equal(correlate(snapshot(now,x),snapshot(now+30000,{...x,due:2})).signals.length,0);
 assert.equal(correlate(snapshot(now,x),snapshot(now+30000,x,false)).signals.length,0);
});
test('persistent broker backlog is suspected only when oldest timestamp does not advance',()=>{
 const a=snapshot(now,{backlog:5,oldestAgeMs:40000,oldestBrokerAt:now-40000});
 assert.equal(correlate(a,snapshot(now+30000,{backlog:5,oldestAgeMs:70000,oldestBrokerAt:now-40000})).signals[0].code,'SUSPECTED_BROKER_STALL');
 assert.equal(correlate(a,snapshot(now+30000,{backlog:5,oldestAgeMs:50000,oldestBrokerAt:now-20000})).signals.length,0);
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
     assert.match(b.sql,/^SELECT /);assert.match(b.sql,/publish_after_ms<=\?1/);assert.match(b.sql,/min\(max\(due_at_ms,publish_after_ms\)\)/);assert.deepEqual(b.params,[now]);
     return response([{success:true,results:[{priority:'critical',due:3,oldestDue:now-40000}]}]);
   }
   assert.equal(init.method??'GET','GET');
   if(u.pathname.endsWith('/schedules'))return response({schedules:[]});
   if(u.pathname.endsWith('/settings'))return response({bindings:[{name:'NOTIFY_DB',type:'d1',id:config.d1_databases[0].database_id},{name:'NOTIFY_ASYNC_STAGING_ENABLED',type:'plain_text',text:'true'}]});
   if(u.searchParams.has('page'))return response(names.map((queue_name,i)=>({queue_name,queue_id:ids[i]})));
   return response({backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0});
 };
 const result=await sample(config,'fixture',http,now);
 assert.equal(result.queueActive,true);assert.equal(result.pumpActive,false);assert.equal(result.lanes[0].due,3);assert.equal(result.lanes[0].backlog,0);assert.equal(calls.length,10);
 assert.doesNotMatch(JSON.stringify(result),/fixture/);
 await assert.rejects(sample({...config,d1_databases:[{binding:'NOTIFY_DB',database_id:'production'}]},'fixture',http,now),/INVALID_STAGING_CONFIG/);
});

test('actual SQLite excludes deferred publication and measures eligibility from the later deadline',async()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec("CREATE TABLE notify_async_jobs(priority TEXT,state TEXT,due_at_ms INTEGER,publish_after_ms INTEGER,expires_at_ms INTEGER)");
  const insert=db.prepare("INSERT INTO notify_async_jobs VALUES(?,?,?,?,?)");
  insert.run('critical','pending',now-90000,now+10000,now+100000);
  insert.run('critical','pending',now-80000,now-1000,now+100000);
  insert.run('critical','pending',now-90000,now-90000,now-1);
  insert.run('critical','accepted',now-90000,now-90000,now+100000);
  const names=expectedNames(config);
  const http=async(url,init)=>{
    const u=new URL(url);
    const response=result=>Response.json({success:true,result});
    if(u.pathname.endsWith('/query')){
      const b=JSON.parse(init.body);
      return response([{success:true,results:db.prepare(b.sql).all({'?1':b.params[0]})}]);
    }
    if(u.pathname.endsWith('/schedules'))return response({schedules:[]});
   if(u.pathname.endsWith('/settings'))return response({bindings:[{name:'NOTIFY_DB',type:'d1',id:config.d1_databases[0].database_id},{name:'NOTIFY_ASYNC_STAGING_ENABLED',type:'plain_text',text:'true'}]});
    if(u.searchParams.has('page'))return response(names.map((queue_name,i)=>({queue_name,queue_id:(i+1).toString(16).padStart(32,'0')})));
    return response({backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0});
  };
  const a=await sample(config,'fixture',http,now);
  assert.equal(a.lanes[0].due,1);
  assert.equal(a.lanes[0].oldestDue,now-1000);
  const b=await sample(config,'fixture',http,now+30000);
  assert.equal(b.lanes[0].due,2);
  assert.equal(correlate(a,b).signals.length,0);
 }finally{db.close();}
});

test('manual queue-only mode never reports a scheduled outbox stall; missing cron is a distinct gap',()=>{
 const x={due:1,oldestDue:now-40000};
 assert.deepEqual(correlate(snapshot(now,x,true,false),snapshot(now+30000,x,true,false)).signals,[]);
 assert.deepEqual(correlate(snapshot(now,x,true,false,true),snapshot(now+30000,x,true,false,true)).signals,[{priority:'critical',code:'OUTBOX_PUMP_UNSCHEDULED',ageMs:70000}]);
 assert.deepEqual(correlate(snapshot(now,x,true,true),snapshot(now+30000,x,true,false,true)).signals,[]);
});
test('native oldest timestamp is stable despite variable response delays',()=>{
 const a=snapshot(now,{backlog:2,oldestAgeMs:41000,oldestBrokerAt:now-40000},true,false);
 const b=snapshot(now+30000,{backlog:2,oldestAgeMs:73000,oldestBrokerAt:now-40000},true,false);
 assert.deepEqual(correlate(a,b).signals,[{priority:'critical',code:'SUSPECTED_BROKER_STALL',ageMs:73000}]);
});

test('cron cadence and propagation are distinct from Critical message latency',()=>{
 const old={cron:'* * * * *',created_on:new Date(now-1800000).toISOString(),modified_on:new Date(now-1800000).toISOString()};
 const timing=scheduleTiming([old],now);
 assert.equal(timing.periodMs,60000);assert.equal(timing.readyAt,now-900000);
 assert.equal(scheduleTiming([{...old,cron:'*/5 * * * *'}],now).periodMs,300000);
 assert.equal(scheduleTiming([{...old,cron:'*/7 * * * *'}],now),null);
 assert.equal(scheduleTiming([{...old,cron:'0 12 * * *'}],now),null);
 assert.equal(scheduleTiming([{cron:'* * * * *'}],now),null);
 assert.equal(scheduleTiming([old,old],now),null);
 const x={due:1,oldestDue:now-40000};
 assert.deepEqual(correlate(snapshot(now,x),snapshot(now+30000,x)).signals,[]);
 const overdue={due:1,oldestDue:now-180000};
 const a=snapshot(now,overdue),b=snapshot(now+30000,overdue);
 assert.equal(correlate(a,b).signals[0].code,'SUSPECTED_OUTBOX_STALL');
 const recent=scheduleTiming([{...old,modified_on:new Date(now-60000).toISOString()}],now);
 assert.deepEqual(correlate({...a,pumpTiming:recent},{...b,pumpTiming:recent}).signals,[]);
 assert.deepEqual(correlate({...a,pumpTiming:null},b).signals,[{priority:'critical',code:'OBSERVATION_INCOMPLETE'}]);
 assert.deepEqual(correlate(a,{...b,activationDeadline:b.activationDeadline+1}).signals,[{priority:'critical',code:'OBSERVATION_INCOMPLETE'}]);
 assert.deepEqual(correlate({...a,pumpTiming:timing},{...b,pumpTiming:recent}).signals,[{priority:'critical',code:'OBSERVATION_INCOMPLETE'}]);
});

test('scheduler assessment separates no work, propagation, uncertainty, configuration drift and suspected stall',()=>{
 const empty=snapshot(now),later=snapshot(now+30000);
 assert.equal(correlate(empty,later).scheduler.status,'no_eligible_work');
 assert.equal(correlate(snapshot(now,{},false),snapshot(now+30000,{},false)).scheduler.status,'inactive');
 assert.equal(correlate(snapshot(now,{},true,false),snapshot(now+30000,{},true,false)).scheduler.status,'manual_only');
 assert.equal(correlate(snapshot(now,{},true,false,true),snapshot(now+30000,{},true,false,true)).scheduler.status,'unscheduled');
 assert.equal(correlate(empty,{...later,pumpTiming:null}).scheduler.status,'observation_incomplete');
 assert.equal(correlate(empty,{...later,activationDeadline:later.activationDeadline+1}).scheduler.status,'configuration_changed');
 const recent={...empty.pumpTiming,readyAt:now+60000};
 assert.equal(correlate({...empty,pumpTiming:recent},{...later,pumpTiming:recent}).scheduler.status,'propagating');
 const x={due:1,oldestDue:now-40000};
 assert.equal(correlate(snapshot(now,x),snapshot(now+30000,x)).scheduler.status,'observing');
 const overdue={due:1,oldestDue:now-180000};
 assert.equal(correlate(snapshot(now,overdue),snapshot(now+30000,overdue)).scheduler.status,'suspected_stall');
});
