import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {TEMPLATE_NAMES,UTILITY_TEMPLATES,renderTemplate,templateValues} from '../../src/core/tenant-templates.js';

test('the reviewable JSON template catalogue and the runtime copy are identical',()=>{
  const file=JSON.parse(readFileSync('config/meta-templates/notify-utility-templates.json','utf8'));
  assert.deepEqual(file,JSON.parse(JSON.stringify(UTILITY_TEMPLATES)));
  assert.deepEqual([...TEMPLATE_NAMES].sort(),['daily_summary','payment_confirmation','read_only_notice','renewal_reminder','stock_alert']);
});

test('every template has fr and en bodies whose placeholders match its params',()=>{
  for(const name of TEMPLATE_NAMES){
    const def=UTILITY_TEMPLATES.templates[name];
    for(const locale of ['fr','en'] as const){
      const body=def.languages[locale];
      const placeholders=[...body.matchAll(/\{\{(\d+)\}\}/g)].map(m=>Number(m[1])).sort((a,b)=>a-b);
      assert.deepEqual(placeholders,def.params.map((_,i)=>i+1),`${name}:${locale}`);
      const values=templateValues(name,def.examples);
      assert.ok('values' in values,name);
      assert.ok(!renderTemplate(name,locale,values.values).includes('{{'),`${name}:${locale} renders fully`);
    }
  }
});

test('template params reject missing values and line breaks (Meta rejects them)',()=>{
  assert.ok('invalid' in templateValues('stock_alert',{shop:'A',product:'B'}));
  assert.ok('invalid' in templateValues('stock_alert',{shop:'A',product:'B\nC',quantity:'2'}));
});
