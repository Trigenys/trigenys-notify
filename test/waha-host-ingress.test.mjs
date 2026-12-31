import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';

// The self-hosted tunnel ingress must open every documented WAHA path, and nothing administrative.
const read=p=>readFileSync(new URL(p,import.meta.url),'utf8');
const rules=[];
let current;
for(const line of read('../deploy/waha-host/tunnel.config.template.yml').split('\n')){
  const host=line.match(/^  - hostname: (\S+)/);
  if(host){current={host:host[1]};rules.push(current);continue;}
  const path=line.match(/^    path: (\S+)/);
  if(path)current.path=new RegExp(path[1]);
}
const routed=(host,path)=>rules.some(r=>r.host===host&&r.path.test(path));
const documented=read('../docs/tenant-routing.md').split('\n').find(l=>l.includes('allowlist for its ingress'));
const sample=p=>p.replace(/\{session\}/,'s1').replace(/\{[^}]+\}/g,'42').replace(/…$/,'file@c.us_1.jpg');
const botPaths=[...documented.matchAll(/`(?:GET|POST) (\/api\/[^`]+)`/g)].map(([,p])=>sample(p));
const MAIN_ONLY=['/api/sessions/s1','/api/s1/groups','/api/s1/groups/count'];
const CLOSED=['/api/sessions','/api/sessions/s1/stop','/api/sessions/s1/logout','/api/keys','/api/server/environment',
  '/api/s1/auth/qr','/api/s1/chats','/api/sendText/x','/api/files/s1/.hidden','/dashboard','/swagger','/'];

test('the documented bot allowlist and the main instance paths are routed',()=>{
  assert.ok(botPaths.length>=6);
  for(const p of botPaths)assert.ok(routed('__BOT_HOSTNAME__',p),`bot: ${p}`);
  for(const p of [...botPaths,...MAIN_ONLY])assert.ok(routed('__MAIN_HOSTNAME__',p),`main: ${p}`);
});

test('administrative and undocumented paths are not routed',()=>{
  for(const host of ['__MAIN_HOSTNAME__','__BOT_HOSTNAME__'])
    for(const p of CLOSED)assert.equal(routed(host,p),false,`${host}${p}`);
  for(const p of MAIN_ONLY)assert.equal(routed('__BOT_HOSTNAME__',p),false,`bot: ${p}`);
});

test('images are pinned by digest and WAHA only listens on loopback',()=>{
  const compose=read('../deploy/waha-host/compose.yaml');
  const images=compose.match(/^\s+image: .+$/gm);
  assert.ok(images.length>=2&&images.every(l=>/@sha256:[0-9a-f]{64}$/.test(l.trim())));
  const ports=[...compose.matchAll(/ports: \["([^"]+)"\]/g)].map(([,p])=>p);
  assert.ok(ports.length===2&&ports.every(p=>p.startsWith('127.0.0.1:')));
  assert.ok((compose.match(/mem_limit:/g)??[]).length>=2);
});
