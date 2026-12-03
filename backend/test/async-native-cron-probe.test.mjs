import test from 'node:test';
import assert from 'node:assert/strict';
import {planCronProbe,runCronProbe} from '../scripts/async-native-cron-probe.mjs';
const start=Date.UTC(2026,11,31,23,55,30);
function fixture({observe=true,installDelay=0,restore=true}={}){
 let t=start,installed=null,writes=0,removed=0,reads=0;
 const baseline={version:'v1',deployment:'d1',counts:[0,0,0,2,2,0],schedules:[]};
 const port={preflight:async()=>baseline,install:async cron=>{installed=cron;writes++;t+=installDelay;},assertScope:async(b,cron)=>assert.equal(installed,cron),
  observe:async(from,to)=>{reads++;return {retrieval:'VISIBLE_RESULTS_EXHAUSTED',ticks:observe?[{status:'skipped',scheduledAt:planCronProbe(start).target,startedAt:to,scriptVersion:'v1'}]:[]};},
  remove:async cron=>{assert.equal(installed,cron);removed++;if(!restore)throw Error('RESTORE_FAILED');installed=null;return {restored:true};}};
 return {port,opts:{now:()=>t,wait:async ms=>{t+=ms}},get writes(){return writes},get removed(){return removed},get reads(){return reads}};
}
test('calendar probe reserves full propagation margin and crosses UTC year safely',()=>{
 const p=planCronProbe(start);assert.equal(p.cron,'12 0 1 1 *');assert.equal(p.target,Date.UTC(2027,0,1,0,12));assert.ok(p.target-start>=16*60000);assert.equal(p.stop-p.target,120000);
});
test('default read-only plan and exact positive observation',async()=>{
 const f=fixture();const p=await runCronProbe(f.port,f.opts);assert.equal(p.status,'PLAN_ONLY');assert.equal(f.writes,0);
 const r=await runCronProbe(f.port,{...f.opts,execute:true});assert.equal(r.status,'NATIVE_SKIP_OBSERVED');assert.equal(f.removed,1);assert.equal(f.reads,1);
});
test('missing logs are inconclusive, not a scheduler failure; cleanup is mandatory',async()=>{
 const f=fixture({observe:false});const r=await runCronProbe(f.port,{...f.opts,execute:true});assert.equal(r.status,'NOT_OBSERVED');assert.equal(f.removed,1);
 const g=fixture({restore:false});assert.equal((await runCronProbe(g.port,{...g.opts,execute:true})).status,'CLEANUP_UNVERIFIED');
});
test('slow setup or interruption never bypasses teardown',async()=>{
 const f=fixture({installDelay:180000});const r=await runCronProbe(f.port,{...f.opts,execute:true});assert.equal(r.error,'PROPAGATION_WINDOW_LOST');assert.equal(f.removed,1);assert.equal(f.reads,0);
 const g=fixture();const s=await runCronProbe(g.port,{...g.opts,execute:true,wait:async()=>{throw Error('PROBE_INTERRUPTED')}});assert.equal(s.status,'INTERRUPTED');assert.equal(g.removed,1);
 const h=fixture();const controller=new AbortController();controller.abort();const q=await runCronProbe(h.port,{...h.opts,execute:true,signal:controller.signal});assert.equal(h.writes,0);assert.notEqual(q.status,'NATIVE_SKIP_OBSERVED');
});
