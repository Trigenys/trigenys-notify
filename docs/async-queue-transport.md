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


### Multi-tenant fairness — eligible outstanding work (2026-12-03)

Research: [Google SRE Handling Overload](https://sre.google/sre-book/handling-overload/) motivates per-customer and priority quotas; [AWS SQS fair queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-fair-queues-detailed.html) prioritizes quiet tenants when noisy neighbors occupy capacity; [AWS fairness in multi-tenant systems](https://builder.aws.com/content/3Eupj3d2bo4fEvlzYbICMZNhQ3B/fairness-in-multi-tenant-systems) motivates predictable per-tenant behavior. Shreedhar and Varghese's [Deficit Round Robin technical report](https://repository.library.washu.edu/cse_research/339/) motivates accounting for unequal service cost rather than merely equal message counts; consulted the report abstract, not a full scientific review. These are design inputs, not claims that Cloudflare Queues offers SQS fairness or that Notify implements DRR.

The existing SQL publisher selects a tenant with the fewest outstanding same-lane references. Previously any pending row with publish_after_ms in the future contributed to pressure, even when due_at_ms was in the future (safe provider deferral) or expiry already passed. This could unfairly postpone a quiet tenant's eligible message. Count only pending rows that are due, unexpired and currently publication-suppressed; retain sending rows because they hold capacity until reconciled. Preserve bounded batch limit, exact identity, existing admission caps, critical reserve, per-tenant and per-lane concurrency, delivery fencing and ordering tie-breaks. This is an approximate outstanding-work heuristic (not proof of broker presence, strict fairness or latency guarantees); service-cost weighting and formal fairness metrics need measured workloads.

Tests: deferred and expired pending work does not penalize quiet tenants; same event ID across projects remains isolated; 90 Bulk jobs saturate the default noncritical admission cap while two other tenants still enter and Critical reserve remains usable; publication order alternates at a deterministic mocked broker boundary. The isolated synthetic executor now explicitly accepts fixture, fixture-noisy, fixture-quiet-a and fixture-quiet-b only for Telegram; every other project/channel remains dead with no real provider. No live API allowlist change. Actual local workerd smoke added for scheduled publication and native emulator queue consumption with 6 noisy + 1 + 1 quiet jobs and one denied fixture, shared event ID across tenants, repeated references fenced. CI pending. Hosted multi-tenant experiment remains open until exact merged build is deployed and bounded readback proves isolation. Do not interpret local broker tests as production throughput or real authenticated intake qualification.

No new infrastructure, secrets, schedule or production deployment.
