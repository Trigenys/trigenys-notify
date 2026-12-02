import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
import {createOperatorTokenVerifier,createDlqRecordReader} from '../src/async-operator-adapters.ts';

const issuer='https://auth.example.invalid',audience='https://notify.example.invalid/ops',clientId='trigenys-notify-ops';
const config={issuer,audience,clientId};
const now=Math.floor(Date.now()/1000);
const claims={app:'trigenys-notify',client_id:clientId,org:{id:'org-1'},roles:['operator'],scope:'openid org roles'};
test('signed access tokens verify against same-origin discovery and cached JWKS; ID and machine tokens do not',async()=>{
 const keys=await generateKeyPair('EdDSA'),bad=await generateKeyPair('EdDSA');
 const jwk={...await exportJWK(keys.publicKey),kid:'fixture-key',alg:'EdDSA'};
 let discovery=0,jwks=0;
 const http=async(url,options)=>{
  assert.equal(options.redirect,'manual');
  if(String(url)===issuer+'/.well-known/openid-configuration'){discovery++;return Response.json({issuer,jwks_uri:issuer+'/jwks',id_token_signing_alg_values_supported:['EdDSA']});}
  assert.equal(String(url),issuer+'/jwks');jwks++;return Response.json({keys:[jwk]});
 };
 const verify=createOperatorTokenVerifier(config,http);
 const sign=(over={},header={},key=keys.privateKey,subject='user-1',aud=audience,expiration=now+300)=>
  new SignJWT({...claims,...over}).setProtectedHeader({typ:'at+jwt',alg:'EdDSA',kid:'fixture-key',...header})
   .setIssuer(issuer).setAudience(aud).setSubject(subject).setIssuedAt(now).setExpirationTime(expiration).sign(key);
 const identity=await verify(await sign());
 assert.equal(identity.subject,'user-1');assert.deepEqual(identity.roles,['operator']);assert.equal(identity.human,true);
 await verify(await sign());
 assert.equal(discovery,1);assert.equal(jwks,1);
 for(const t of [
  await sign({app:'trigenys-studio'}),await sign({client_id:'trigenys-studio'}),
  await sign({scope:'openid org'}),await sign({org:undefined}),await sign({}, {typ:'JWT'}),
  await sign({}, {},bad.privateKey),await sign({}, {},keys.privateKey,clientId),
  await sign({}, {},keys.privateKey,'user-1','https://other.invalid'),
  await sign({}, {},keys.privateKey,'user-1',audience,now-10),
 ])await assert.rejects(verify(t),/OPERATOR_TOKEN_INVALID/);
});
test('discovery cannot redirect verification to a different origin',async()=>{
 const keys=await generateKeyPair('EdDSA');let calls=0;
 const token=await new SignJWT(claims).setProtectedHeader({typ:'at+jwt',alg:'EdDSA',kid:'fixture'}).setIssuer(issuer).setAudience(audience).setSubject('user-1').setIssuedAt(now).setExpirationTime(now+300).sign(keys.privateKey);
 const verify=createOperatorTokenVerifier(config,async()=>{calls++;return Response.json({issuer,jwks_uri:'https://attacker.invalid/jwks',id_token_signing_alg_values_supported:['EdDSA']});});
 await assert.rejects(verify(token),/OPERATOR_TOKEN_INVALID/);assert.equal(calls,1);
});
test('broker adapter uses exact staging queue peek and rejects a direct DLQ insert without origin',async()=>{
 const queue='notify-async-transactional-staging-dlq',id='b'.repeat(32),sourceId='c'.repeat(32);
 const queues=Object.fromEntries(['critical','transactional','bulk'].map((p,i)=>['notify-async-'+p+'-staging-dlq',String(i+1).repeat(32)]));
 const config={accountId:'a'.repeat(32),queues};let calls=0;
 const body={project:'fixture',channel:'telegram',eventId:'d'.repeat(64),priority:'transactional'};
 let metadata={'CF-sourceQueueName':'notify-async-transactional-staging','CF-sourceMessageId':sourceId,'CF-Content-Type':'json'};
 const read=createDlqRecordReader(config,'test-token',async(url,init)=>{
  calls++;const base='https://api.cloudflare.com/client/v4/accounts/'+config.accountId+'/queues/'+queues[queue];
  if(String(url)===base)return Response.json({success:true,result:{queue_name:queue}});
  assert.equal(String(url),base+'/messages/peek');
  assert.equal(init.method,'POST');assert.equal(init.redirect,'manual');assert.equal(init.headers.authorization,'Bearer test-token');assert.deepEqual(JSON.parse(init.body),{batch_size:10});
  return Response.json({success:true,result:{messages:[{id,body:JSON.stringify(body),metadata}]}});
 });
 assert.deepEqual(await read(queue,id),{id,queue,sourceQueue:'notify-async-transactional-staging',body});
 metadata={'CF-Content-Type':'json'};assert.equal(await read(queue,id),null);
 assert.equal(await read('other-queue',id),null);assert.equal(calls,4);
});
