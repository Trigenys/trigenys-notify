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
