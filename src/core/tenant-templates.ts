/**
 * Meta UTILITY template definitions shared by every tenant product. The submission file
 * config/meta-templates/notify-utility-templates.json must stay identical (guarded by a test).
 * WAHA renders the same body as plain text, so both channels say the same thing.
 */
export type TemplateName='daily_summary'|'stock_alert'|'renewal_reminder'|'read_only_notice'|'payment_confirmation';
export type Locale='fr'|'en';
export interface TemplateDefinition {name:string;params:readonly string[];examples:Record<string,string>;languages:Record<Locale,string>}
export const UTILITY_TEMPLATES={
  version:1,
  category:'UTILITY',
  parameter_format:'POSITIONAL',
  templates:{
    daily_summary:{
      name:'notify_daily_summary_v1',
      params:['shop','period','count','total','top_item'],
      examples:{shop:'Boutique Akwa',period:'10/12/2026',count:'14',total:'86 500 FCFA',top_item:'Riz 5 kg'},
      languages:{
        fr:'Bilan {{1}} — {{2}} : {{3}} vente(s), {{4}} encaissés. Article le plus vendu : {{5}}.',
        en:'Summary for {{1}} — {{2}}: {{3}} sale(s), {{4}} collected. Best-selling item: {{5}}.'
      }
    },
    stock_alert:{
      name:'notify_stock_alert_v1',
      params:['shop','product','quantity'],
      examples:{shop:'Boutique Akwa',product:'Huile 1 L',quantity:'3'},
      languages:{
        fr:'Alerte stock {{1}} : il ne reste que {{3}} unité(s) de « {{2}} ».',
        en:'Stock alert for {{1}}: only {{3}} unit(s) of "{{2}}" left.'
      }
    },
    renewal_reminder:{
      name:'notify_renewal_reminder_v1',
      params:['plan','end_date','amount','link'],
      examples:{plan:'Pro',end_date:'17/12/2026',amount:'3 000 FCFA',link:'https://pay.example.com/l/AB12CD'},
      languages:{
        fr:'Votre abonnement {{1}} se termine le {{2}}. Pour le renouveler ({{3}}), utilisez ce lien valable 48 h : {{4}}',
        en:'Your {{1}} subscription ends on {{2}}. To renew it ({{3}}), use this link, valid for 48 hours: {{4}}'
      }
    },
    read_only_notice:{
      name:'notify_read_only_notice_v1',
      params:['end_date','link'],
      examples:{end_date:'17/12/2026',link:'https://pay.example.com/l/AB12CD'},
      languages:{
        fr:'Votre abonnement a pris fin le {{1}}. Votre compte passe en lecture seule et vos données sont conservées. Pour le réactiver : {{2}}',
        en:'Your subscription ended on {{1}}. Your account is now read-only and your data is kept. To reactivate it: {{2}}'
      }
    },
    payment_confirmation:{
      name:'notify_payment_confirmation_v1',
      params:['amount','end_date','reference'],
      examples:{amount:'3 000 XAF',end_date:'17/01/2027',reference:'PAY-AB12CD'},
      languages:{
        fr:'Paiement de {{1}} reçu, merci. Votre abonnement est actif jusqu\'au {{2}}. Référence : {{3}}',
        en:'Payment of {{1}} received, thank you. Your subscription is active until {{2}}. Reference: {{3}}'
      }
    }
  } satisfies Record<TemplateName,TemplateDefinition>
} as const;

export const TEMPLATE_NAMES=Object.keys(UTILITY_TEMPLATES.templates) as TemplateName[];
export function isTemplateName(value:unknown):value is TemplateName {
  return typeof value==='string'&&Object.hasOwn(UTILITY_TEMPLATES.templates,value);
}
/** Meta rejects newlines, tabs and 5+ spaces in variables; values are bounded. */
export function validParam(value:unknown):value is string {
  return typeof value==='string'&&value.trim().length>0&&value.length<=250&&!/[\r\n\t]/.test(value)&&!/ {5}/.test(value);
}
/** Ordered positional values, or the name of the first missing/invalid parameter. */
export function templateValues(name:TemplateName,params:unknown):{values:string[]}|{invalid:string} {
  const def=UTILITY_TEMPLATES.templates[name] as TemplateDefinition;
  const p=params&&typeof params==='object'&&!Array.isArray(params)?params as Record<string,unknown>:{};
  const unknown=Object.keys(p).find(k=>!def.params.includes(k));
  if(unknown)return {invalid:unknown};
  const values:string[]=[];
  for(const key of def.params){
    const v=typeof p[key]==='number'&&Number.isFinite(p[key])?String(p[key]):p[key];
    if(!validParam(v))return {invalid:key};
    values.push(v);
  }
  return {values};
}
export function renderTemplate(name:TemplateName,locale:Locale,values:readonly string[]):string {
  const def=UTILITY_TEMPLATES.templates[name] as TemplateDefinition;
  return def.languages[locale].replace(/\{\{(\d)\}\}/g,(_,i:string)=>values[Number(i)-1]??'');
}
