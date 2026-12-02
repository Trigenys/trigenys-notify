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
