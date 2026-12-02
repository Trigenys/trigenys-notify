import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {classifyChanges} from '../scripts/ci-impact.mjs';
const config=JSON.parse(readFileSync(new URL('../.appfactory/ci-impact.json',import.meta.url),'utf8'));
const active=files=>Object.entries(classifyChanges(files,config).gates).filter(([,v])=>v).map(([k])=>k);
test('queue-only fixture edits do not rerun unrelated gates',()=>assert.deepEqual(active(['backend/scripts/async-queue-smoke.mjs']),['queues']));
test('shared runtime changes and migrations run every affected JS gate',()=>{
  for(const p of ['src/core/async-outbox.ts','backend/migrations/0010_async_outbox.sql','web/app.js'])
    assert.deepEqual(active([p]),['core','worker','queues']);
});
test('backend package changes include both runtime gates',()=>assert.deepEqual(active(['backend/package.json']),['worker','queues']));
test('VPS-only changes do not install Node dependencies',()=>assert.deepEqual(active(['test/vps/test_notify_ops.py']),['vps']));
test('workflow and classifier changes invalidate all gates',()=>assert.deepEqual(active(['.github/workflows/ci.yml']),['core','vps','worker','queues','all']));
test('unknown paths require all gates through the fallback',()=>assert.deepEqual(active(['new-runtime/file.ts']),['all']));
test('documentation does not run runtime gates',()=>assert.deepEqual(active(['ROADMAP.md','docs/adr-002-async-dispatch.md']),[]));
