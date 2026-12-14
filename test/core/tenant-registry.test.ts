import test from 'node:test';
import assert from 'node:assert/strict';
import {PRODUCT,OWNER,asAdmin,registry,seed,tenantEnv} from '../support/tenant-fixture.js';

test('tenant registry is a no-op route when the platform is disabled',async()=>{
  const {env,close}=tenantEnv({NOTIFY_TENANTS_ENABLED:'false'});
  try{
    const r=await registry(env,'/v1/tenants/acct-1','GET');
    assert.equal(r.status,404);
  }finally{close();}
});

test('product, endpoint and tenant writes converge: a second identical apply changes nothing',async()=>{
  const {env,sqlite,close}=tenantEnv();
  try{
    const first=await registry(env,'/v1/admin/products/eli-commerce','PUT',PRODUCT,asAdmin);
    assert.equal(first.status,200);assert.equal(first.body.changed,true);
    const again=await registry(env,'/v1/admin/products/eli-commerce','PUT',PRODUCT,asAdmin);
    assert.equal(again.body.changed,false);
    await seed(env);
    const tenant=await registry(env,'/v1/tenants/acct-1','PUT',{product:'eli-commerce',channel:'waha',notify_to:OWNER});
    assert.equal(tenant.body.changed,false);
    const contact=await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'attach'});
    assert.equal(contact.body.changed,false);
    const stored=sqlite.prepare('SELECT * FROM notify_tenant_contacts').all();
    assert.equal(stored.length,1);
    assert.ok(!JSON.stringify(stored).includes('600000012'),'the phone number is stored only as a keyed hash');
  }finally{close();}
});

test('channel switch is reversible at runtime and dry_run writes nothing',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const dry=await registry(env,'/v1/tenants/acct-1?dry_run=1','PUT',{channel:'meta_cloud'});
    assert.equal(dry.body.changed,true);assert.equal(dry.body.dry_run,true);
    assert.equal((await registry(env,'/v1/tenants/acct-1','GET')).body.channel,'waha');
    assert.equal((await registry(env,'/v1/tenants/acct-1','PUT',{channel:'meta_cloud'})).body.changed,true);
    assert.equal((await registry(env,'/v1/tenants/acct-1','GET')).body.channel,'meta_cloud');
    assert.equal((await registry(env,'/v1/tenants/acct-1','PUT',{channel:'waha'})).body.changed,true);
    const read=await registry(env,'/v1/tenants/acct-1','GET');
    assert.deepEqual(read.body,{tenant_id:'acct-1',product:'eli-commerce',channel:'waha',enabled:true,locale:'fr',notify_to_set:true});
  }finally{close();}
});

test('callers are scoped to their products and admin routes need the admin key',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    const other={authorization:'Bearer '+'o'.repeat(40)};
    assert.equal((await registry(env,'/v1/tenants/acct-1','GET',undefined,other)).status,404);
    assert.equal((await registry(env,'/v1/tenants/acct-2','PUT',{product:'eli-commerce',channel:'waha'},other)).status,403);
    assert.equal((await registry(env,'/v1/tenants/acct-1','GET',undefined,{authorization:'Bearer wrong'})).status,401);
    assert.equal((await registry(env,'/v1/admin/products/eli-commerce','PUT',PRODUCT,{'x-notify-admin-key':'b'.repeat(40)})).status,401);
    assert.equal((await registry(env,'/v1/tenants/acct-3','PUT',{product:'eli-commerce',channel:'sms'})).status,422);
  }finally{close();}
});

test('product config stores secret NAMES only and rejects values or plain http',async()=>{
  const {env,close}=tenantEnv();
  try{
    const value=await registry(env,'/v1/admin/products/p-one','PUT',{inbound_url:'https://x.test/in',inbound_secret_env:'not a name'},asAdmin);
    assert.equal(value.status,422);
    const http=await registry(env,'/v1/admin/products/p-one','PUT',{inbound_url:'http://x.test/in',inbound_secret_env:'X_SECRET'},asAdmin);
    assert.equal(http.status,422);
    const noSecret=await registry(env,'/v1/admin/products/p-one','PUT',{inbound_url:'https://x.test/in'},asAdmin);
    assert.equal(noSecret.status,422);
  }finally{close();}
});

test('a number belongs to one tenant: moving it requires an explicit detach',async()=>{
  const {env,close}=tenantEnv();
  try{
    await seed(env);
    await registry(env,'/v1/tenants/acct-2','PUT',{product:'eli-commerce',channel:'waha'});
    const clash=await registry(env,'/v1/tenants/acct-2/contacts','POST',{phone:OWNER,action:'attach'});
    assert.equal(clash.status,409);assert.equal(clash.body.error.code,'contact_attached_elsewhere');
    assert.equal((await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'detach'})).body.changed,true);
    assert.equal((await registry(env,'/v1/tenants/acct-2/contacts','POST',{phone:OWNER,action:'attach'})).body.changed,true);
  }finally{close();}
});

test('a protected operator number is never detached, nor its tenant disabled, until explicitly unprotected',async()=>{
  const {env,sqlite,close}=tenantEnv();
  try{
    await seed(env);
    await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'attach',protected:true});
    const row=()=>sqlite.prepare('SELECT tenant_id,protected FROM notify_tenant_contacts').all() as {protected:number}[];
    assert.equal(row()[0].protected,1);
    const again=await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'attach'});
    assert.equal(again.body.changed,false);assert.equal(again.body.protected,true);
    const detach=await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'detach'});
    assert.equal(detach.status,409);assert.equal(detach.body.error.code,'contact_protected');
    const disable=await registry(env,'/v1/tenants/acct-1','PUT',{product:'eli-commerce',enabled:false});
    assert.equal(disable.status,409);assert.equal(disable.body.error.code,'tenant_has_protected_contact');
    assert.equal(row().length,1);
    assert.equal(sqlite.prepare('SELECT enabled FROM notify_tenants').get()?.enabled,1);
    const bad=await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'detach',protected:false});
    assert.equal(bad.status,422);
    const unprotect=await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'attach',protected:false});
    assert.equal(unprotect.body.changed,true);
    assert.equal((await registry(env,'/v1/tenants/acct-1/contacts','POST',{phone:OWNER,action:'detach'})).body.changed,true);
  }finally{close();}
});
