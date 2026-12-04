import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {replayScheduledEndurance} from '../scripts/async-scheduled-endurance-replay.mjs';
const read=()=>JSON.parse(readFileSync(new URL('../../docs/evidence/ntf09-prolonged-native-20261204.json',import.meta.url),'utf8'));

test('actual hosted endurance proof replays through existing readers and the independent ledger gate',async()=>{
 const report=await replayScheduledEndurance(read());
 assert.equal(report.result.status,'PROLONGED_SCHEDULED_ENDURANCE_PASS');
 assert.equal(report.consumerEvidence.counts.correlated,59);assert.equal(report.result.acceptedOnce,107);assert.equal(report.result.ackedReferences,214);
 assert.equal(report.nativeScheduledInvocations,28);
});
test('an actual native producer failure cannot be hidden by successful terminal rows',async()=>{
 const artifact=read();artifact.telemetry.captures.nativeScheduled.pages[0].result.events.events[0].$workers.outcome='exception';
 await assert.rejects(()=>replayScheduledEndurance(artifact));
});
test('a foreign deployment cannot qualify a correctly shaped slot receipt',async()=>{
 const artifact=read();artifact.telemetry.captures.slots.pages[0].result.events.events[0].$workers.scriptVersion.id='foreign-version';
 await assert.rejects(()=>replayScheduledEndurance(artifact));
});
