import {createHash} from 'node:crypto';
import {makeTrace} from './async-open-trace.mjs';
import {makeWave} from './async-endurance.mjs';

/** Fixed, small prolonged profile. Existing short-trace limits stay unchanged.
 * The native scheduled handler owns admissions independently of consumer
 * completion. No provider or public endpoint. */
export function makeNativeEndurancePlan(runId){
 const trace=makeTrace(runId,24);
 const slots=trace.map((refs,slot)=>({slot,refs:slot%6?refs:[...refs,...['critical','transactional'].map(priority=>({
  project:'fixture',channel:'telegram',priority,eventId:createHash('sha256').update(runId+':witness:'+slot+':'+priority).digest('hex')
 }))]}));
 return {schemaVersion:1,runId,slots,warmup:makeWave(runId,0),intervalMs:60000,maxLatenessMs:15000,
  observationMs:24*60000,stopAfterStartMs:27*60000,
  measuredJobs:104,totalJobs:107,totalReferences:214,objectivesMs:{critical:30000,transactional:120000,bulk:600000}};
}

