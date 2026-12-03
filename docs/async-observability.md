# Async observability — NTF-08

Reuse native Workers structured logs and existing scheduling; no extra service, cron, or alert destination provisioned. The async pipeline remains disabled in production.

## Signals and initial thresholds

- `notify.async_batch`: count acked, retried, claimed, uncertain for each consumer batch.
- `notify.async_pump`: reconciliation and publish outcome per priority.
- `notify.async_health`: aggregate D1 pending/sending/due, expired pending, stale claims, oldest due age, recent terminal outcomes (five-minute window), and mean age of accepted jobs. Acceptance age is based on the event creation timestamp, not provider delivery or broker latency.
- `notify.async_health_signal`: backlog due age >=30 seconds critical, 120 seconds transactional, 600 seconds bulk; capacity pressure >=80% of lane cap; expired pending, stale claims, uncertain outcomes, terminal failures.
- `notify.async_health_unavailable`: fixed diagnostic if health query fails. No payload, recipient, event ID, tenant identity or exception details logged.

Thresholds are preliminary, not SLOs. Existing production cron is five minutes; this cannot promise a 30-second detection time. Dedicated staging has no cron configured. Native broker depth/oldest message age, DLQ arrival, actual provider responses, costs and external alarm delivery still need integration and verification. Job-ledger counters are not Cloudflare broker counters. Logs alone are not operator notifications.

Migration 0012 adds a partial recent-terminal index; verify query plan and D1 read cost under load. Migration 0011 was applied to the isolated staging D1 and both indexes verified on 2026-12-02; neither migration applied to live D1 by this work. Staging synthetic flag remains disabled.

## Runbook

1. On backlog age/capacity pressure check producer rate, queue backlog age, due jobs and claim contention. Do not delete accepted jobs to create space.
2. On stale claims or uncertain outcomes inspect receipts and provider evidence; never blindly replay.
3. On terminal failures distinguish expiry, permanent refusal and transport DLQ; verify authorization and expiry before any replay.
4. On unavailable health check inspect Worker/D1 access, migrations and execution logs.
5. Before live rollout configure independent operator alerts using existing approved infrastructure (avoid recursive Notify failure alerts); verify delivery, deduplication, escalation and recovery in staging. Measure queue age and DLQ metrics from Cloudflare, and account costs. Set retention and thresholds from benchmarks.

No new recurring monitoring or scheduled task is created by this change.

## Native broker metrics — NTF-08 second slice

Use the existing three producer bindings' metrics() method on the existing enabled async reconciliation path. Emit notify.broker_health and notify.broker_health_signal separately from D1 health; missing API support, failed calls and unknown oldest timestamps are explicit. No new Worker credential or scheduled job. Stage config remains disabled and no cron is added. Runtime compatibility still requires a remote enabled synthetic test.

For all six staging queues, including DLQs, use the on-demand read-only command from backend:
`npm run ops:async-broker-health`
It uses an existing authorized CLOUDFLARE_API_TOKEN from the operator's environment (Queues Read), discovers the six exact queue names from the staging topology and only performs GET requests. Never put the token in a Worker, repository or logs. Exit 0 = complete/no signal, 1 = unavailable or unknown age, 2 = complete with incident signal. No destructive peek, pull, ack or replay. No notification is sent by the command. Native metric API reference: https://developers.cloudflare.com/queues/observability/metrics/.

Remote snapshot 2026-12-02: all three principal queues empty; critical and bulk DLQ empty; transactional DLQ count 1 / 141 bytes, retained intentionally from the earlier misrouting test. Cloudflare returned oldest timestamp 0 for that nonempty DLQ; its age is unknown, not zero. Migration 0012 applied and index verified on isolated staging D1 only. No synthetic worker activation or real notification.

Account alert capability audit: Workers Observability alerts and custom analytics are listed; email and webhooks are eligible, PagerDuty is not. No dedicated Queues alert type is listed. Existing account policies cover billing and token security. No existing Notify-specific external alert policy was found. The exposed Cloudflare API has no monitor-creation endpoint for the log-query monitor required here. Do not claim that external alarms are operational merely because logs or alert destinations are available. Native Monitor configuration and an end-to-end test with an approved independent operator destination remain gates. No account-wide policy created, no destination copied or new token generated. Historical billable operations and cost telemetry remain to be measured through GraphQL.

## Native SQL monitors — 2026-12-02

The public custom_analytics notification policy API supports SQL API selectors. Four actual stage-scoped monitors created, enabled and read back using existing operator email destination. Source: https://developers.cloudflare.com/notifications/monitors/ and https://developers.cloudflare.com/api/resources/alerting/subresources/policies/methods/create/. Evaluation 5 minutes, repeat 1h; thresholds count any matching sampled operation in last 5 minutes. Dedicated exact queue IDs, no account-wide filters. No additional Worker, credential or VPS service.

