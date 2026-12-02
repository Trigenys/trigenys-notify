# Async queue transport — staging plan

NTF-04/05/06 initial transport slice. No production queue bindings or live sends.

The core `async-queue-transport.ts` accepts Cloudflare-compatible message and producer interfaces. The eventual Worker will call `pumpAsyncOutbox` from an authorized scheduler and `consumeAsyncBatch` from the queue handler, injecting a real, policy-aware channel executor. Do not bind the production Worker before that executor and authenticated v2 ingress exist.

## Queue topology (proposed staging settings)

| Queue | DLQ | Max batch | Max wait (s) | Max concurrency | Broker retries |
|---|---|---:|---:|---:|---:|
| notify-async-critical-staging | notify-async-critical-staging-dlq | 5 | 1 | 2 | 3 |
| notify-async-transactional-staging | notify-async-transactional-staging-dlq | 5 | 2 | 2 | 3 |
| notify-async-bulk-staging | notify-async-bulk-staging-dlq | 5 | 5 | 1 | 3 |

Settings are conservative proposals, not measured capacity guarantees. All staging queues must target an isolated staging environment with no live credentials or traffic for the synthetic tests. Use the current Wrangler schema (producers and consumers under queues, with dead_letter_queue). Do not configure automatic DLQ replay or a real provider until the security and resilience gates pass.

## Acknowledgment and failure semantics

- The queue holds only the four-field job reference; D1 is authoritative.
- Valid messages receive individual acknowledgment only after a successful D1 state decision. A null claim means the job is either already claimed, terminal, absent, or not currently due; pending jobs remain eligible for outbox reconciliation.
- Unknown/mismatched queue or malformed reference receives a broker retry and eventually DLQ if configured; no provider call.
- Database failure receives a broker retry. Failure after a provider call may leave a sending lease; expiry reconciles it to uncertain, never blindly resends.
- A proven safe provider rejection is persisted as delayed pending, then the broker message is acknowledged. The outbox republishes when due; broker retries and delivery retries are separate budgets.
- Provider exceptions become uncertain. Terminal provider failures are D1 outcomes, not necessarily broker DLQ records.
- DLQ inspection and authorized replay, pending age alarms, tenant fairness, shared-provider concurrency admission and retry jitter are separate required gates. Without them this transport is not production-ready.

## Remaining integration

1. Authenticated v2 intake with current channel policy validation, server-assigned priority, encrypted payload and stable fingerprint keys, and tenant admission.
2. A real adapter executor, with policy, provider identity and expiry rechecked immediately before send. Reuse existing channel transport and receipts without duplicating logical sends; map provider results conservatively.
3. Worker bindings and scheduler: immediate publish after durable intake plus bounded recurring reconciliation. Test critical expiry and recovery against scheduler frequency; do not rely on the existing five-minute cron for short-lived OTPs.
4. Provision staging queues/DLQs, apply migration 0010 to isolated staging D1, validate actual broker ack/retry behavior, and run load/fault injection tests without real customer messages.
5. Confirm quotas, cost and retention; implement DLQ inspection, alerts and controlled canary before production.

References: [JavaScript APIs](https://developers.cloudflare.com/queues/configuration/javascript-apis/), [Batching and retries](https://developers.cloudflare.com/queues/configuration/batching-retries/), [Configure Queues](https://developers.cloudflare.com/queues/configuration/configure-queues/).
