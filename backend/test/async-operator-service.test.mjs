import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
const bundle=await build({entryPoints:['src/async-operator-service.ts'],bundle:true,platform:'node',format:'esm',write:false});
const {createStagingOperatorService,STAGING_ACCOUNT,STAGING_DATABASE}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
test('actual signed operator token and broker metadata authorize exactly one atomic rearm batch',async()=>{
 const db=new DatabaseSync(':memory:');
 try{
  for(const f of readdirSync('migrations').filter(x=>x.endsWith('.sql')).sort())db.exec(readFileSync('migrations/'+f,'utf8'));
  const now=Date.now(),seconds=Math.floor(now/1000),issuer='https://auth.example.invalid',audience='https://notify.example.invalid/ops';
  const clientId='trigenys-notify-ops',project='fixture',eventId='a'.repeat(64),messageId='b'.repeat(32);
  const queue='notify-async-transactional-staging-dlq',ref={project,channel:'telegram',eventId,priority:'transactional'};
  db.prepare("INSERT INTO notify_async_jobs(project,channel,event_id,priority,payload_hash,sealed_payload,state,attempts,created_at_ms,expires_at_ms,due_at_ms,publish_after_ms,updated_at_ms) VALUES(?,'telegram',?,'transactional',?,'v1.fixture.AAAA.AAAA','pending',1,?,?,?,?,?)").run(project,eventId,'c'.repeat(64),now,now+3600000,now,now+300000,now);
  const keys=await generateKeyPair('EdDSA'),jwk={...await exportJWK(keys.publicKey),kid:'fixture',alg:'EdDSA'};
  const sign=subject=>new SignJWT({app:'trigenys-notify',client_id:clientId,org:{id:'org-1'},roles:['operator'],scope:'openid org roles'})
    .setProtectedHeader({typ:'at+jwt',alg:'EdDSA',kid:'fixture'}).setIssuer(issuer).setAudience(audience).setSubject(subject).setIssuedAt(seconds).setExpirationTime(seconds+300).sign(keys.privateKey);
  let reads=0,batches=0;
  const http=async(url,init)=>{
   url=String(url);assert.equal(init.redirect,'manual');
   if(url===issuer+'/.well-known/openid-configuration')return Response.json({issuer,jwks_uri:issuer+'/jwks',id_token_signing_alg_values_supported:['EdDSA']});
   if(url===issuer+'/jwks')return Response.json({keys:[jwk]});
   assert.equal(init.headers.authorization,'Bearer fixture-cloudflare');
   if(url.includes('/queues/')){
    reads++;
    const q='https://api.cloudflare.com/client/v4/accounts/'+STAGING_ACCOUNT+'/queues/519446e33a0843cea37b63b1c9c23db9';
    if(url===q)return Response.json({success:true,result:{queue_name:queue}});
    assert.equal(url,q+'/messages/peek');
    return Response.json({success:true,result:{messages:[{id:messageId,body:JSON.stringify(ref),metadata:{'CF-sourceQueueName':'notify-async-transactional-staging','CF-sourceMessageId':'d'.repeat(32),'CF-Content-Type':'json'}}]}});
   }
   assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/'+STAGING_ACCOUNT+'/d1/database/'+STAGING_DATABASE+'/query');
   const {batch}=JSON.parse(init.body);if(batch.length===3)batches++;
   db.exec('BEGIN');
   try{
    const results=batch.map(({sql,params})=>{
     const s=db.prepare(sql.replace(/\?(\d+)/g,':p$1'));
     s.setAllowUnknownNamedParameters(true);
     const bound=Object.fromEntries(params.map((x,i)=>['p'+(i+1),x]));
     const rows=/^\s*SELECT/i.test(sql)||/\bRETURNING\b/i.test(sql)?s.all(bound):(s.run(bound),[]);
     return {success:true,results:rows};
    });
    db.exec('COMMIT');return Response.json({success:true,result:results});
   }catch(e){db.exec('ROLLBACK');throw e;}
  };
  const policy={enabled:true,issuer,audience,app:'trigenys-notify',grants:[{organizationId:'org-1',subject:'user-1',project,channel:'telegram',actions:['inspect','rearm']}]};
  const service=createStagingOperatorService({policy,cloudflareToken:'fixture-cloudflare'},http);
  const request={requestId:'e'.repeat(32),sourceQueue:queue,sourceMessageId:messageId,body:ref,reason:'OPERATOR_VERIFIED'};
  await assert.rejects(service(await sign('user-2'),'rearm',request),/OPERATOR_FORBIDDEN/);
  assert.equal(reads,0);assert.equal(batches,0);
  const access=await sign('user-1');
  assert.deepEqual(await service(access,'inspect',request),{eligible:true,state:'pending',attempts:1});
  assert.deepEqual(await service(access,'rearm',request),{scheduled:true,requestId:request.requestId});
  assert.deepEqual(await service(access,'rearm',request),{scheduled:true,requestId:request.requestId});
  assert.equal(batches,2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM notify_async_replay_audit').get().n,1);
  assert.equal(db.prepare('SELECT attempts FROM notify_async_jobs').get().attempts,1);
 }finally{db.close();}
});
