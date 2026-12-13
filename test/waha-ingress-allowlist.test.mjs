import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,readdirSync} from 'node:fs';

// An extra WAHA instance sits behind a path-filtered tunnel ingress: a WAHA path called by the core but missing from the
// documented allowlist gets a 404 in production (#177 catch-up, #179 sendList). Groups and watchdog use the main instance only.
const MAIN_INSTANCE_ONLY=new Set(['waha-groups.ts','waha-watchdog.ts']);
// Dated exceptions: paths the core calls that the doc lists as pending (not open in the ingress yet).
// Remove an entry once its path is opened in the ingress and moved to the allowlist line of the doc.
const PENDING_EXCEPTIONS={
  '/api/{session}/chats/overview':'2026-12-13: #177 catch-up, closed in ingress v3 (lessons-learned 2026-12-13)',
  '/api/{session}/chats/{number}@c.us/messages':'2026-12-13: #177 catch-up, closed in ingress v3 (lessons-learned 2026-12-13)',
};
const lines=readFileSync(new URL('../docs/tenant-routing.md',import.meta.url),'utf8').split('\n');
const paths=marker=>[...lines.find(l=>l.includes(marker)).matchAll(/`(?:GET|POST) (\/api\/[^`]+)`/g)].map(([,p])=>p);
const pattern=p=>new RegExp('^'+p.replace(/[.]/g,'\\.').replace(/\{[^}]+\}/g,'[^/]+').replace(/…$/,'.+')+'$');
const open=paths('allowlist for its ingress').map(pattern);
const pending=paths('Pending, not open');
const dir=new URL('../src/core/',import.meta.url);
const called=readdirSync(dir).filter(f=>f.endsWith('.ts')&&!MAIN_INSTANCE_ONLY.has(f)).flatMap(f=>
  [...readFileSync(new URL(f,dir),'utf8').matchAll(/["'`](\/api\/[^"'`]*)["'`]/g)].map(([,p])=>({f,p})));

test('every WAHA path the core calls on an instance is open in the ingress, or pending with a dated exception',()=>{
  assert.ok(open.length>=4&&called.length>=4);
  for(const {f,p} of called){
    const sample=p.replace(/\$\{[^}]+\}/g,'x')+(p.endsWith('/')?'x/y':'');
    if(open.some(r=>r.test(sample)))continue;
    const doc=pending.find(d=>pattern(d).test(sample));
    assert.ok(doc,`${f}: ${p} is missing from docs/tenant-routing.md (and from the tunnel ingress)`);
    assert.ok(PENDING_EXCEPTIONS[doc],`${f}: ${p} is pending in the doc but has no dated exception in this test`);
  }
});

test('pending exceptions match the doc exactly, so an opened path leaves both',()=>
  assert.deepEqual(Object.keys(PENDING_EXCEPTIONS).sort(),[...pending].sort()));