- DLQ writes to the three staging DLQs: e458a310b8ec40ec975af5e039d8a48c, any write.
- Critical: 26091b18c055405a9dc2e69ca5b57014, observed lag >= 30s OR sampled backlog >= 25.
- Transactional: eea2cbac3c6c42a1b711e110d71f2a3d, lag >= 120s OR backlog >= 100.
- Bulk: 16e57130a2a34957b26434328c20d6ca, lag >= 600s OR backlog >= 250.

All four exact SQL queries passed the account SQL API; initial value zero. The combined three-lane SQL exceeded the parser recursion limit, so separate scoped queries were used. These are provisional staging thresholds; sampled operation events do not guarantee continuous depth measurement, and a completely silent stalled broker will not emit a sample. Existing realtime REST metrics and D1 health must complement them. Test notification and actual threshold evaluation are separate evidence. Retain intentional DLQ fixtures; no purge.

## Silent-stall diagnostics — 2026-12-03

On-demand `node scripts/async-stall-diagnostics.mjs` from backend, using existing authorized Cloudflare credential (D1 read and Queue/Worker metadata read). Reuses existing broker metrics adapter and thresholds, pins isolated account/database, reads only aggregated due jobs via SELECT and native queue/settings APIs. Two observations separated by 30 seconds distinguish suspected persistent outbox stall (unchanged oldest due timestamp, no progress in due count and empty broker) and suspected broker stall (unchanged oldest broker timestamp, no backlog reduction). Disabled staging is not an incident. Unknown metrics remain incomplete. These are aggregate indicators, not proof of identity-level stagnation or absence of delivery. Exit 0 no stall signal, 1 incomplete/unavailable, 2 suspected stall; DLQ signals reported separately. No credentials or payload logged, no replay, no new scheduler or alert destination. Direct read-only remote baseline on 2026-12-03: zero eligible D1 pending jobs, three source queues empty. This is not a positive stall test. Automatic independent monitoring and alert lifecycle require integration with an approved existing external monitor; do not claim it is configured. Storage adapter #108 merged at 750876e, post-merge CI 47104010703 succeeded.

Review correction: publication eligibility matches the outbox predicate (due_at_ms and publish_after_ms both elapsed; not expired); oldest age starts at the later of those deadlines, not original due time. Deliberately deferred republish/lease windows are not stalls. The exact corrected SELECT ran successfully on actual isolated D1 against a read-only CTE containing a deferred, eligible, expired and terminal fixture; only the eligible row was returned, with age 1000ms. The actual ledger returned no eligible rows. No synthetic data persisted and no live flag changed. This proves SQL behavior, not the full remote two-sample positive detection or automatic alert lifecycle.

## NTF-08 — controlled remote outbox stall — 2026-12-03

PR #109 merged as 2325455cb6d04ed9cd290cdd91567010e87cdcd6; CI 47104761846 and post-merge CI 47105221726 succeeded. Actual isolated staging D1 and native queue metrics; exact five bindings, disabled public/preview URLs, no cron, no active jobs, empty source queues at preflight. One synthetic Critical fixture (event suffix 0109) seeded with no real recipient/provider data and bounded timed staging activation; no publication or cron. Observation A 1796300730236: one publication-eligible job, oldest eligibility 1796300666724 (63512 ms), three empty source queues. Observation B 1796300760236: same oldest eligibility, one eligible job, all three queues empty, active flag unchanged, interval 30000 ms, age 93512 ms. Same diagnostic predicate applied in authorized Cloudflare control-plane execution returned suspected outbox stall. This is actual remote data and predicate verification, not a direct execution of the token-based Node CLI, independent automated alert delivery, broker-stall positive test, or a production incident. Cleanup: exact fixture expired and payload scrubbed, attempts=0, flag false, zero active jobs, three empty source queues, zero schedules. Existing DLQs untouched. No provider delivery, production mutation, new secret or resource.

### Diagnostic scope correction — 2026-12-03

The queue-consumer flag and the scheduled pump are separate capabilities. Manual `true` permits queue consumption but never the scheduled handler; a bounded `until:` window permits the scheduled handler only when a native schedule exists. Two persistent due-work observations with a timed window and no schedule now produce OUTBOX_PUMP_UNSCHEDULED, not SUSPECTED_OUTBOX_STALL. The earlier controlled outbox experiment deliberately had no cron; retain its SQL and two-sample evidence but reclassify it as the unscheduled-pump case. A positive stalled scheduled-pump experiment remains open. Broker stall correlation uses the validated native oldest-message timestamp itself, not a reconstructed timestamp derived from a different API response clock. Age is computed at response time; D1 eligibility keeps its query-time timestamp. Samples exceeding ten seconds are rejected. Incomplete telemetry remains incomplete; no threshold relaxation. No new schedule, secret or provider traffic. CI and a read-only baseline check are required; positive real broker stall and independent automated alert delivery remain open.
