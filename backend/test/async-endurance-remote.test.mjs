import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {createRemote,validateScope,validateBindings,nativeCounts,checkDlq,readQualificationCounts} from '../scripts/async-endurance-remote.mjs';
import {expectedNames} from '../scripts/async-broker-health.mjs';
import {makeWave} from '../scripts/async-endurance.mjs';
import {makeTrace} from '../scripts/async-open-trace.mjs';
import {assertTraceHeadroom} from '../scripts/async-usage.mjs';
import {build} from 'esbuild';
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

const traceId='b'.repeat(32);
const traceRows=makeTrace(traceId,2);
const bundle=await build({entryPoints:[fileURLToPath(new URL('../../src/core/async-outbox.ts',import.meta.url))],bundle:true,format:'esm',platform:'neutral',write:false});
const {publishDue}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
function traceMock({wrongPin=false,highUsage=false,lostSeed=false,wrongDlq=false,drift=false}={}){
 let current=structuredClone(bindings),dep='fixture-deployment';const calls=[],ledger=[],sent=[],selectionStatements=[];
 const response=result=>Response.json({success:true,result});
 const http=async(url,init)=>{
   const u=new URL(url),p=u.pathname,method=init.method??'GET';calls.push({p,method});
   const qid=ids.find(id=>p.endsWith('/queues/'+id));
   if(p.endsWith('/settings')){
     if(method==='PATCH')current=JSON.parse(await init.body.get('settings').text()).bindings;
     return response({bindings:current});
   }
   if(p.endsWith('/deployments'))return response({deployments:[{id:dep,versions:[{version_id:'fixture-version',percentage:100}]}]});
   if(p.endsWith('/schedules'))return response({schedules:[]});
   if(p.endsWith('/subdomain'))return response({enabled:false,previews_enabled:false});
   if(p.endsWith('/queues'))return response(names.map((queue_name,i)=>({queue_name,queue_id:ids[i]})));
   if(qid){const queue_name=names[ids.indexOf(qid)],policy=config.queues.consumers.find(c=>c.queue===queue_name);
     return response({queue_name,settings:{delivery_paused:false,delivery_delay:0},producers:[{script:config.name}],consumers:[{script:config.name,dead_letter_queue:policy.dead_letter_queue,settings:{max_concurrency:policy.max_concurrency,max_retries:policy.max_retries}}]});}
   if(p.endsWith('/metrics'))return response({backlog_count:wrongDlq&&p.includes(ids[names.indexOf('notify-async-bulk-staging-dlq')])?1:0,backlog_bytes:0,oldest_message_timestamp_ms:0});
   if(p.endsWith('/graphql')){
     const q=JSON.parse(init.body).query;
     const field=['queueMessageOperationsAdaptiveGroups','d1AnalyticsAdaptiveGroups','workersInvocationsAdaptive'].find(f=>q.includes(f));
     const sum=field.startsWith('queue')?{billableOperations:highUsage?4400:20,bytes:0}:field.startsWith('d1')?{rowsRead:20,rowsWritten:20,readQueries:1,writeQueries:1}:{requests:20,errors:0,cpuTimeUs:0};
     return Response.json({data:{viewer:{accounts:[{[field]:[{sum}]}]}}});
   }
   if(p.endsWith('/query')){
     const {sql,params}=JSON.parse(init.body);assert.ok(params.length<=100);
     if(current.find(b=>b.name===flag).text==='false')assert.match(sql,/^SELECT /);
     let result=[];
     if(sql.startsWith('SELECT count'))result=[{n:ledger.filter(r=>['pending','sending'].includes(r.state)).length}];
     else if(sql.startsWith('INSERT INTO notify_async_jobs')){
       for(let i=0;i<params.length;i+=8){const [project,event_id,payload_hash,created_at_ms,expires_at_ms]=params.slice(i,i+8);
         ledger.push({project,event_id,channel:'telegram',priority:'bulk',owned:Number(event_id===payload_hash),created_at_ms,expires_at_ms,updated_at_ms:created_at_ms,state:'pending',attempts:0,scrubbed:0,publishCleared:1,tokenCleared:1,delivery_deadline_ms:null});}
       if(lostSeed)throw Error('lost response');
     }else if(sql.startsWith('UPDATE notify_async_jobs SET publish_token=?3')){
       selectionStatements.push({sql,params:structuredClone(params)});
       assert.match(sql,/candidate.channel='telegram'/);assert.match(sql,/json_each\(\?5\)/);
       const scope=JSON.parse(params[4]);assert.ok(scope.every(s=>traceRows.flat().some(r=>s===r.project+':'+r.eventId)));
       const r=ledger.find(x=>x.state==='pending'&&scope.includes(x.project+':'+x.event_id));if(r)result=[{project:r.project,channel:r.channel,event_id:r.event_id,priority:r.priority}];
     }else if(sql.startsWith('UPDATE notify_async_jobs SET state=\'expired\'')){
       assert.match(sql,/project=\? AND event_id=\? AND payload_hash=\?/);
       for(const r of ledger)if(r.state==='pending'&&params.includes(r.event_id))Object.assign(r,{state:'expired',scrubbed:1});
     }else if(sql.startsWith('SELECT project,event_id')||sql.startsWith('SELECT project,channel,event_id'))result=ledger.filter(r=>params.includes(r.event_id)&&params.includes(r.project));
     return response([{success:true,results:result}]);
   }
   if(p.endsWith('/messages')){
     assert.ok(p.includes(ids[names.indexOf('notify-async-bulk-staging')]));
     const r=JSON.parse(init.body).body;assert.deepEqual(r,traceRows.flat().find(f=>f.eventId===r.eventId));
     assert.ok(!sent.includes(r.eventId));sent.push(r.eventId);
     Object.assign(ledger.find(x=>x.event_id===r.eventId),{state:'accepted',attempts:1,scrubbed:1});
     return response({});
   }
   throw Error('unexpected endpoint '+p);
 };
 const a=createRemote(config,'fixture',{http,now:()=>now,trace:{runId:traceId,slots:2,publishDue,expectedDeployment:{id:wrongPin?'wrong':'fixture-deployment',version:'fixture-version'},expectedDlq:{critical:0,transactional:0,bulk:0}}});
 return {a,calls,ledger,sent,selectionStatements,getFlag:()=>current.find(b=>b.name===flag).text,drift:()=>{dep='new-deployment';}};
}
test('trace mode reuses scope and leases, real bundled publisher constrained to exact fixture SQL',async()=>{
 const m=traceMock(),plan=await m.a.plan();
 assert.equal(plan.jobs,8);assert.equal(plan.references,8);
 assert.ok(m.calls.every(c=>c.method!=='PATCH'));
 await m.a.enable();
 await assert.rejects(m.a.port.seed(traceRows[0],now+1000),/TRACE_PORT_REQUIRED/);
 const ctx={startedAt:now,deadline:now+100000,signal:new AbortController().signal};
 await assert.rejects(m.a.tracePort.seed(traceRows[1],ctx),/INVALID_TRACE_FIXTURE/);
 await m.a.tracePort.seed(traceRows[0],ctx);await m.a.tracePort.pump(ctx.signal);
 assert.equal(m.sent.length,4);assert.equal((await m.a.tracePort.observe(traceRows[0],ctx.signal)).length,4);
 await m.a.tracePort.seed(traceRows[1],ctx);await m.a.tracePort.pump(ctx.signal);
 assert.equal(m.sent.length,8);assert.equal(await m.a.tracePort.drained(ctx.signal),true);
 assert.equal((await m.a.cleanup()).disabled,true);assert.equal(m.getFlag(),'false');
});
test('trace plan rejects mismatched pins, DLQ and account budget before mutation',async()=>{
 for(const [options,error] of [[{wrongPin:true},/TRACE_DEPLOYMENT_PIN_MISMATCH/],[{wrongDlq:true},/TRACE_DLQ_PIN_MISMATCH/],[{highUsage:true},/ACCOUNT_HEADROOM_GATE/]]){
   const m=traceMock(options);await assert.rejects(m.a.plan(),error);assert.ok(m.calls.every(c=>c.method!=='PATCH'));
 }
 assert.throws(()=>assertTraceHeadroom({totals:{}}),/ACCOUNT_HEADROOM_GATE/);
});
test('ambiguous seed response or deployment drift cannot qualify automatic cleanup',async()=>{
 const m=traceMock({lostSeed:true});await m.a.plan();await m.a.enable();
 await assert.rejects(m.a.tracePort.seed(traceRows[0],{startedAt:now,deadline:now+100000,signal:new AbortController().signal}),/lost response/);
 assert.equal(m.ledger.length,4);
 await assert.rejects(m.a.cleanup(),/TRACE_AMBIGUOUS_WRITE_OPERATOR_RECONCILIATION_REQUIRED/);
 assert.match(m.getFlag(),/^until:/);
 const n=traceMock();await n.a.plan();await n.a.enable();n.drift();
 await assert.rejects(n.a.cleanup(),/DEPLOYMENT_DRIFT/);assert.match(n.getFlag(),/^until:/);
});


