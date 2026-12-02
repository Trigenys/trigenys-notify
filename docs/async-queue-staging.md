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
