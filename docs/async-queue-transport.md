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


### Hosted publisher-to-broker-to-consumer regression — 2026-12-03

PR #136 merged 9a2fabbab1b98be6496d102f308c1b0492fa8dbf; PR CI 47177550503 and main CI 47178047482 passed. PR #137 merged 29a7b82eb7bd0d3b59ee4ca1e6176d80954748a4; PR CI 47178154300 and main CI 47178571176 passed. PR logs verify actual v2 admission saturation/isolation core test and local workerd authenticated multi-tenant smoke: distinct keys, cross-tenant denial, shared event ID, duplicates fenced, two synthetic outbound calls. Those are local authenticated API proofs, not hosted real-producer credentials.

Existing controlled Cloudflare build 93ef79fa-e915-463d-8306-b1b03ffe06c6 succeeded for exact #136 commit. Deployment fc1beaa4-c6b3-4c89-bce8-ed1131104a46, version c7540563-24d8-42ce-8783-6d34df9d85a0, 100%. Run publisher-broker-136:1796324035176 with expiry 1796324215176; start deployment/version pinned, five exact bindings, source queues empty, DLQs 2/2/59, no public/preview/cron, Bulk consumer concurrency 1, flag false initially. Account-day adaptive preflight queues 3055 billable operations, D1 62495 reads/12913 writes, Worker 6317 requests; these account-wide observations are not invoice attribution. Temporarily activated until start+240000; active deployment ca8e43d7-d977-4d95-93f6-793a6a88bdf6, version 0d35f988-7fb1-4734-b976-75eed1843362.

Reused exact checked-in publishDue logic with erased TS signature/generic, constants and row conversion from source, narrow hosted D1 HTTP adapter and actual native Queue HTTP producer, not simulated sink. Seven owned fixtures derived from SHA-256(runId:project:index): two due each for fixture-noisy, fixture-quiet-a, fixture-quiet-b; one additional deferred quiet A due start+120000. The project names are synthetic; due demand in this run is equal, not a noisy-neighbor saturation test. No authenticated HTTP intake or native scheduled invocation was used. Six selections/publications, zero failures, order noisy/A/B/noisy/A/B. Actual deployed consumer processed all six once. Deferred row remained pending with zero attempts and original due/publish times before controlled expiry and scrub. Publication start 1796324043305, drain proof 1796324060569. Acceptance latency ms per project: noisy 6705/13342, quiet A 7076/13691, quiet B 7429/14052. Tiny observations, not population p95, pure queue dwell, or provider delivery.

D1 selection UPDATE metadata reads 45/38/30/24/15/8 (160 total), writes 3 each (18 total). Different fixture/consumer timing from prior paired 947→470 experiment, so do not infer an additional comparative percentage. Research [Cloudflare D1 conditional atomic updates](https://developers.cloudflare.com/d1/best-practices/query-d1/), [D1 metrics](https://developers.cloudflare.com/d1/observability/metrics-analytics/), [Queues delivery order](https://developers.cloudflare.com/queues/reference/how-queues-works/), [AWS transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html) and [D1 retry guidance](https://developers.cloudflare.com/d1/best-practices/retry-queries/) supports conditional state transitions and separate publication/consumption evidence; broker delivery is at least once and order is not guaranteed. Selected order is not a general delivery-order claim.

Independent readback 1796324100570: seven exact identities, six accepted/attempts=1, one expired/attempts=0, all scrubbed, cleared publication/delivery tokens and deadlines, exact expiry. Two visible untruncated native batch logs from active version sum to acked=6, claimed=6, retried=0, uncertain=0, staleReconciled=0, contended=0, all six failure counters zero; visibility is sample-only. Disabled at 1796324071623; final deployment 77034052-803f-4bed-a2f7-c9e1b54be048, flag false, five bindings, sources 0/0/0, historical DLQs 2/2/59, active=0, no schedules/public/preview. No replay/purge/provider/production change/new infrastructure or secret. This closes the bounded hosted publisher-to-broker-to-consumer bridge regression, not native Worker scheduled execution, sustained uneven multi-tenant load or authenticated hosted producer pilot. Retain those gates and the original Bulk slow-operation investigation.
