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


### Hosted publisher fairness and partial index reuse — 2026-12-03

PR #135 merged ecf6a7c0e63f865b8fe01c4f307d8e2dd12b4177; PR CI 47175275804 and main CI 47176567683 passed. Actual hosted D1 regression publisher-135:1796323331082: exact checked-in publishDue function with TypeScript signature/generic erasure and a narrow D1 HTTP bridge, synthetic recording sink in place of queue.send. Isolated staging flag false throughout, no schedule/public/preview, pinned deployment 712022e2-9821-4550-a8a5-994fc65015fc, sources 0/0/0, historical DLQs 2/2/59. Seed 6 noisy, 2 quiet A and 2 quiet B due jobs plus 3 deferred quiet A and 1 expired quiet B (14 total). Six selections exactly noisy/A/B/noisy/A/B; no failure, all four ineligible excluded, exact publication bookkeeping verified. Actual selector rows_read 153/134/124/116/97/87 (711 total), 3 rows_written each. All 14 owned fixtures expired and scrubbed at 1796323356867, zero active jobs. No broker publication or Worker invocation in this test. It qualifies the real algorithm's SQL and synthetic sink on hosted D1, not hosted scheduler-to-broker end-to-end operation.

Research: [SQLite partial indexes](https://www.sqlite.org/partialindex.html) explains why implication of a partial-index predicate matters to the optimizer; [Cloudflare D1 use indexes](https://developers.cloudflare.com/d1/best-practices/use-indexes/) and [query analysis](https://developers.cloudflare.com/d1/observability/find-expensive-queries/) recommend measuring rows read/written and duration rather than inferring cost from an index alone. [AWS SQS Fair Queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-fair-queues.html) motivates quiet-tenant latency protection, not a guarantee of this heuristic.

Observed staging has 1056 terminal records before comparison (937 accepted, 116 expired, 3 uncertain), and existing idx_notify_async_active_project_lane on (project,priority,state,publish_after_ms) WHERE state IN ('pending','sending'). Actual D1 EXPLAIN QUERY PLAN: before, correlated subquery searched sqlite_autoindex_notify_async_jobs_1 (project=?); after adding logically redundant active.state IN ('pending','sending'), it searched idx_notify_async_active_project_lane (project=? AND priority=? AND state=?). Candidate index and temporary sort unchanged. No new migration.

Paired SQL comparison publisher-index-135:1796323451680: same 14 new owned fixtures, same logical clock, same selection and finish statements except predicate, simulated sink only, reset exact six selected fixture publication timestamps between variants and verify reset. No actual broker send, no real delivery replay. Both variants selected identical six composite identities and same order. Account-day D1 adaptive preflight 52479 read, 12426 written (not cost attribution). D1 response meta for six selection UPDATEs only:

| Variant | rows_read | rows_written | SQL duration total ms |
|---|---:|---:|---:|
| Original | 947 | 18 | 2.5727 |
| Explicit active predicate | 470 | 18 | 3.3165 |

Per-selection read counts original 205/180/165/154/129/114, improved 103/92/82/75/64/54. Reads reduced 50.37%, writes unchanged, SQL duration not improved in this small sample. These are D1 statement metadata, not end-to-end latency or a dollar savings guarantee. No claim of general scaling from one scenario. Cleanup 1796323488043: all 14 fixtures expired/scrubbed and tokens cleared, active 0, flag false, sources 0/0/0, historical DLQs 2/2/59 preserved. No new index, secret, cron, infrastructure or production change. Optimize the existing query with explicit predicate and add a real SQLite plan regression alongside existing semantic fairness tests. CI pending; hosted end-to-end native scheduled publication, admission-authenticated producer test, sustained multi-tenant fairness and real provider pilot remain open.
