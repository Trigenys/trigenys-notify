import test from 'node:test';
import assert from 'node:assert/strict';
import {makeNativeEndurancePlan} from '../scripts/async-native-endurance.mjs';
test('finite native profile retains deterministic tenant balance, priority witnesses and no recipients',()=>{
 const plan=makeNativeEndurancePlan('c'.repeat(32)),refs=plan.slots.flatMap(s=>s.refs);
 assert.equal(refs.length,104);assert.equal(plan.warmup.length,3);assert.equal(new Set([...plan.warmup,...refs].map(r=>r.eventId)).size,107);
 assert.deepEqual(['fixture-noisy','fixture-quiet-a','fixture-quiet-b'].map(p=>refs.filter(r=>r.project===p).length),[72,12,12]);
 assert.equal(refs.filter(r=>r.priority==='critical').length,4);assert.equal(refs.filter(r=>r.priority==='transactional').length,4);
 assert.equal(plan.observationMs,1440000);assert.equal(plan.stopAfterStartMs,1620000);
 assert.ok(refs.every(r=>Object.keys(r).sort().join(',')==='channel,eventId,priority,project'));
 assert.throws(()=>makeNativeEndurancePlan('invalid'));
});
