import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync,readdirSync} from 'node:fs';

// An extra WAHA instance sits behind a path-filtered tunnel ingress: a WAHA path called by the core but missing from the
// documented allowlist gets a 404 in production (#177 catch-up, #179 sendList). Groups and watchdog use the main instance only.
const MAIN_INSTANCE_ONLY=new Set(['waha-groups.ts','waha-watchdog.ts']);
const doc=readFileSync(new URL('../docs/tenant-routing.md',import.meta.url),'utf8').split('\n').find(l=>l.includes('allowlist for its ingress'));
const allowed=[...doc.matchAll(/`(?:GET|POST) (\/api\/[^`]+)`/g)].map(([,p])=>new RegExp('^'+p.replace(/[.]/g,'\\.')
  .replace(/\{[^}]+\}/g,'[^/]+').replace(/…$/,'.+')+'$'));
const dir=new URL('../src/core/',import.meta.url);
const called=readdirSync(dir).filter(f=>f.endsWith('.ts')&&!MAIN_INSTANCE_ONLY.has(f)).flatMap(f=>
  [...readFileSync(new URL(f,dir),'utf8').matchAll(/["'`](\/api\/[^"'`]*)["'`]/g)].map(([,p])=>({f,p})));

test('every WAHA path the core calls on an instance is in the documented ingress allowlist',()=>{
  assert.ok(allowed.length>=4&&called.length>=4);
  for(const {f,p} of called){
    const sample=p.replace(/\$\{[^}]+\}/g,'x')+(p.endsWith('/')?'x/y':'');
    assert.ok(allowed.some(r=>r.test(sample)),`${f}: ${p} is missing from docs/tenant-routing.md (and from the tunnel ingress)`);
  }
});
