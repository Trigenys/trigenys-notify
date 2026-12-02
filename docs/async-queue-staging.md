# Isolated asynchronous staging (NTF-04/05)

2026-12-02: PR #84 merged after all gates passed. Cloudflare resources created and verified in the Notify account:
- notify-async-critical-staging (68219d148849479bbb2f5d79dc42c885), DLQ (71f01ea33531443ca73346577192aa60).
- notify-async-transactional-staging (fde8a896f94843f59c24fd72f509bdeb), DLQ (519446e33a0843cea37b63b1c9c23db9).
- notify-async-bulk-staging (fa8f9ba1ae7f4d6f8283c1e93abbd2b8), DLQ (892d486101e24d45afccfdbdc4489560).
- D1 trigenys-notify-async-staging (6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad). Schema from migrations 0008, 0009 and 0010 applied directly through D1 API and verified; no live DB migration. This is a synthetic-only database; no full migration ledger or unrelated product tables provisioned.

Dedicated configuration: backend/wrangler.async-staging.jsonc. No workers.dev, preview URL, public API, real bot, client secret, or external network sender. The staging consumer is a synthetic executor, and starts disabled. Three producer and consumer bindings plus DLQ routing are declared, not active until deployment. The main Notify Worker configuration is unchanged.

Next validation:
1. Confirm CI passes, including isolated Wrangler dry-run.
2. Deploy only the dedicated staging worker through the existing controlled infrastructure workflow or verified Wrangler invocation, then enable synthetic testing. No automatic production rollout.
3. Seed synthetic encrypted jobs into the dedicated D1; inject duplicate references, malformed references, delays and failures through real Queues; verify state transitions, DLQ arrival and absence of external sends.
4. Record measured latency, operation costs, retention, and recovery evidence. Do not activate real product traffic before quota/fairness, alerts, retention and safe DLQ replay gates pass.

Idle queues do not by themselves imply a message operation charge; verify account plan and usage. Additional Worker/D1 execution is subject to account quotas and pricing. Do not claim zero overall cost or real provider delivery from the synthetic staging ledger.

## Remote broker evidence — 2026-12-02

PR #85 merged as `d3606270e2f1f377174a8a39f6b2671e2e86d8b3`. Dedicated Worker `trigenys-notify-async-staging` deployed from that exact commit using the existing AppFactory Workers Builds credential and repository connection; manual build `3e62252d-5e38-4d37-a89a-eb7f9c371122` succeeded. Trigger `0bc0c11b-1279-451f-86fd-67917f6f1bf7` is restricted to the dedicated deployment branch; normal main pushes do not trigger this additional build.

Verified workers.dev and preview URLs disabled; exactly five bindings (isolated D1, three queue producers, synthetic activation flag), no client/provider credentials. All three actual Cloudflare consumers are connected with batch size 5, retries 3, wait 1/2/5 seconds, concurrency 2/2/1 and the matching DLQ.

For this synthetic test only, the runtime staging flag was explicitly enabled; checked-in configuration remains false so redeployment defaults to disabled. No live product route or DB was changed.

Run ID 1796205929808: inserted three AES-GCM encrypted synthetic jobs directly in isolated D1, then sent two identical reference messages per priority to the real broker. This validates the remote queue-to-consumer-to-D1 path, not remote HTTP intake or real provider acceptance.

| Priority | Final state | D1 attempts | Payload cleared | Insertion-to-terminal |
|---|---|---:|---|---:|
| Critical | accepted (synthetic) | 1 | yes | 3789 ms |
| Transactional | accepted (synthetic) | 1 | yes | 7783 ms |
| Bulk | accepted (synthetic) | 1 | yes | 10130 ms |

All three distinct jobs reached terminal state and none recorded a second delivery attempt. These are one-off measurements, not a throughput or SLA claim. No real provider calls.

DLQ test submitted: critical reference from this run intentionally sent to the transactional queue. Expected: rejected by priority validation, retried, then routed to transactional DLQ without a new delivery attempt. Arrival has NOT yet been verified. The synthetic flag remains enabled to allow retries. No automatic DLQ replay, scheduled reconciliation or production activation is configured. Verify the DLQ result and disable the runtime synthetic flag when the test window is closed.

Remaining gates: remote fault injection and DLQ inspection/replay, quotas/fairness, metrics/alerts, load tests, retention policy and production opt-in.

## DLQ validation — confirmed 2026-12-02

Non-destructive peek of the actual transactional DLQ returned the intentionally misrouted critical reference, with source metadata identifying `notify-async-transactional-staging`. The original critical job remained accepted with exactly one attempt. The synthetic runtime flag has been reset to false and verified. The DLQ record is retained for inspection; no replay or purge performed.

## NTF-05/06 — bounded admission and fairness (implementation)

Initial fixed pilot limits, subject to measurement: 100 active jobs per project across lanes, 1,000 active jobs per lane across projects. The atomic conditional insert admits no new job beyond either bound; matching idempotent replay still returns its existing state and a conflicting replay returns 409. New submissions rejected for capacity receive HTTP 429 and Retry-After: 60, not durable acceptance. Producers must retain rejected jobs in their own outbox. Existing pending/sending jobs are not discarded to free space. Reconciliation remains necessary to release expired and stale jobs.

Publication favors projects with fewer outstanding publications or active claims in that lane; ties follow due time and creation order. This is a bounded fairness heuristic, not strict round robin or a guarantee of latency. Claims allow one active job per project per lane and 2/2/1 active jobs across the critical/transactional/bulk lanes respectively. Atomic SQL checks enforce these limits even with concurrent consumers. A blocked claim does not increment attempts; pending work remains in D1 for the reconciler. Current republish delay can increase latency under contention and must be tuned before live rollout. Caps apply to the asynchronous D1 pipeline only, not synchronous v1 sends or account-wide provider concurrency. Project is the current isolation boundary, not a future organization-level tenant hierarchy. Existing Telegram per-hour/per-recipient attempt controls still apply.

Migration 0011 adds partial indexes for active capacity queries. Not applied remotely in this PR. Four SQLite regression tests cover admission, replays, priority isolation, scheduling fairness and atomic concurrency. Actual D1/broker load testing, configurable per-tenant policy, rate-based intake limits and shared-provider concurrency budgets remain rollout gates.
