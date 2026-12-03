import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRemote,validateScope,validateBindings,nativeCounts,checkDlq,readQualificationCounts} from '../scripts/async-endurance-remote.mjs';
import {expectedNames} from '../scripts/async-broker-health.mjs';
import {makeWave} from '../scripts/async-endurance.mjs';
const config=JSON.parse(readFileSync(new URL('../wrangler.async-staging.jsonc',import.meta.url),'utf8'));
const names=expectedNames(config),ids=names.map((_,i)=>(i+1).toString(16).padStart(32,'0'));
const flag='NOTIFY_ASYNC_STAGING_ENABLED';
const bindings=[{name:flag,type:'plain_text',text:'false'},{name:'NOTIFY_DB',type:'d1',id:config.d1_databases[0].database_id},...config.queues.producers.map(p=>({name:p.binding,type:'queue',queue_name:p.queue}))];
const now=1796300000000;
test('reject production, unexpected provider binding and changed DLQ baseline',()=>{
 assert.throws(()=>validateScope({...config,account_id:'0'.repeat(32)}),/WRONG_STAGING_SCOPE/);
 assert.throws(()=>validateBindings([...bindings,{name:'TELEGRAM_BOT_TOKEN',type:'secret_text'}],'false'),/BINDING_DRIFT/);
 assert.throws(()=>validateBindings(bindings,'true'),/FLAG_DRIFT/);
 const queues=names.map(name=>({name,priority:name.split('-')[2],dlq:name.endsWith('-dlq'),count:0,oldestAgeMs:0}));
 const baseline=nativeCounts({queues});
 assert.throws(()=>checkDlq({...baseline,[names[1]]:1},baseline),/DLQ_CHANGED/);
 assert.throws(()=>nativeCounts({queues:queues.slice(1)}),/METRICS_INCOMPLETE/);
});
function mock(runRows=[]){
 let current=structuredClone(bindings);const calls=[];
 const http=async(url,init)=>{
   const u=new URL(url),p=u.pathname,method=init.method??'GET';calls.push({p,method});
   const response=result=>Response.json({success:true,result});
   assert.equal(u.hostname,'api.cloudflare.com');assert.equal(init.redirect,'manual');
   if(p.endsWith('/settings')){
     if(method==='PATCH'){current=JSON.parse(await init.body.get('settings').text()).bindings;}
     return response({bindings:current});
   }
   if(p.endsWith('/deployments'))return response({deployments:[{id:'fixture-deployment',versions:[{version_id:'fixture-version',percentage:100}]}]});
   if(p.endsWith('/schedules'))return response({schedules:[]});
   if(p.endsWith('/subdomain'))return response({enabled:false,previews_enabled:false});
   if(p.endsWith('/queues'))return response(names.map((queue_name,i)=>({queue_name,queue_id:ids[i]})));
   if(p.endsWith('/metrics'))return response({backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0});
   if(p.endsWith('/query')){
     const b=JSON.parse(init.body);assert.ok(b.params.length<=100);if(current.find(b=>b.name===flag).text==='false')assert.match(b.sql,/^SELECT /);
     return response([{success:true,results:b.sql.startsWith('SELECT count')?[{n:0}]:b.sql.startsWith('SELECT event_id,priority,state,attempts,payload_hash')?runRows.filter(r=>b.params.includes(r.event_id)):[]}]);
   }
   if(p.endsWith('/messages/batch')){const b=JSON.parse(init.body);assert.equal(b.messages.length%2,0);assert.ok(b.messages.length<=24);return response({});}
   if(p.endsWith('/graphql')){
     const q=JSON.parse(init.body).query;
     const field=['queueMessageOperationsAdaptiveGroups','d1AnalyticsAdaptiveGroups','workersInvocationsAdaptive'].find(f=>q.includes(f));
     return Response.json({data:{viewer:{accounts:[{[field]:[]}]}}});
   }
   throw Error('unexpected endpoint');
 };
 return {http,calls,getFlag:()=>current.find(b=>b.name===flag).text};
}
test('read-only plan, explicit activation, bounded fixture batch, owned cleanup',async()=>{
 const m=mock(),a=createRemote(config,'fixture',{http:m.http,now:()=>now});
 const plan=await a.plan();assert.equal(plan.jobs,111);assert.ok(m.calls.every(c=>c.method==='GET'||c.p.endsWith('/graphql')||c.p.endsWith('/query')));
 await a.enable();assert.match(m.getFlag(),/^until:/);
 const refs=makeWave('a'.repeat(32),1);await a.port.seed(refs,now+900000);await a.port.publish(refs);
 assert.equal(m.calls.filter(c=>c.p.endsWith('/messages/batch')).length,3);
 const cleanup=await a.cleanup();assert.equal(cleanup.owned,18);assert.equal(cleanup.disabled,true);assert.equal(m.getFlag(),'false');
 assert.ok(!m.calls.some(c=>/purge|ack|pull/.test(c.p)));
});

