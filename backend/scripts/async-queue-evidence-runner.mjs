import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {requireLocalQueueEvidence} from './async-local-queue-evidence.mjs';
// Preserve the existing smoke as the only execution path; make evidence a
// required gate rather than a manually read CI log. No network credentials.
const child=spawnSync(process.execPath,[fileURLToPath(new URL('./async-queue-smoke.mjs',import.meta.url))],
 {encoding:'utf8',maxBuffer:10_000_000,timeout:240000,stdio:['ignore','pipe','pipe']});
if(child.stdout)process.stdout.write(child.stdout);
if(child.stderr)process.stderr.write(child.stderr);
if(child.error||child.signal||child.status!==0)throw Error('LOCAL_QUEUE_SMOKE_FAILED');
const report=requireLocalQueueEvidence(child.stdout+'\n'+child.stderr);
console.log('notify.local_queue_evidence '+JSON.stringify(report));
