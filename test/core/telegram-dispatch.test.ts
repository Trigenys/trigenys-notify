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
  const {db,sqlite,close}=routingDb('0009');try{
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
  const {db,close}=routingDb('0009');try{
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
  const {db,close}=routingDb('0009');try{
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

test('atomic quotas bound concurrent attempts; accepted replay costs no reservation',async()=>{
  const {db,sqlite,close}=routingDb('0009');try{
    const limited={...env(db),TELEGRAM_PROJECTS_JSON:JSON.stringify({xeption:{enabled:true,botTokenSecret:'TELEGRAM_BOT_TOKEN',
      callbackPrefixes:['nav:lpb_attach','nav:lpb_reject'],limits:{perHour:3,perRecipientPerHour:1}}})};
    let calls=0;const http=(async()=>{calls++;return ok();}) as typeof fetch;
    const result=await Promise.all([dispatchTelegram(req(event),limited,http,now),
      dispatchTelegram(req({...event,id:'b'.repeat(64)}),limited,http,now)]);
    assert.deepEqual(result.map(x=>x.status).sort(),[202,429]);assert.equal(calls,1);
    const winner=result[0].status===202?event:{...event,id:'b'.repeat(64)};
    assert.equal((await dispatchTelegram(req(winner),limited,http,now)).status,202);
    assert.equal((await dispatchTelegram(req({...event,id:'c'.repeat(64),recipient:'123456780'}),limited,http,now)).status,202);
    assert.equal((await dispatchTelegram(req({...event,id:'d'.repeat(64),recipient:'123456781'}),limited,http,now)).status,202);
    const capped=await dispatchTelegram(req({...event,id:'e'.repeat(64),recipient:'123456782'}),limited,http,now);
    assert.equal(capped.status,429);assert.equal(capped.headers.get('retry-after'),'60');assert.equal(calls,3);
    const rows=JSON.stringify(sqlite.prepare('SELECT * FROM notify_telegram_attempts').all());
    assert.doesNotMatch(rows,/123456789|123456780|123456781/);
    const later=now+3600001;
    assert.equal((await dispatchTelegram(req({...event,id:'f'.repeat(64),occurredAt:new Date(later).toISOString(),expiresAt:new Date(later+3600000).toISOString()}),limited,http,later)).status,202);
  }finally{close();}
});
test('invalid limit configuration cannot contact Telegram',async()=>{
  const {db,close}=routingDb('0009');try{
    const invalid={...env(db),TELEGRAM_PROJECTS_JSON:JSON.stringify({xeption:{enabled:true,botTokenSecret:'TELEGRAM_BOT_TOKEN',
      callbackPrefixes:['nav:lpb_attach','nav:lpb_reject'],limits:{perHour:1,perRecipientPerHour:2}}})};
    let calls=0;const http=(async()=>{calls++;return ok();}) as typeof fetch;
    assert.equal((await dispatchTelegram(req(),invalid,http,now)).status,503);assert.equal(calls,0);
  }finally{close();}
});

test('explicit tenant credential reuse has no fallback and cannot select another tenant secret',async()=>{
  const {db,close}=routingDb('0009');try{
    const policy=(ingestKeySecret:string)=>JSON.stringify({xeption:{enabled:true,botTokenSecret:'TELEGRAM_BOT_TOKEN',ingestKeySecret,callbackPrefixes:['nav:lpb_attach','nav:lpb_reject']}});
    const sharedKey='S'.repeat(48);
    const shared={...env(db),XEPTION_NOTIFY_INGEST_KEY:sharedKey,TELEGRAM_PROJECTS_JSON:policy('XEPTION_NOTIFY_INGEST_KEY')};
    let calls=0;const http=(async()=>{calls++;return ok();}) as typeof fetch;
    assert.equal((await dispatchTelegram(req(),shared,http,now)).status,401);
    assert.equal((await dispatchTelegram(req(event,sharedKey),{...shared,XEPTION_NOTIFY_INGEST_KEY:undefined},http,now)).status,503);
    assert.equal((await dispatchTelegram(req(event,sharedKey),{...shared,OTHER_NOTIFY_INGEST_KEY:sharedKey,TELEGRAM_PROJECTS_JSON:policy('OTHER_NOTIFY_INGEST_KEY')},http,now)).status,503);
    assert.equal(calls,0);
    assert.equal((await dispatchTelegram(req(event,sharedKey),shared,http,now)).status,202);assert.equal(calls,1);
  }finally{close();}
});

test('Telegram refuses redirects without leaking the bot token or retrying',async()=>{
  const {db,close}=routingDb('0009');try{
    let calls=0;
    const http=(async(_input:RequestInfo|URL,init?:RequestInit)=>{
      calls++;assert.equal(init?.redirect,'manual');
      return new Response(null,{status:307,headers:{location:'https://untrusted.example/'}});
    }) as typeof fetch;
    assert.equal((await dispatchTelegram(req(),env(db),http,now)).status,503);
    assert.equal((await dispatchTelegram(req(),env(db),http,now)).status,503);
    assert.equal(calls,1);
  }finally{close();}
});
