# NTF-09 — Load and resilience qualification

2026-12-02. No live provider calls, production migration, recurring task, or new resource.

## Repeatable CI scenarios

The root test suite runs test/core/async-load-resilience.test.ts against real migration SQL and an isolated in-memory SQLite ledger, with a deterministic clock and a simulated queue transport:

- 300 accepted jobs, 10 projects, 100 jobs per priority; first Bulk publication attempt fails while Critical and Transactional continue. Recover the lane, pump bounded batches and inject each published reference twice. Assert 300 distinct executor invocations, one attempt each and all ciphertext cleared.
- 10 concurrent claims in Critical; exactly two claims allowed. Simulate worker disappearance, reconcile after lease expiry, verify uncertain state, fenced stale completion and no automatic repeat.
- 150 concurrent admissions for a single project: 100 accepted, 50 rejected; a separate project retains access to Bulk and Critical.

These are correctness and bounded-load regression tests, not a network throughput benchmark. SQLite is not a substitute for D1 concurrency, Cloudflare broker delivery or real provider limits.

## Remote qualification protocol

Use only the dedicated trigenys-notify-async-staging Worker, its five approved bindings, the isolated D1 database, and the three staging queues. Verify public and preview URLs disabled. No real credentials or recipient addresses. The synthetic executor accepts only project fixture and Telegram channel.

1. Deploy the CI-approved commit with the existing manual staging-only Workers Builds trigger. Build 4ba276fc-f4ad-40fc-a5a3-011c5e875722 requested for be25b40c815a22a9c9250009dab503a73d5b0e44. Verify success, exact deployment, bindings and disabled flag before enabling any test.
2. Run a small bounded smoke burst first (four jobs per lane, two reference messages per job). Record unique run identifiers, timestamps, counts, attempts and terminal states. Inspect only run-scoped rows and actual broker metrics. Do not poll indefinitely.
3. A pending job after contention is not proof of loss. D1 retains the job, but staging has no scheduled reconciler: test recovery with a deliberately bounded explicit republish after verifying state/expiry. Never replay sending/uncertain/terminal jobs as new work.
4. Capture elapsed times and compare lane-level behavior, without extrapolating SLA or maximum throughput from a small sample. If any gate fails, stop escalation; preserve evidence and investigate.
5. Confirm all run-scoped jobs terminal, then disable and verify the synthetic activation flag. Keep the previous intentional DLQ record; do not purge/replay it.
6. Higher-volume remote tests, real D1 admission under concurrency, provider throttling, stale leases and recovery must be measured separately. Confirm Cloudflare usage allowance before increasing volume.

Production exit gates remain provider budgets, per-tenant rate limits, independent alert delivery, retention, DLQ replay authorization and coordinated per-product canary/rollback.

## Remote bounded-burst evidence — 2026-12-02

PR #90 CI passed and merged as `07b79e03e520b2881c93aa27aeb91175c07eef4d`. Staging build `4ba276fc-f4ad-40fc-a5a3-011c5e875722` succeeded from `be25b40c815a22a9c9250009dab503a73d5b0e44`. Verified isolated D1 and three producers, no public or preview URLs, empty principal queues and disabled synthetic flag before activation.

First seed attempt failed with D1 "too many SQL variables" (108 bound parameters). No queue references were sent from that attempt. Corrected the seed into three batches of four rows (36 parameters per batch). Run 1796208281600: 12 encrypted synthetic jobs directly seeded in D1; 24 reference messages submitted (each job duplicated).

| Lane | Accepted (synthetic) | Attempts per job | Payload cleared | Insertion-to-terminal range |
|---|---:|---:|---:|---:|
| Critical | 4/4 | 1 | 4/4 | 3072–5035 ms |
| Transactional | 4/4 | 1 | 4/4 | 3004–4974 ms |
| Bulk | 4/4 | 1 | 4/4 | 3323–8902 ms |

Final readback: 12/12 accepted with one attempt and scrubbed payload, zero backlog in all three principal queues. Synthetic activation flag reset to false and verified. No real provider calls. Prior DLQ evidence retained untouched. Timing includes seed/publication overhead and is not broker-only latency or a capacity guarantee. This is a small remote burst, not a remote multi-tenant stress test; no real provider or HTTP admission exercised. Further escalation requires quota and cost verification.

## Bounded remote scheduler activation

For scheduler qualification only, use the existing staging activation binding with value `until:<13-digit UTC epoch milliseconds>`, no more than 45 minutes in the future. Manual queue-only qualification can still use `true`; it cannot activate the scheduled handler. Invalid, expired, and excessive windows are inert for scheduled work; queue processing also stops when a timed window expires. The runtime deadline is a fail-safe, not deletion of the Cloudflare trigger. Explicitly remove the temporary trigger and restore the flag to false, verify source queue metrics and scrub only owned pending fixtures. Allow the documented propagation interval before judging the remote scheduler. Native scheduled invocation must fail if D1 reconciliation fails or any lane publication fails, while preserving other lanes and outbox retry state. No raw exception output, no production change or new binding. CI workerd tests are not remote cron evidence.

## Sustained-load qualification — proposed bounded next test (NTF-09)

