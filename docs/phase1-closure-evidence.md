# Phase 1 closure evidence — 2026-12-02

## NTF-05/06: provider guards and remote qualification

PR #94 passed CI and merged as b65a0fa3804df221d998f6147b1fa682b0463ef0. Migration 0014 applied and indexes/cooldown table verified on isolated staging D1 only. Exact shared Telegram admission SQL exercised against real D1 with synthetic bot IDs and recipient hashes, run 1796210767644: two simultaneous same-chat requests admitted one; 12 distinct-chat requests admitted four more under the configured five-per-second test budget; separate bot admitted one; cooldown set to 180 seconds and shorter update did not shorten it; admission at logical +61s refused and +180001ms admitted. Total six reservations on first bot and one on second. No provider traffic. Logical clock offsets are intentional; this is SQL qualification, not real provider throughput.

This PR adds opt-in shared SMTP and WAHA budgets to the existing generic email, WhatsApp direct, generic group and dedicated Xeption group dispatch paths. One conservative global budget per transport per D1; atomic minute/hour windows and bounded in-flight leases. Admission before durable send claim, already accepted replays bypass reservation, and release retains rate evidence. 120s lease is provisional and must exceed actual bounded transport execution time; no strict concurrency guarantee after lease expiry or outside this database. Cleanup uses existing cron only when explicitly enabled. Default disabled; no change to deployed provider policy. Migration 0015 not applied remotely before CI validation. Dedicated Meta/Atelier, staff gesture follow-ups, other legacy and external transports are not covered. Existing group WAHA ambiguous-retry semantics must be resolved before asynchronous migration. Do not claim all-provider coverage.

Telegram v2 local capacity refusal now defers without spending an actual provider attempt (fenced claim finalization decrements only on proven pre-provider refusal); confirmed provider 429 remains a retry. Expiry remains authoritative. No attempt reset for ambiguous outcomes. Tests cover repeated deferrals, shared budgets and actual dispatcher boundaries. No paid broadcasts, new secrets or services.

## NTF-09: real D1 concurrent admission

Run 1796211037067, isolated D1, synthetic worker disabled, zero active jobs beforehand. Exact persistJob conditional INSERT; three bounded concurrent bursts, reduced test limits 8 per project and 12 per lane:
- Alpha/Bulk: 12 requests, 8 admitted, maximum observed API request time 2401 ms.
- Beta/Bulk: 12 requests, 4 admitted, maximum observed API request time 2349 ms.
- Quiet/Critical: 4 requests, 4 admitted, maximum observed API request time 798 ms.
Total 28 requests, 16 admissions, 12 refused. No dispatch or queue publication. Synthetic test rows explicitly expired and payloads cleared (16 rows). These are REST control-plane measurements, not production Worker response times or an SLA. Earlier 12-job/24-reference broker burst and 300-job simulated regression remain evidence. Sustained remote load, real provider quotas, historical costs and remote failure-injection still open.

## Retention

Exact preview SQL executed on isolated D1 before the admission test, observedAt 1796210800331: 16 jobs, zero active, zero terminal payload invariant violations, zero terminal deletion candidates, zero uncertain, one audit record, zero audit candidates. No deletion. The proposed 30/90-day floors cannot authorize deletion until durable dedup horizon and producer contracts are ratified; never sacrifice duplicate safety for a cosmetic completion checkbox.

## Remaining hard dependencies

- NTF-07/12: Auth OIDC contract still draft; no dedicated Notify audience/client registered. Scoped authorization engine tested, not live authentication. Need registered client, signed access tokens, verified broker provenance adapter and real integration test. Keep ops route closed.
- NTF-08: native Workers log/queue metrics and manual DLQ diagnostics working; no native log monitor creation API exposed by connector and no approved tested independent Notify-specific alert destination. Configure a scoped threshold monitor in the Cloudflare Observability dashboard (not account-wide generic policy), verify delivery and recovery. Cost telemetry from GraphQL needs credentials with appropriate analytics read permission. No new schedule.
- NTF-09: qualify sustained load with agreed cost and latency envelope; no capacity extrapolation.
- NTF-10: blocked by prior exit gates; no production migration or activation, no forced producer cutover. Maintain existing synchronous routes.