test('transient missing age is resampled without hiding missing counters or DLQ drift',async()=>{
 const mk=(age,count=1,dlq=0)=>({queues:names.map((name,i)=>({name,priority:name.split('-')[2],dlq:name.endsWith('-dlq'),count:i===0?count:i===1?dlq:0,oldestAgeMs:i===0?age:0}))});
 const baseline=nativeCounts(mk(0,0)),gaps=[];let calls=0,waits=0;
 const result=await readQualificationCounts(async()=>mk(++calls===1?null:10),{baseline,wait:async ms=>{assert.equal(ms,1000);waits++;},onGap:g=>gaps.push(g)});
 assert.equal(calls,2);assert.equal(waits,1);assert.equal(gaps.length,1);assert.equal(result[names[0]],1);
 calls=0;
 await assert.rejects(readQualificationCounts(async()=>{calls++;return mk(null)},{baseline,wait:async()=>{}}),/METRICS_AGE_UNKNOWN/);
 assert.equal(calls,3);
 calls=0;
 await assert.rejects(readQualificationCounts(async()=>{calls++;return mk(null,1,1)},{baseline,wait:async()=>{}}),/DLQ_CHANGED/);
 assert.equal(calls,1);
 const bad=mk(null);bad.queues[0].unavailable=true;
 await assert.rejects(readQualificationCounts(async()=>bad,{baseline,wait:async()=>{}}),/METRICS_INCOMPLETE/);
 assert.equal(nativeCounts(mk(null),{requireAge:false})[names[0]],1);
});

test('interrupted run inspection is read-only and cannot establish qualification',async()=>{
 const runId='a'.repeat(32),refs=[...makeWave(runId,0),...makeWave(runId,1)];
 const rows=refs.map(x=>({event_id:x.eventId,priority:x.priority,state:'accepted',attempts:1,owned:1,scrubbed:1}));
 const m=mock(rows),adapter=createRemote(config,'fixture',{http:m.http,now:()=>now});
 const report=await adapter.inspectRun(runId);
 assert.equal(report.found,21);assert.equal(report.waves[0].acceptedOnceScrubbed,3);
 assert.equal(report.waves[1].acceptedOnceScrubbed,18);assert.equal(report.waves[2].found,0);
 assert.equal(report.qualification,'NOT_ESTABLISHED_BY_LEDGER');assert.equal(report.flag,'false');
 assert.ok(m.calls.every(c=>c.method==='GET'||c.method==='POST'&&c.p.endsWith('/query')));
 await assert.rejects(adapter.inspectRun('invalid'),/INVALID_WAVE/);
 const bad=mock([{...rows[0],owned:0}]);
 await assert.rejects(createRemote(config,'fixture',{http:bad.http,now:()=>now}).inspectRun(runId),/RUN_LEDGER_MISMATCH/);
});
