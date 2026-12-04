# Trigenys Notify — Scalability & Platform Roadmap

Date: 2026-12-04 | Status: Phase 1 implementation and qualification; later phases proposed

## Vision

Evolve Notify from a shared operational notification gateway into a reliable multi-product notification platform, with an optional commercial SaaS offering. Reuse existing Worker, D1, provider adapters, project policies, quotas and source outboxes; no additional VPS service by default.

## Baseline and gates

The existing dispatch contracts, Telegram callback ownership, D1 receipts and channel-specific security remain authoritative. See [README](README.md), [shared channels](docs/reuse-and-channels.md) and [interactive Telegram](docs/telegram-interactive-dispatch.md). Complete the coordinated Xeption Telegram opt-in and live callback validation independently of this roadmap. No production activation is authorized by this document.

Phase 1 progress is tracked against explicit acceptance criteria; unchecked items remain open even if a code slice has merged. Later phases are proposed. Dependencies, throughput and cost targets require measurement. Preserve existing synchronous API semantics; any asynchronous 202 means durable acceptance into Notify, not provider acceptance or delivery. Version the new API and migrate consumers deliberately.

## Phase 1 — Reliability Engineering (P0)

- [ ] NTF-01 — Inventory providers, contracts, traffic, costs, latency and existing outbox/receipt behavior; establish baselines and service objectives.
- [ ] NTF-02 — ADR for asynchronous contracts, event lifecycle, tenant routing, data minimization and rollback.
- [ ] NTF-03 — Durable D1 intake and transactional outbox; reconciliation of persisted but unqueued work.
- [ ] NTF-04 — Cloudflare Queues producers and consumers; reuse current channel adapters.
- [ ] NTF-05 — Isolated critical, transactional and bulk queues, each with a DLQ; configurable concurrency, provider throttles and tenant fairness. Validate classification server-side rather than trusting caller priority.
- [ ] NTF-06 — Idempotent consumption, claims, expiration, retry policy with jitter and Retry-After; distinguish definitive failure from ambiguous provider acceptance. Never blindly replay ambiguous sends.
- [ ] NTF-07 — DLQ inspection and authorized replay with audit trail; no replay of expired OTPs or unsafe ambiguous deliveries.
- [ ] NTF-08 — Backlog age, queue depth, end-to-end latency, error rates, provider throttles and cost telemetry; alerts and operational runbooks.
- [ ] NTF-09 — Load, concurrency, crash recovery, duplicate, provider outage and tenant isolation tests in staging.
- [ ] NTF-10 — Opt-in migration per product/channel, canary, rollback, regression checks, measured production readiness.

Exit: staging tests prove recovery without silent loss, bounded concurrency, safe replay, critical/bulk separation and no unauthorized cross-tenant routing; existing integrations unchanged until coordinated cutover.

### Phase 1 closure ledger (2026-12-03)

See [remote qualification evidence](docs/phase1-closure-evidence.md), [load qualification](docs/async-load-resilience.md), [operator authorization](docs/async-operator-authorization.md), and [observability](docs/async-observability.md). No phase 2 work until phase 1 exit gates are satisfied.

