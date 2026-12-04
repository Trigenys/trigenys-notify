import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeLocalPhaseLogs} from '../scripts/async-local-phase-log-summary.mjs';
const phases=['claim','rearm','reconcile','execute','finish'];
const record=(calls=1,totalMs=0)=>`{ calls: ${calls}, samples: ${calls}, invalidSamples: 0, totalMs: ${totalMs}, maxMs: ${totalMs} }`;
const block=(missing=false)=>'phaseTiming: {\n'+phases.map(p=>p+': '+record(missing&&p==='reconcile'?0:1,p==='claim'?3:0)).join(',\n')+'\n}';
test('mixed single and multiline phase formatting produces identical evidence',()=>{
 const compact=block(),expanded=compact.replace('claim: '+record(1,3),'claim: '+record(1,3).replaceAll(', ', ',\n'));
 const dated=expanded.split('\n').map(l=>'2026-12-04T08:06:04.9019106Z '+l).join('\r\n');
 const r=summarizeLocalPhaseLogs(compact+'\n'+dated);
 assert.equal(r.blocks,2);assert.equal(r.completeBlocks,2);assert.equal(r.samples,10);
 assert.equal(r.phases.claim.totalMs,6);assert.equal(r.phases.reconcile.samples,2);
 assert.equal(r.invalidBlocks,0);assert.equal(r.coverage,'ALL_PHASES_OBSERVED');
});
test('absent phase and valid zero duration are distinct',()=>{
 const r=summarizeLocalPhaseLogs(block(true));
 assert.equal(r.phases.reconcile.samples,0);assert.equal(r.phases.execute.samples,1);
 assert.equal(r.coverage,'LIMITED_LOCAL_EVIDENCE');
 assert.equal(summarizeLocalPhaseLogs('no observations').coverage,'LIMITED_LOCAL_EVIDENCE');
});
test('truncated, duplicated or inconsistent blocks are not silently accepted',()=>{
 const good=block(),bad=good.replace('samples: 1','samples: 2'),duplicate=good.replace('rearm:','claim:');
 const r=summarizeLocalPhaseLogs(good+'\n'+bad+'\n'+duplicate+'\n'+good.slice(0,-1));
 assert.equal(r.blocks,4);assert.equal(r.invalidBlocks,3);assert.equal(r.completeBlocks,1);
 assert.equal(r.samples,5);assert.equal(r.coverage,'LIMITED_LOCAL_EVIDENCE');
});
test('raw unrelated text is ignored and not exported',()=>{
 const r=summarizeLocalPhaseLogs('private-input\n'+block());
 assert.doesNotMatch(JSON.stringify(r),/private-input/);
 assert.throws(()=>summarizeLocalPhaseLogs(null),/INVALID_LOCAL_LOG_INPUT/);
});
