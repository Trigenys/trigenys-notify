import {readFileSync} from 'node:fs';
import {createStagingOperatorService} from './async-operator-service.js';
import type {ReplayRequest} from '../../src/core/async-dlq-replay.js';
import type {OperatorPolicy} from '../../src/core/async-operator.js';

async function main(){
  const action=process.argv[2];
  const file=process.env.NOTIFY_OPERATOR_POLICY_FILE;
  const token=process.env.NOTIFY_OPERATOR_ACCESS_TOKEN,cloudflareToken=process.env.CLOUDFLARE_API_TOKEN;
  if((action!=='inspect'&&action!=='rearm')||!file||!token||!cloudflareToken)throw Error('OPERATOR_CONFIG_REQUIRED');
  const policyRaw=readFileSync(file,'utf8'),requestRaw=readFileSync(0,'utf8');
  if(policyRaw.length>65536||requestRaw.length>8192)throw Error('OPERATOR_INPUT_TOO_LARGE');
  const policy=JSON.parse(policyRaw) as OperatorPolicy;
  const request=JSON.parse(requestRaw) as ReplayRequest;
  const service=createStagingOperatorService({policy,cloudflareToken});
  const result=await service(token,action,request);
  console.log(JSON.stringify(result));
}
main().catch(()=>{
  // No raw errors, credentials, message body or identifiers in failure logs.
  console.error('notify.operator_operation_denied_or_unavailable');
  process.exitCode=1;
});