- NTF-01/02: baseline and ADR exist; actual cost/SLO measurements and producer rollback contracts still open.
- NTF-03/04: durable Telegram intake and outbox, queue transport, initial staging and duplicate tests validated. Remote native scheduler recovery qualified for all three synthetic lanes (PR #102); production deployment remains open.
- NTF-05/06: tenant caps, lane isolation, Telegram shared budgets and concurrent D1 admission qualified; SMTP/WAHA shared guards and local deferral qualified against isolated D1 (PR #95). Additional paths and real provider limits open.
- NTF-07: Auth #25 restored and live PKCE verified; temporary reviewer grant, project isolation, rearm denial and fresh-token denial after role removal qualified with real Auth and recorded Cloudflare evidence. Natural Critical DLQ provenance and exact remote D1 rearm batch, idempotence, conflict and expiry protection qualified with a synthetic administrative actor. Positive live operator JWT + authenticated Cloudflare adapter rearm remains open; old-token invalidation is not established by fresh-token denial.
- NTF-08: D1/native broker metrics implemented, native issue and queue/DLQ threshold policies enabled for isolated staging; test email receipt, real Critical alert/recovery and historical usage verified. PR #109 merged and actual controlled due-work/no-schedule case detected on two remote samples; cleanup verified. Correctly distinguish missing schedule from a stalled scheduled pump. Controlled native Critical broker pause produced the positive stall signal and recovery with one accepted/scrubbed job and unchanged DLQs; delayed reference experiment exposed zero native backlog during observed delivery delay. All four native queue/DLQ policies have actual trigger/resolution email receipt evidence. Direct CLI live execution, positive scheduled-pump stall test, automatic independent silent-stall monitor and real Worker incident delivery remain open.
- NTF-09: local load, authenticated multi-tenant intake, provider-boundary injections, actual D1 contention, duplicate fencing, hosted fairness and crash recovery have evidence in the closure ledger. The native control plane completed the bounded five-phase probe, including a measured 179ms reconciliation. Prolonged native scheduled endurance now passed: 24 independent minute slots over a full observation window, 3 warmup + 104 measured jobs, 107 accepted once/scrubbed, 214 references acknowledged, no retry/failure/new DLQ and unchanged lane objectives. Captured native responses and exact ledger rows replay through the existing readers and pure gate in required backend tests. Verified final state: disabled, cron removed, zero active jobs, empty source queues, historical DLQs 2/2/59 preserved, five bindings and closed public URLs. See [protocol and actual measurements](docs/async-scheduled-endurance.md). Finite synthetic evidence does not establish real provider delivery, production capacity or the cause of the historical slow operation. Approved real producer/provider pilot remains open in [#163](https://github.com/Trigenys/trigenys-notify/issues/163).
- NTF-10: read-only live deployment/schema and D1 Time Travel bookmark availability verified on 2026-12-03; isolated Time Travel restore rehearsal passed (7/7 application tables, 418 rows, 32 schema objects); PR #107 export verifier and #108 shared Storage composition merged and CI-green; independent backup still depends on actual export byte acquisition, shared Trigenys Storage #20 hosted qualification and approved recovery requirements; approved pilot remains open. Re-baseline against current live version at release; do not activate live async traffic.
- Retention: terminal payload scrubbing and read-only retention preview verified; dedup archive migration 0016 and synthetic compaction verified in isolated D1. Shared validated preview/compaction cutoffs prevent shortening an approved longer horizon; policy ratification, producer horizons and production purge remain open.


### NTF-09 native execution follow-up (2026-12-04)

The authenticated native Cloudflare control plane executed a bounded synthetic probe successfully; NTF-09 is no longer globally blocked on remote execution. Three owned staging fixtures and six references produced two accepted-once jobs and one correctly fenced expired claim. The existing evidence reader correlated both active-version consumer invocations, all 17 phase samples were valid, and all five phases were present, including a measured 179ms reconciliation. Independent readback verified disabled staging, zero active jobs, empty source queues, unchanged historical DLQs (2/2/59), unchanged five-binding topology, no schedules or public URLs. An initial Bulk invocation used the old disabled version and requested a 60-second retry: settings readback alone does not prove runtime readiness. See [the execution protocol and exact scope](docs/async-native-staging-execution.md) and [structured evidence](docs/evidence/ntf09-native-phase-probe-20261204.json). This establishes the bounded native execution path and hosted phase observations. Prolonged endurance subsequently passed as recorded below; the approved real Telegram producer/provider pilot remains open in [#163](https://github.com/Trigenys/trigenys-notify/issues/163).

### NTF-09 prolonged native endurance (2026-12-04)

[PR #162](https://github.com/Trigenys/trigenys-notify/pull/162) moves the arrival clock into the existing staging scheduled handler and records a completed hosted campaign. All 24 measured minute slots arrived within 526ms of their actual native scheduled times; 107 jobs were accepted exactly once and all 214 duplicate references acknowledged. All measured jobs met the original Critical/Transactional/Bulk objectives. The 28 native scheduled invocations completed successfully and 59 consumer pairs had valid visible phase timing. Independent teardown and replayable source responses establish the result while retaining sampling and broker-age uncertainty. [Protocol](docs/async-scheduled-endurance.md) · [Structured evidence](docs/evidence/ntf09-prolonged-native-20261204.json). The prolonged-endurance sub-gate is complete; NTF-09 and phase 1 remain open for their other explicit acceptance criteria.

Technical qualification is complete in [#160](https://github.com/Trigenys/trigenys-notify/issues/160), with merged implementation and green PR/main CI. Its original unfinished real producer/provider criterion is retained in [#163](https://github.com/Trigenys/trigenys-notify/issues/163). Closing the technical issue does not mark NTF-09, the other phase-1 criteria or production readiness complete.

## Phase 2 — Platform Engineering (P1)

- [ ] NTF-11 — Dynamic application and tenant registry, server-owned channel policies.
- [ ] NTF-12 — Scoped API credentials, rotation/revocation, RBAC, secure provider secret references.
- [ ] NTF-13 — Provider registry, routing, circuit breakers, safe failover and channel capability matrix.
- [ ] NTF-14 — Versioned delivery-status API, signed status webhooks, retries and replay protection.
- [ ] NTF-15 — Operations dashboard, usage analytics, delivery history and alerts, with retention and privacy controls.

Exit: onboarding and monitoring multiple products do not require bespoke dispatch implementations; authenticated tenants cannot see or route another tenant's data.

## Phase 3 — Notification Intelligence (P1/P2)

- [ ] NTF-16 — Versioned template engine, validated variables, FR/EN localization, tenant branding.
- [ ] NTF-17 — Durable workflows for reminders, scheduling, conditional escalation and cancellation; use Cloudflare Workflows only when justified.
- [ ] NTF-18 — Digests, deduplication windows and batching.
- [ ] NTF-19 — Preferences, consent, unsubscribes, quiet hours and critical-message policy.
- [ ] NTF-20 — In-app notifications and Web Push, with permission handling.
- [ ] NTF-21 — SDKs for TypeScript, Python and .NET; contract examples and integration tests.

Exit: reusable notification sequences and templates work without moving product-owned business logic into Notify.

## Phase 4 — Commercial SaaS (P2; subject to business validation)

- [ ] NTF-22 — Organization, application and member isolation; audited administration.
- [ ] NTF-23 — Self-service onboarding and client portal.
- [ ] NTF-24 — Bring Your Own Provider (BYOP), secure credential handling and provider compliance.
- [ ] NTF-25 — Metering, per-tenant budgets, usage limits, billing and reconciliation.
- [ ] NTF-26 — Subscription tiers, SLA/SLO, support process, public documentation and data retention/export/deletion policies.

Exit: validate customer demand and unit economics before promising paid SLAs.

## Proposed topology

API -> durable D1 intake/outbox -> critical / transactional / bulk queues -> Worker consumers -> existing WhatsApp / Telegram / email adapters. Each queue has a DLQ. Products own recipient authorization and business callbacks; Notify owns transport, policy, receipts and observability.

Queues deliver at least once: atomic claims and provider-aware handling are mandatory. Queue isolation alone does not ensure priority at shared providers; reserve capacity and enforce per-tenant/provider budgets. Store only necessary data, apply expiry and do not put credentials in messages. Consider Analytics Engine for analytics, R2 for attachments/archives, Durable Objects for high-contention coordination and KV for non-sensitive caches only after benchmarks justify them.

## Cost assumptions and references

Illustrative Workers Paid Queues estimate: 3 operations per message under 64 KB in a single queue, 1 million operations included monthly, then USD 0.40 per million extra operations. 1 million notifications ≈ USD 0.80 incremental queue charge; 10 million ≈ USD 11.60. Excludes Workers subscription, retries, DLQs, D1, Workflows, provider costs and other traffic sharing the allowance. Verify pricing and measured volume before provisioning.

- [Cloudflare Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/)
- [Cloudflare Queues limits](https://developers.cloudflare.com/queues/platform/limits/)
- [Delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)
- [Cloudflare Workflows](https://developers.cloudflare.com/workflows/)
- [Novu documentation](https://docs.novu.co/)
- [Knock documentation](https://docs.knock.app/)

## Execution governance

Start with NTF-01 and NTF-02. Each work item must have acceptance criteria, dependencies, owner, test evidence, rollout and rollback plan as appropriate. Track execution through GitHub issues/milestones when approved; this document is the proposed sequence, not a commitment to implement every feature or a dated schedule.
