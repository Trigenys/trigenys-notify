import {summarizeLocalPhaseLogs} from './async-local-phase-log-summary.mjs';
// Local synthetic test evidence only. No Cloudflare client, credentials or activation.
const marker='notify.local_reconciliation_evidence ';
export function requireLocalQueueEvidence(log){
 if(typeof log!=='string'||log.length>10_000_000)throw Error('INVALID_LOCAL_LOG_INPUT');
 const records=log.split(/\r?\n/).filter(line=>line.startsWith(marker));
 if(records.length!==1)throw Error('LOCAL_RECONCILIATION_EVIDENCE_MISSING_OR_DUPLICATED');
 let evidence;
 try{evidence=JSON.parse(records[0].slice(marker.length));}catch{throw Error('LOCAL_RECONCILIATION_EVIDENCE_INVALID');}
 const expected={schema:1,scope:'LOCAL_SYNTHETIC',abandonedUncertain:1,pendingAccepted:1,attemptsUnchanged:true,payloadsScrubbed:true,tokensCleared:true,duplicatesUnchanged:true,activeAfter:0};
 if(!evidence||typeof evidence!=='object'||Array.isArray(evidence)||Object.keys(evidence).length!==Object.keys(expected).length||
    !Object.entries(expected).every(([k,v])=>evidence[k]===v))throw Error('LOCAL_RECONCILIATION_EVIDENCE_INVALID');
 const timing=summarizeLocalPhaseLogs(log);
 if(timing.coverage!=='ALL_PHASES_OBSERVED'||timing.invalidBlocks!==0||timing.invalidSamples!==0||timing.completeBlocks!==timing.blocks)
   throw Error('LOCAL_PHASE_EVIDENCE_INCOMPLETE');
 return {schema:1,scope:'LOCAL_SYNTHETIC_ONLY',status:'PASS',reconciliation:evidence,timing,hostedQualification:'NOT_ESTABLISHED'};
}
