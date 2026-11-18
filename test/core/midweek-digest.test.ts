import assert from 'node:assert/strict';
import test from 'node:test';
import {parseNotifyEvent,staffMessage,InvalidNotifyEvent} from '../../src/core/contracts.js';
import {dispatchXeptionWhatsApp} from '../../src/core/dispatch.js';
import {DIGEST_LIMITS,isDigestType,MIDWEEK_DIGEST_TYPE,WEEKLY_DIGEST_TYPE} from '../../src/core/message-facts.js';

const EMOJI=/\p{Extended_Pictographic}/u;
const KEY='I'.repeat(48);
const TEST_GROUP='12345678@g.us',ADMIN_GROUP='87654321@g.us';

/** Fictitious stores and amounts. */
const sections=[
  {title:'Boutique A',lines:['Entrées : 450 000 F','Sorties : 120 000 F']},
  {title:'À noter',lines:['- Rien à signaler.']}
];
const event={version:1,project:'xeption',id:'midweek-2026-W47',type:MIDWEEK_DIGEST_TYPE,
  occurredAt:'2026-11-19T07:00:00.000Z',priority:'normal',audience:'staff',
  resource:{kind:'report',id:'midweek-2026-W47'},
  facts:{digestPeriod:'du 16/11 au 18/11',digestSections:sections}};
const withFacts=(facts:Record<string,unknown>)=>({...event,facts:{...event.facts,...facts}});

test('both digest types share the digest contract',()=>{
  assert.equal(MIDWEEK_DIGEST_TYPE,'report.midweek_digest');
  assert.ok(isDigestType(WEEKLY_DIGEST_TYPE));
  assert.ok(isDigestType(MIDWEEK_DIGEST_TYPE));
  for(const other of [undefined,'cash_report.closed','report.monthly_digest','constructor'])
    assert.equal(isDigestType(other),false,String(other));
});

test('midweek digest renders a dated bold title, bold sections, no emoji, no link',()=>{
  const message=staffMessage(parseNotifyEvent(event));
  assert.equal(message.title,'*Bilan mi-semaine du 16/11 au 18/11*');
  assert.equal(message.body,[
    '*Boutique A*','Entrées : 450 000 F','Sorties : 120 000 F','',
    '*À noter*','- Rien à signaler.'
  ].join('\n'));
  assert.doesNotMatch(message.title+message.body,EMOJI);
  assert.equal(message.actionUrl,undefined);
});

test('midweek digest without period uses the template title and detail',()=>{
  const message=staffMessage(parseNotifyEvent({...event,facts:{digestSections:sections}}));
  assert.equal(message.title,'*Bilan mi-semaine*');
  const empty=staffMessage(parseNotifyEvent({...event,facts:undefined}));
  assert.equal(empty.title,'*Bilan mi-semaine*');
  assert.ok(empty.body.startsWith('Le bilan de mi-semaine des caisses est disponible.'));
  assert.doesNotMatch(empty.title+empty.body,EMOJI);
});

test('midweek digest rejects invalid period, contact data, markup and oversized input',()=>{
  for(const period of ['semaine 47','du 16/11','du 16/11 au 18/11 ','x'.repeat(DIGEST_LIMITS.period+1)])
    assert.throws(()=>parseNotifyEvent(withFacts({digestPeriod:period})),InvalidNotifyEvent,period);
  const bad=(lines:string[])=>withFacts({digestSections:[{title:'A',lines}]});
  for(const line of ['Appelez le +237 6 99 00 00 00','client@example.test','www.example.test',
    'Total 699000000','Entrées *gras*','ligne\nsuivante'])
    assert.throws(()=>parseNotifyEvent(bad([line])),InvalidNotifyEvent,line);
  assert.throws(()=>parseNotifyEvent(bad(['x'.repeat(DIGEST_LIMITS.line+1)])),InvalidNotifyEvent);
  assert.throws(()=>parseNotifyEvent(bad(Array(DIGEST_LIMITS.linesPerSection+1).fill('x'))),InvalidNotifyEvent);
  assert.throws(()=>parseNotifyEvent(withFacts({digestSections:Array(DIGEST_LIMITS.sections+1).fill(sections[0])})),InvalidNotifyEvent);
  assert.throws(()=>parseNotifyEvent(withFacts({digestSections:[]})),InvalidNotifyEvent);
});

test('midweek digest drops unknown facts exactly like the weekly digest',()=>{
  const extra={digestSections:sections,customerName:'Client fictif',unknownField:'x'};
  const midweek=parseNotifyEvent({...event,facts:extra});
  const weekly=parseNotifyEvent({...event,type:WEEKLY_DIGEST_TYPE,facts:extra});
  assert.deepEqual(midweek.facts,weekly.facts);
  assert.equal((midweek.facts as Record<string,unknown>|undefined)?.customerName,undefined);
  assert.equal((midweek.facts as Record<string,unknown>|undefined)?.unknownField,undefined);
});

test('weekly digest title is unchanged by the shared digest path',()=>{
  const weekly=staffMessage(parseNotifyEvent({...event,type:WEEKLY_DIGEST_TYPE}));
  assert.equal(weekly.title,'*Bilan de la semaine du 16/11 au 18/11*');
  const undated=staffMessage(parseNotifyEvent({...event,type:WEEKLY_DIGEST_TYPE,facts:{digestSections:sections}}));
  assert.equal(undated.title,'*Bilan de la semaine*');
});

const dispatch=(body:unknown,extra:Record<string,string>,sent:string[]=[])=>
  dispatchXeptionWhatsApp(new Request('https://notify.test/v1/dispatch/xeption/whatsapp',{
    method:'POST',headers:{'content-type':'application/json','x-notify-auth':KEY},body:JSON.stringify(body)}),{
    XEPTION_NOTIFY_INGEST_KEY:KEY,WAHA_DISPATCH_ENABLED:'true',WAHA_BASE_URL:'https://waha.test',
    WAHA_API_KEY:'K'.repeat(48),WAHA_SESSION:'test',WAHA_STAFF_GROUP_ID:TEST_GROUP,...extra
  },async(_url,init)=>{sent.push(JSON.parse(String(init?.body)).text);return new Response('{}',{status:201});});

test('dispatch accepts the midweek digest and sends it to the configured test group',async()=>{
  const sent:string[]=[];
  const config=JSON.stringify({[MIDWEEK_DIGEST_TYPE]:[TEST_GROUP]});
  assert.equal((await dispatch(event,{WAHA_EVENT_GROUPS_JSON:config},sent)).status,202);
  assert.equal(sent.length,1);
  assert.ok(sent[0].startsWith('*Bilan mi-semaine du 16/11 au 18/11*\n\n*Boutique A*\n'));
  assert.doesNotMatch(sent[0],EMOJI);
});

test('dispatch fails closed when the midweek digest group is not routed',async()=>{
  const sent:string[]=[];
  const elsewhere=JSON.stringify({[MIDWEEK_DIGEST_TYPE]:[ADMIN_GROUP]});
  assert.equal((await dispatch(event,{WAHA_EVENT_GROUPS_JSON:elsewhere},sent)).status,503);
  assert.equal(sent.length,0);
});
