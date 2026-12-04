# Bounded native staging execution — NTF-09

Run `ntf09-native-control-20261204-0953` executed successfully on 2026-12-04 through the authenticated Cloudflare connector's native resource API. This proves that this finite synthetic operation can run without installing a generic execution endpoint. The earlier rejected endpoint modification was not repeated; its original rejection reason is still unavailable.

## Exact exercised scope

- Existing Worker: `trigenys-notify-async-staging`.
- Existing isolated D1: `6b9f0fb8-84fd-4d6f-b7fe-0a1b264b54ad`.
- Existing Critical and Bulk staging source queues; all six staging queue metrics read for isolation and drain. Historical DLQs were observed, never consumed or changed.
- Three new owned `fixture` / `telegram` rows: one pre-expired Bulk sending lease, one due Bulk job and one due Critical job. Each reference was published twice, six publications total.
- A three-minute timed activation; no schedule, public/preview URL, script upload, provider binding, credential, grant or production resource change. The existing synthetic executor cannot call Telegram.

## Executed protocol

1. Read settings, latest 100% deployment, schedules, public/preview state, queue topology, source and DLQ metrics, active-row count and identity collision checks. Require the existing five bindings, no active work, empty source queues and the reviewed deployment. Resolve fresh fixture IDs for each future run; retained terminal identities must never be reused.
2. PATCH only the existing activation binding to an explicit `until:<UTC epoch milliseconds>` using multipart `settings`, preserving all other bindings. Record the resulting deployment/version: a settings update creates a new version. Successful readback records control-plane acceptance, not runtime readiness.
3. Insert only the three reviewed synthetic fixtures. Require exactly three inserted rows and exactly three active rows before publishing. The deliberately expired claim has a synthetic token, no actual recipient or provider data, and is expected to become `uncertain`, never be resent.
4. Publish two references per fixture through native queue batch ingestion. There is no arbitrary SQL, script, shell or URL execution input exposed by an application endpoint. Do not repeat an ambiguously acknowledged write; inspect its owned identities first.
5. Observe the actual ledger and broker. Do not infer absence of processing from missing sampled logs. Before measured load, establish runtime activation on every exercised lane and keep cold activation results separate. A retry on an old disabled version is activation evidence, not active-version phase time.
6. Require two accepted-once rows, one fenced `uncertain` row, all payloads/tokens/deadlines cleared, zero global active rows, empty source queues and unchanged historical DLQs. Re-read the owned activation lease and active deployment before setting that binding back to `false`; do not overwrite a concurrent operator's deployment or lease.
7. Independently read back the disabled flag, topology, deployment, schedule count, URL state and exact terminal ledger. Retrieve the active-version native and batch events with server-side version filters and exhaust pagination. Validate them with the existing `readConsumerEvidence` reader.

The native resource families exercised were Worker settings/deployment/schedule/subdomain reads, one bounded activation and one disable PATCH, isolated D1 queries, staging queue detail/metrics reads, two source-queue batch publications, and read-only telemetry queries. API acceptance applied to these concrete operations; it is not a blanket authorization for other campaigns or production changes.

## Actual result

- Activation began at `2026-12-04T09:53:44.087Z`. Active version: `7097e576-667b-4e18-9615-24f8e87caf52`.
- Critical: accepted once, 9164ms from fixture creation to terminal ledger update. Native invocation wall/CPU: 664ms/4ms.
- Bulk: accepted once, 72526ms from fixture creation to terminal ledger update. Native active invocation wall/CPU: 1877ms/9ms. The separately seeded expired Bulk claim was fenced `uncertain`, attempts unchanged at one.
- All six references acknowledged on the active version. The two active batch reports had zero handler retry/failure counters; this excludes the earlier old-version Bulk `retryAll` of four messages.
- All five phase kinds observed, 17/17 valid timing samples. Bulk reconciliation: 179ms. Both synthetic executor samples measured zero elapsed milliseconds, with positive sample counts; these are measured zeros, not absent evidence or real-provider latency.
- Two native/application pairs correlated, no incomplete/conflicting/invalid pair, both native outcomes `ok`. Both queries exhausted after one data page and one explicit empty page. Event-level sampling intervals were absent for all four events, so the existing reader correctly retains `SAMPLING_UNCERTAINTY` despite configured sampling rate one.
- Cleanup at `2026-12-04T09:55:47.683Z`: disabled; zero active jobs and source backlogs; DLQs Critical/Transactional/Bulk still 2/2/59. Independent readback at `2026-12-04T09:57:49.960Z` reconfirmed the flag, five bindings, terminal rows, zero schedules and disabled URLs. Final version `16ae874e-0d81-40b0-9940-cd73e48372d6` results from restoring the flag.

See [structured evidence](evidence/ntf09-native-phase-probe-20261204.json). The exact existing evidence reader was replayed against captured real API response pages, retaining its scope, cursor, version, shape, timing and sampling validations. `REAL_CAPTURE_REPLAY_PASS` is an offline validation of actual hosted observations, not a second hosted execution.

## Identified activation delay and remaining qualification

At `2026-12-04T09:53:53.905Z`, Bulk still invoked version `e5d271ff-7cc3-49e2-b9c6-b2d0a6a028cf` and logged the disabled branch with a 60-second retry. Critical already used the active version. The later Bulk active invocation was logged at `2026-12-04T09:54:57.120Z`. This demonstrates delayed runtime adoption after successful control-plane readback and explains the inactive/retry portion of this run's Bulk delay. It does not prove the root cause of a different historical slow invocation.

The correction is operational: use the already available native resource path, retain the activation-created version, and prove per-lane runtime readiness before measured arrivals. Do not lower the inactive retry delay blindly: the existing finite native retry budget must not be exhausted while the flag propagates. Existing cold objectives remain authoritative.

This probe establishes bounded native remote execution, hosted phase presence, stale-claim fencing, duplicate suppression and safe teardown. Prolonged independent-arrival endurance subsequently passed, as recorded in the [scheduled endurance protocol](async-scheduled-endurance.md) and technical qualification [#160](https://github.com/Trigenys/trigenys-notify/issues/160). Authenticated hosted producer intake and the real Telegram provider/recipient pilot remain open in [#163](https://github.com/Trigenys/trigenys-notify/issues/163). A finite synthetic probe does not establish production capacity, a delivery SLA or real Telegram delivery.
