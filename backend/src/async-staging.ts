import {logAsyncHealth,logBrokerHealth} from '../../src/core/async-observability.js';
import {consumeAsyncBatch,pumpAsyncOutbox,type QueueBindings} from '../../src/core/async-queue-transport.js';
import type {NotifyDatabase} from '../../src/core/group-routing.js';
import type {DeliveryClaim,DeliveryOutcome} from '../../src/core/async-outbox.js';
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
export async function executeSynthetic(claim:DeliveryClaim):Promise<DeliveryOutcome>{
  if(claim.project!=='fixture'||claim.channel!=='telegram')return {kind:'dead'};
  return {kind:'accepted'};
}
export default {
  fetch():Response{return new Response('Not found',{status:404});},
  async queue(batch:MessageBatch<unknown>,env:Env):Promise<void>{
    if(env.NOTIFY_ASYNC_STAGING_ENABLED!=='true'){batch.retryAll({delaySeconds:60});return;}
    const stats=await consumeAsyncBatch(env.NOTIFY_DB,batch,executeSynthetic);
    console.info('notify.async_batch',stats);
  },
  async scheduled(_event:ScheduledController,env:Env):Promise<void>{
    if(env.NOTIFY_ASYNC_STAGING_ENABLED!=='true')return;
    try{
      const stats=await pumpAsyncOutbox(env.NOTIFY_DB,{critical:env.NOTIFY_ASYNC_CRITICAL,
        transactional:env.NOTIFY_ASYNC_TRANSACTIONAL,bulk:env.NOTIFY_ASYNC_BULK});
      console.info('notify.async_pump',stats);
    }catch{console.warn('notify.async_pump_unavailable');}
    await Promise.all([logAsyncHealth(env.NOTIFY_DB),logBrokerHealth({critical:env.NOTIFY_ASYNC_CRITICAL,
      transactional:env.NOTIFY_ASYNC_TRANSACTIONAL,bulk:env.NOTIFY_ASYNC_BULK})]);
  }
} satisfies ExportedHandler<Env>;