Do not use the live service or providers. Before execution, recheck isolated staging bindings, no public/preview URLs, no cron, no active jobs, three source queues empty, existing DLQ baseline, current deployment and account usage/headroom. Use existing queue and ledger adapters, no new infrastructure. Start with one warmup job per lane, then six bounded waves of 18 jobs (3 Critical, 3 Transactional, 12 Bulk), spaced at least 60 seconds apart, 108 measured jobs plus three warmup jobs total, two references per job maximum (222 references including warmup). Proposed maximum run 15 minutes and no escalation without measured usage and explicit budget review. Unique run-scoped IDs, synthetic fixture only, TTL within bounded timed activation. Stop on unexpected DLQ growth, unknown metrics, duplicate attempt, terminal failure, authorization/config drift, or backlog not draining before next wave; do not add work on failure. Record per-wave enqueue-to-terminal p50/p95/max, counts, attempts, scrubbed payloads, backlog, D1 eligibility and before/after account usage. Critical provisional p95 <=30s per wave, transactional <=120s, bulk <=600s, all accepted exactly once, no new DLQ; these are test objectives not production SLOs. Never erase unrelated rows or purge queues. End with exact fixture cleanup/terminal proof, flag false, zero source backlogs and active jobs, schedules unchanged. This limited endurance trial is not a production capacity claim or a real provider test. Not yet executed; execution must use a bounded operator runner with cleanup and no credential exposure.

### Endurance harness implementation — 2026-12-03

Reusable bounded driver in `backend/scripts/async-endurance.mjs`: deterministic wave IDs, 3 warmup + 108 measured jobs, two references per job, per-wave completion and latency gates, no overlapping unfinished ledger waves, stop on duplicate attempts or failed terminal state. Default remote pacing 60s; accelerated local mode 1s minimum. Existing workerd smoke now exercises the same driver on actual isolated emulator D1 and queues, with no provider network. Local ledger drain plus settling interval is not native broker/DLQ telemetry; no claim of remote load qualification. Remote adapter must enforce native metrics and cleanup, account headroom, approved test window and exact staging scope before running. Actual read-only remote preflight: three source queues empty; Critical DLQ 2, Transactional DLQ 2, Bulk DLQ 0 (existing records preserved); zero active jobs; flag false; no schedules or public/preview URL. No remote load generated by this change.

### Local CI evidence and remote adapter — 2026-12-03

PR #111 merged at 13083c91fb70889fecb332d53744cfd1f01d6540; CI 47106753233 and main CI 47107262182 successful. Actual accelerated workerd/D1 run completed 111/111 jobs and 222 references, six measured waves, one attempt and scrubbed payload per accepted job. Worst per-wave p95 excluding warmup: Critical 254ms, Transactional 254ms, Bulk 1416ms. No real provider or native remote telemetry. Local drain uses ledger and a settling interval, not a real DLQ metric.

Remote CLI from backend: `node scripts/async-endurance-remote.mjs` defaults to read-only plan (existing CLOUDFLARE_API_TOKEN in operator environment). Requires exact five staging bindings, no cron/public/preview URL, observed single-version deployment, idle ledger, three empty sources, native six-queue metrics and adaptive usage readback. Review account-wide headroom separately (adaptive staging usage is not account budget). Only after explicit budget review and exclusive operator test window: `node scripts/async-endurance-remote.mjs --execute --budget-reviewed`. No new credential needed or requested. Timed activation 18min for 15min run plus cleanup, no schedule. Uses bounded SQL batches below parameter cap, fresh synthetic IDs, exact lane batch references, no retry of ambiguous publication. Rechecks scope/deployment and DLQ counts; aborts on drift, unknown source age, backlog or terminal failures. Cleanup expires only run-owned untouched pending rows, drains without purge or replay, resets only its own timed flag after verified drain; if incomplete, leaves the timed deadline to expire and explicitly reports failure. Concurrent control-plane writes are not protected by a distributed lock; exclusive operator window is required. SIGKILL/network loss can leave a bounded timed activation and owned evidence; inspect before retry. No live remote run performed in this change. Read-only deployment observed 382e6e74-d38f-4647-b72b-466822932cd3, version 78bd91c9-3c1d-4974-b0d3-53055c8e1fd9 at 100%; recheck before execution. API adapter tests mock transport; no production modification or extra resources.

### Remote warmup qualification and account usage — 2026-12-03

PR #112 merged at e6bb46e0352580306f44b739f675176066fd7eb4 after CI 47107829540 (all seven jobs successful). Account-wide adaptive GraphQL metrics 2026-12-01T00:00:00Z to 2026-12-03T12:41:38.818Z: 2302 billable Queue operations, 15608 Worker requests, 61609 D1 rows read and 13869 written; 11546 read queries, 5461 write queries, 66097578 CPU microseconds. Subscription lookup unavailable; analytics are estimates and not invoice or verified paid-plan entitlement. Official current Queue pricing includes 10000 operations/day on Free and 1M/month on Paid (https://developers.cloudflare.com/queues/platform/pricing/); check D1 and Workers allowances separately. 222 small references imply 666 nominal write/read/delete operations excluding retries. Observed usage permits a bounded synthetic warmup under conservative public free-tier allowances, not a guarantee of zero billed cost or an approved unlimited run.

Actual warmup via authorized Cloudflare control plane, using the same staging protocol (not direct execution of Node CLI). Preflight exact five bindings, source queues empty, DLQs Critical=2/Transactional=2/Bulk=0, no schedules or public/preview URLs, no active jobs; exact observed deployment 382e6e74-d38f-4647-b72b-466822932cd3. Timed activation 3 minutes, three fresh synthetic jobs, two refs per job (six refs), publication start 1796301801168. Critical accepted at +5148 ms, Transactional +5240 ms, Bulk +6131 ms. All 3/3 accepted, attempts=1, payload scrubbed, no new DLQ. Cleanup independently verified: flag false, zero active jobs and zero source backlog; DLQ counts unchanged. No real provider calls, live service mutations, new resources, credentials or cron. Warmup is separate from the measured six-wave run because staging was disabled after it; the full trial must repeat warmup in its own activation window. Full remote endurance, direct remote CLI execution and current subscription confirmation remain open. No production SLO claim.
