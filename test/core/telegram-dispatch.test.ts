import assert from 'node:assert/strict';
import test from 'node:test';
import {dispatchTelegram,type TelegramDispatchEnv} from '../../src/core/telegram-dispatch.js';
import {routingDb} from '../support/notify-db.js';
const now=Date.parse('2026-12-02T07:00:00Z'),key='K'.repeat(48);
const event={version:1,project:'xeption',id:'a'.repeat(64),occurredAt:new Date(now).toISOString(),
  expiresAt:new Date(now+3600000).toISOString(),recipient:'123456789',
  message:{text:'Nouveau dossier',buttons:[[{text:'Rattacher',callback_data:'nav:lpb_attach'},{text:'Ignorer',callback_data:'nav:lpb_reject'}]]}};
const env=(db:TelegramDispatchEnv['NOTIFY_DB']):TelegramDispatchEnv=>({NOTIFY_DB:db,
  TELEGRAM_DISPATCH_ENABLED:'true',TELEGRAM_XEPTION_INGEST_KEY:key,
  TELEGRAM_BOT_TOKEN:'123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef',
  TELEGRAM_PROJECTS_JSON:JSON.stringify({xeption:{enabled:true,botTokenSecret:'TELEGRAM_BOT_TOKEN',callbackPrefixes:['nav:lpb_attach','nav:lpb_reject']}})});
const req=(data:unknown=event,auth=key,project='xeption')=>new Request('https://notify.example.com/v1/dispatch/'+project+'/telegram',{
  method:'POST',headers:{'content-type':'application/json','x-notify-auth':auth},body:JSON.stringify(data)});
const ok=()=>Response.json({ok:true,result:{message_id:42}});
test('uses Xeption identity and preserves callbacks; accepted replay sends once',async()=>{
  const {db,sqlite,close}=routingDb('0008');try{
    let calls=0;
    const http=(async(input:RequestInfo|URL,init?:RequestInit)=>{
      calls++;assert.equal(String(input),'https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef/sendMessage');
      const body=JSON.parse(String(init?.body));assert.equal(body.chat_id,event.recipient);
      assert.deepEqual(body.reply_markup,{inline_keyboard:event.message.buttons});
      return ok();
    }) as typeof fetch;
    const first=await dispatchTelegram(req(),env(db),http,now);
    assert.equal(first.status,202);assert.equal((await first.json() as {messageId:string}).messageId,'42');
    assert.equal((await dispatchTelegram(req(),env(db),http,now)).status,202);
    assert.equal((await dispatchTelegram(req({...event,message:{...event.message,text:'Changed'}}),env(db),http,now)).status,409);
    assert.equal(calls,1);
    const rows=JSON.stringify(sqlite.prepare('SELECT * FROM notify_telegram_deliveries').all());
    assert.doesNotMatch(rows,/123456789|Nouveau dossier|nav:lpb_attach|ABCDEFGHIJKLMNOPQRSTUVWXYZ/);
  }finally{close();}
});
test('invalid authorization, cross-tenant identity, callbacks and destination fail closed',async()=>{
  const {db,close}=routingDb('0008');try{
    let calls=0;const http=(async()=>{calls++;return ok();}) as typeof fetch;
    const cases:[Request,TelegramDispatchEnv,number][]=[
      [req(event,'bad'),env(db),401],
      [req({...event,project:'other'}),env(db),400],
      [req(event,key,'other'),env(db),503],
      [req(),{...env(db),TELEGRAM_DISPATCH_ENABLED:'false'},503],
      [req({...event,recipient:'-100123456789'}),env(db),400],
      [req({...event,message:{text:'test',buttons:[[{text:'bad',callback_data:'nav:delete'}]]}}),env(db),400],
      [req({...event,message:{text:'test',buttons:[[{text:'bad',callback_data:'nav:lpb_attach:'+ 'é'.repeat(30)}]]}}),env(db),400],
      [req({...event,botToken:'not-allowed'}),env(db),400],
    ];
    for(const [r,e,status] of cases)assert.equal((await dispatchTelegram(r,e,http,now)).status,status);
    assert.equal(calls,0);
  }finally{close();}
});
test('concurrent sends and ambiguous acknowledgement cannot resend; 429 is retryable',async()=>{
  const {db,close}=routingDb('0008');try{
    let calls=0;
    const uncertain=(async()=>{calls++;throw Error('network');}) as typeof fetch;
    const results=await Promise.all([dispatchTelegram(req(),env(db),uncertain,now),dispatchTelegram(req(),env(db),uncertain,now)]);
    assert.deepEqual(results.map(x=>x.status),[503,503]);assert.equal(calls,1);
    assert.equal((await dispatchTelegram(req(),env(db),uncertain,now)).status,503);assert.equal(calls,1);
    const another={...event,id:'b'.repeat(64)};
    const rateLimited=(async()=>Response.json({ok:false,error_code:429},{status:429})) as typeof fetch;
    assert.equal((await dispatchTelegram(req(another),env(db),rateLimited,now)).status,429);
    assert.equal((await dispatchTelegram(req(another),env(db),(async()=>ok()) as typeof fetch,now)).status,202);
    const third={...event,id:'c'.repeat(64)};
    assert.equal((await dispatchTelegram(req(third),env(db),(async()=>Response.json({ok:false})) as typeof fetch,now)).status,503);
  }finally{close();}
});