test('captured trace selection SQL enforces tenant, channel and event ownership on real migrated SQLite',async()=>{
 const m=traceMock();await m.a.plan();await m.a.enable();
 const ctx={startedAt:now,deadline:now+100000,signal:new AbortController().signal};
 await m.a.tracePort.seed(traceRows[0],ctx);await m.a.tracePort.pump(ctx.signal);
 assert.equal(m.selectionStatements.length,4);
 const sqlite=new DatabaseSync(':memory:');
 try{
   sqlite.exec('PRAGMA foreign_keys=ON');
   const dir=new URL('../migrations/',import.meta.url);
   for(const name of readdirSync(dir).filter(n=>n.endsWith('.sql')).sort())sqlite.exec(readFileSync(new URL(name,dir),'utf8'));
   const insert=sqlite.prepare("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES(?,?,?,'bulk',?,'v1.test.AAAA.AAAA','pending',?,?,?,?,?)");
   const add=(project,channel,eventId,at)=>insert.run(project,channel,eventId,eventId,at,ctx.deadline,at,at,at);
   const owned=traceRows[0];
   for(const r of owned)add(r.project,r.channel,r.eventId,now);
   // Older foreign candidates would win a plain FIFO tie. Same IDs in
   // another tenant or channel must not receive the publication lease.
   const foreign=[
     ['fixture-other','telegram',owned[0].eventId],
     [owned[0].project,'email',owned[0].eventId],
     ['fixture-quiet-b','telegram','e'.repeat(64)]
   ];
   for(const [p,ch,id] of foreign)add(p,ch,id,now-10000);
   const read=(p,ch,id)=>({...sqlite.prepare('SELECT * FROM notify_async_jobs WHERE project=? AND channel=? AND event_id=?').get(p,ch,id)});
   const before=foreign.map(r=>read(...r));
   const selected=[];
   for(const {sql,params} of m.selectionStatements){
     const statement=sqlite.prepare(sql.replace(/\?(\d+)/g,':p$1'));
     const values=Object.fromEntries(params.map((v,i)=>['p'+(i+1),v]));
     const result=statement.get(values);
     assert.ok(result);
     assert.ok(owned.some(r=>r.project===result.project&&r.channel===result.channel&&r.eventId===result.event_id));
     selected.push(result.event_id);
   }
   assert.equal(new Set(selected).size,4);
   assert.deepEqual(new Set(selected),new Set(owned.map(r=>r.eventId)));
   assert.deepEqual(foreign.map(r=>read(...r)),before);
   const {sql,params}=m.selectionStatements[0];
   const statement=sqlite.prepare(sql.replace(/\?(\d+)/g,':p$1'));
   assert.equal(statement.get(Object.fromEntries(params.map((v,i)=>['p'+(i+1),v]))),undefined);
   assert.deepEqual(foreign.map(r=>read(...r)),before);
 }finally{sqlite.close();}
});
