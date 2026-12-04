# Native scheduled endurance — NTF-09

The prolonged synthetic profile now runs in the existing isolated staging Worker's `scheduled` handler. ChatGPT and the Cloudflare connector configure and observe the campaign; they do not supply its arrival clock. An MCP request timeout therefore cannot postpone a scheduled arrival.

## Finite profile

The existing `NOTIFY_ASYNC_STAGING_ENABLED` binding accepts one additional explicit form:

```text
endurance:<32 lowercase hex run ID>:<UTC start epoch ms>:<UTC stop epoch ms>
```

Start must be an exact UTC minute. Stop must equal start plus 27 minutes; the mode is recognized only from three minutes before start until stop. The ordinary `true` queue smoke and bounded `until:<epoch>` mode retain their behavior. There is no new binding, secret, public URL, provider, service, database or migration.

- Warmup: one native tick at start minus one minute, one job per lane.
- Measured arrivals: 24 native one-minute slots, independent of previous consumer completion; first to last arrival span 23 minutes, observation lasts at least 24 minutes.
- Bulk: three noisy jobs plus one alternating quiet-tenant job per slot; 72/12/12 jobs across the three tenants.
- Priority witnesses: one Critical and one Transactional job at slots 0, 6, 12 and 18.
- Total: 3 warmup + 104 measured jobs. Every reference is enqueued twice through the unchanged domain publisher: 214 expected references.
- Existing targets: Critical 30s, Transactional 120s and Bulk 600s, measured from nominal arrival to terminal ledger update. Maximum arrival lateness remains 15s; there is no catch-up burst.

The deterministic Web Crypto identities match `makeNativeEndurancePlan` for every fixture. Intake uses the existing `persistJob` capacity checks. Publication uses the existing fair selector and consumer. The synthetic executor has no provider transport, recipient or credential.

## Runtime controls

The native producer verifies the previous slot prefix, actual warmup acceptance and current-slot deduplication. One SQL snapshot compares global active work with owned campaign active work, preventing a concurrently finishing consumer from being mistaken for foreign work. An unrelated active row blocks the pump and remains unchanged.

A missing/late slot or failed admission writes a terminal synthetic stop marker. Later ticks cannot create more fixtures for that run. Duplicate cron delivery reuses the existing identities and never catches up a missed arrival. Accepted jobs and compact dedup fences remain authoritative.

Native logs include `notify.async_endurance_slot` with run ID, minute bucket, original native `scheduledTime`, actual start, slot, created/existing count and fixed status. Observed native scheduler timestamps contain a seconds offset: retain that value and measure the unchanged 15-second lateness gate from it, rather than requiring an exact minute boundary or inventing a timestamp. The observation window lasts at least 24 minutes after the first measured native timestamp. The existing scheduler tick, publisher, consumer phase and broker diagnostics remain in place. `waiting` and drain ticks create no additional jobs.

## Deployment and execution

1. Verify the exact staging identity, five bindings, disabled flag, empty source queues and active ledger, historical DLQs and existing schedule baseline.
2. Install the temporary one-minute cron while the flag is false. Deploy the reviewed CI-green staging bundle only; preserve bindings, compatibility, observability and disabled public/preview URLs. Record the source commit, bundle hash and actual deployment/version.
3. Observe real native scheduled invocations on that deployment before selecting the start minute. Cloudflare documents that cron changes can take up to 15 minutes to propagate and that slots may be missed before propagation completes; an API settings receipt is insufficient. Source: [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/).
4. Select a start at least three minutes ahead, set the explicit finite flag and record the activation-created version. Actual native warmup acceptance must precede the first measured slot. The operator performs read-only observations during the profile.
5. Require all 24 slot records, 107 exact accepted-once and scrubbed rows, 214 consumer acknowledgments with no unexpected retry/failure, unchanged historical DLQs, and the original latency objectives. Keep native timing, phase timing, missing event-level sampling and finite-profile scope explicit.
6. After at least 24 minutes, verify drain, remove only the exact temporary cron back to the recorded empty baseline, then disable the owned profile while preserving other bindings. Independently verify the ledger, broker, URLs, schedules, flag and budget observations. Retain terminal rows; never purge or replay historical DLQs.

## Qualification scope

The plan/result lives in [structured evidence](evidence/ntf09-prolonged-native-20261204.json). Status remains explicitly nonqualifying until the actual completed campaign and teardown are recorded. This is prolonged finite synthetic staging evidence. Real authenticated producer intake, Telegram provider receipt, recipient consent, production capacity and an SLA remain separate gates in [#160](https://github.com/Trigenys/trigenys-notify/issues/160).
