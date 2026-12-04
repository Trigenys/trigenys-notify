import {logAsyncHealth,logBrokerHealth} from '../../src/core/async-observability.js';
import {consumeAsyncBatch,pumpAsyncOutbox,type QueueBindings} from '../../src/core/async-queue-transport.js';
import type {NotifyDatabase} from '../../src/core/group-routing.js';
import type {DeliveryClaim,DeliveryOutcome} from '../../src/core/async-outbox.js';
import {parseEnduranceWindow,admitScheduledEndurance,duplicateEnduranceBindings} from './async-staging-endurance.js';
interface Env {
  NOTIFY_DB:NotifyDatabase;
  NOTIFY_ASYNC_CRITICAL:QueueBindings['critical'];
  NOTIFY_ASYNC_TRANSACTIONAL:QueueBindings['transactional'];
  NOTIFY_ASYNC_BULK:QueueBindings['bulk'];
  NOTIFY_ASYNC_STAGING_ENABLED?:string;
}
/** This worker is deliberately not the live Notify API. No network transport,
 * client credentials, public routes, or provider bindings. A synthetic job is
 * accepted only inside the staging ledger; never claim real provider delivery. */
const syntheticProjects=new Set(['fixture','fixture-noisy','fixture-quiet-a','fixture-quiet-b']);
export async function executeSynthetic(claim:DeliveryClaim):Promise<DeliveryOutcome>{
  if(!syntheticProjects.has(claim.project)||claim.channel!=='telegram')return {kind:'dead'};
  return {kind:'accepted'};
}
// Keep the existing five bindings. Manual queue smoke can still use "true";
// scheduled qualification requires a short, explicit UTC epoch deadline.
// A forgotten temporary trigger cannot keep publishing after the window.
const MAX_QUALIFICATION_WINDOW_MS=45*60*1000;
function timedWindow(value:string|undefined,now=Date.now()):boolean{
  if(!value||!/^until:[0-9]{13}$/.test(value))return false;
  const deadline=Number(value.slice(6));
  return Number.isSafeInteger(deadline)&&deadline>now&&deadline-now<=MAX_QUALIFICATION_WINDOW_MS;
}
export default {
  fetch():Response{return new Response('Not found',{status:404});},
  async queue(batch:MessageBatch<unknown>,env:Env):Promise<void>{
    if(env.NOTIFY_ASYNC_STAGING_ENABLED!=='true'&&!timedWindow(env.NOTIFY_ASYNC_STAGING_ENABLED)&&!parseEnduranceWindow(env.NOTIFY_ASYNC_STAGING_ENABLED)){
      // Diagnose an inactive invocation without exposing the activation value,
      // reference body, event ID, recipient or credential. Behavior unchanged.
      const value=env.NOTIFY_ASYNC_STAGING_ENABLED;
      const reason=!value||value==='false'?'disabled':
        /^until:[0-9]{13}$/.test(value)&&Number(value.slice(6))<=Date.now()?'expired':'invalid_window';
      console.warn('notify.async_staging_inactive',{queue:batch.queue,batchSize:batch.messages.length,reason,retryDelaySeconds:60});
      batch.retryAll({delaySeconds:60});return;
    }
    const stats=await consumeAsyncBatch(env.NOTIFY_DB,batch,executeSynthetic,Date.now,undefined,()=>performance.now());
    console.info('notify.async_batch',stats);
  },
  async scheduled(event:ScheduledController,env:Env):Promise<void>{
    const startedAt=Date.now();
    // Correlate a specific invocation even when the same nominal tick is retried.
    // Never log activation values, raw errors, job identifiers or payloads.
    const tickId=crypto.randomUUID();
    const scheduledAt=Number.isSafeInteger(event.scheduledTime)&&event.scheduledTime>0?event.scheduledTime:null;
    const tick={tickId,scheduledAt,startedAt};
    const campaign=parseEnduranceWindow(env.NOTIFY_ASYNC_STAGING_ENABLED,startedAt);
    if(!timedWindow(env.NOTIFY_ASYNC_STAGING_ENABLED,startedAt)&&!campaign){
      console.info('notify.async_pump_tick',{...tick,phase:'skipped',reason:'inactive_window'});
      return;
    }
    console.info('notify.async_pump_tick',{...tick,phase:'started'});
    const queues={critical:env.NOTIFY_ASYNC_CRITICAL,transactional:env.NOTIFY_ASYNC_TRANSACTIONAL,bulk:env.NOTIFY_ASYNC_BULK};
    let failed=false;
    try{
      let canPump=true;
      if(campaign){
        const slot=await admitScheduledEndurance(env.NOTIFY_DB,campaign,event.scheduledTime,startedAt);
        console.info('notify.async_endurance_slot',slot);
        canPump=slot.canPump;
        failed=slot.status==='aborted';
      }
      const stats=canPump?await pumpAsyncOutbox(env.NOTIFY_DB,campaign?duplicateEnduranceBindings(queues):queues):null;
      console.info('notify.async_pump',stats);
      failed=failed||(stats?.lanes.some(lane=>'error' in lane||lane.failed>0)??false);
    }catch{
      failed=true;
      console.warn('notify.async_pump_unavailable');
    }
    const health=await Promise.allSettled([logAsyncHealth(env.NOTIFY_DB),logBrokerHealth(queues)]);
    console.info('notify.async_pump_tick',{...tick,phase:'finished',outcome:failed?'failed':'completed',
      elapsedMs:Math.max(0,Date.now()-startedAt),healthUnavailable:health[0].status==='rejected'||health[0].value===null,
      brokerObservationIncomplete:health[1].status==='rejected'||health[1].value.lanes.some(l=>!l.available||l.oldestAgeMs===null)});
    // Preserve successful lanes and existing outbox retries; report partial or
    // total publication failure to the native scheduled invocation history.
    // Never expose raw D1 or broker exceptions.
    if(failed)throw Error('STAGING_ASYNC_PUMP_FAILED');
  }
} satisfies ExportedHandler<Env>;
