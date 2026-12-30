# Engineering lessons learned

This file is the default RAIDER failure-memory location for this service.

Record meaningful failures and near misses with:

- context and impact;
- root cause;
- resolution;
- recurrence-prevention guardrail;
- generalized lesson when applicable.

Before risky work that resembles a known incident, search this file first.

## 2026-10-30 — Select an existing SMTP secret instead of renaming live bindings

- Near miss: the operator securely uploaded RESEND_API_KEY, while Notify expected SMTP_PASSWORD. A settings rename was rejected because the destination name already existed; a version-clone attempt was rejected for missing static asset data. Both requests failed validation and left the deployed Worker unchanged.
- Resolution: add a generic SMTP_PASSWORD_SECRET selector whose default remains SMTP_PASSWORD. Configure Resend's host, username and selected secret name together after the checked code deploys. Existing credentials, static assets and other channel bindings stay in place.
- Prevention: named-secret tests cover the existing D1 receipt boundary and fail closed for invalid names, missing values and wrong types. A selected secret never falls back to an unrelated legacy credential. Do not request a key recopy or manipulate assets merely to change which already-stored credential a transport uses.
- Operator handoff: show the copy-and-store step immediately after key creation, before CLI instructions that require its value. Confirm the secret name in the platform without reading or logging the secret.

## 2026-10-30 — Keep SMTP identities independent of mailbox addresses

- Near miss: the generic email channel validated SMTP_USER as an email address. Resend's documented SMTP identifier is the literal resend, so changing only the relay settings would fail closed before delivery.
- Resolution: accept bounded printable ASCII SMTP identifiers without whitespace or control characters. Keep the sender mailbox validation, implicit TLS on 465, certificate checks and password handling unchanged.
- Prevention: a Resend-style configuration test exercises dispatch, pinned sender and durable duplicate suppression; invalid identifiers must fail before a receipt is created or transport is called.
- Rollout guardrail: verify the sender domain and provision the matching provider key before switching the active SMTP host. Treat host, username and password as one operational configuration.

## 2026-10-29 — Preserve SMTP hostname for Workers TLS

- Impact: authorized staging magic links reached Notify but all SMTP attempts failed before authentication with a generic ESOCKET error.
- Root cause: Nodemailer pre-resolved the SMTP hostname and opened TLS to the resulting IP. A credential-free deployed probe showed a 220 greeting with both node:tls and native Workers sockets using the hostname, while node:tls to the resolved IP failed with a proxy address denial.
- Resolution: pre-open certificate-verified TLS with the configured hostname and pass its secured socket through Nodemailer's public connection option. Abort and connection deadlines own the socket throughout setup and delivery.
- Prevention: exercise the actual pre-opened TLS adapter against a trusted local SMTP fixture, including hostname mismatch rejection, and retain the workerd failure-path smoke. Keep raw SMTP errors private; bounded phase and allowlisted codes are sufficient operational diagnostics.
- General lesson: a generic provider error does not establish bad credentials. Isolate transport without credentials before changing account secrets or weakening TLS.

## 2026-10-29 — Centralize transactional email and preserve uncertain SMTP receipts

- Near miss: adapting a mailer inside each consuming product would duplicate provider credentials, retries and delivery state despite the existing Notify service.
- Cause: reusing another product's provider client without first assigning the channel to the shared notification service.
- Resolution: products retain their templates and source identity; Notify owns authenticated SMTP and its existing D1 receipt boundary. No product-specific SMTP dependency or new database is needed.
- Prevention: inspect registered shared-service ownership before adding a provider SDK. A lost SMTP DATA acknowledgement is not a safe retry; unresolved/sending claims remain blocked instead of being reclaimed on lease expiry. Tests cover receipt-write failure after acceptance and a real workerd SMTP failure path.
- Configuration guardrail: email activation flags/policies are runtime-owned with absent values failing closed. Do not commit false/default policy bindings that would overwrite an operator's activation on every later deployment with keep_vars.

## 2026-10-21 — Wrong WhatsApp destination and incomplete group discovery

- Impact: Xeption alerts went to the default TRIGENYS GROUP despite the account belonging to Xeption app test.
- Cause: no D1 binding in the deployed Worker; dispatch used the fallback as its primary destination. The discovery diagnostic assumed a list, whereas NOWEB returned an object keyed by group IDs. The original route schema also permitted only one group per project.
- Resolution: composite route keys, separate discovery and approval, an explicit fallback policy, and a staging migration for the owner-confirmed Xeption group. Provision and migrate D1 before deployment.
- Prevention: regression tests execute real SQLite migrations and cover keyed provider responses, pending approvals, cross-project isolation, fanout, concurrent dispatches and partial retries. Durable receipts skip groups that already accepted the event; recipient plans prevent replay into newly approved groups.
- Operational requirement: polling requires authenticated read access to the two WAHA group-list endpoints, or signed outgoing WAHA webhooks. A provider outage must not select the fallback.
- Runtime guardrail: the workerd smoke caught that Workers does not implement `redirect: 'error'`. Discovery uses `manual` and rejects non-2xx responses, so API keys never follow redirects. Node-only tests are insufficient for transport changes.

## 2026-10-21 — Keep D1 provisioning out of routine Worker validation

- Impact: the approved multigroup fix passed CI but did not deploy. An AppFactory relaunch exposed `ROUTING_D1_API_HTTP_401` during the new D1 provisioning step.
- Cause: the routine Workers Builds credential can deploy the existing Worker but cannot administer D1. AppFactory distinguishes its Workers Builds credential from its existing resource-management credentials. A ChatGPT connector error had also been incorrectly treated as a reason to require a browser login before trying the canonical AppFactory/OIDC workflow.
- Resolution: initialize the dedicated D1 database and record the three migrations through the authorized resource control plane, commit its actual binding ID, and keep `check` limited to validation and a local Worker/D1 smoke test. Routine code deployment no longer attempts to create databases or change token permissions.
- Prevention: D1 provisioning is an explicit operator command, separate from normal builds. The canonical infrastructure workflow now prints AppFactory's failure message and missing-permission metadata. Retry that authorized workflow before escalating to interactive dashboard access.
- Build watch paths now cover `backend/**`, `src/**`, `web/**`, root package manifests and `.appfactory/**`; the unrelated Shopify template filter was removed. Shared core and web changes must also trigger a Notify deployment.

## 2026-10-22 — Validate copied SSH secrets before connecting

- Impact: the first configured VPS workflow stopped with an OpenSSH/libcrypto parsing error before opening a connection; Caddy was not changed.
- Cause: the private-key secret supplied to the job was not parseable. The exact clipboard damage is not visible to the operator; CRLF line endings are a possible cause.
- Prevention: normalize CRLF, require the complete OpenSSH boundaries, and validate both key files before connecting. Report only fixed diagnostic codes/instructions; never log the supplied credentials. A malformed secret must be replaced directly from the file on the VPS, without sending it through a conversation.

## 2026-10-22 — Preserve useful business facts and stable event identity

- Impact: WhatsApp alerts named neither the product nor the remaining stock, although Xeption's persisted notification already contained both and sometimes the staff actor.
- Cause: the source envelope discarded every content field and the receiver generated generic text. The producer also rebuilt its event time from the current clock on each attempt, which conflicts with the receiver's immutable payload hash after partial delivery.
- Resolution: optional typed business facts, reconstructed from the persisted notification's known fields; batch-read the original creation time for WhatsApp. Keep client/contact fragments out and preserve the current Telegram sender, event subscriptions and outbox.
- Prevention: source/receiver contract tests, privacy and size checks, a product-model/year case that must not be mistaken for a phone number, stable retry payload tests and a real workerd/D1 smoke asserting the rendered facts. Do not infer a previous stock value from today's inventory.


## 2026-11-07 — A WAHA outage went unnoticed for a week

- Impact: no WhatsApp message was delivered from 2026-10-27 to 2026-11-07. Xeption recorded each refusal (`notify_http_502_PROVIDER_REJECTED`) and the weekly debt reminder exhausted its retries; nobody was told.
- Cause: the five-minute cron already called WAHA, but a failure only produced `console.warn`, which nobody reads. Producers see per-message errors in their own databases, not the provider state. Low business traffic hid the outage further.
- Classification: missing operational alerting (observability gap), not a code regression.
- Resolution: `src/core/waha-watchdog.ts` turns the existing group sync into a health signal and alerts the operator on Telegram: once after 10 minutes, every 6 hours while down, and once on recovery. No new state or schema.
- Prevention: `test/core/waha-watchdog.test.ts` covers the alert timeline, the Telegram call, recovery and the unconfigured case. Any new provider must ship with an out-of-band outage alert, never one sent through that same provider.

## 2026-11-09 — A new-order alert must say who to call and what to prepare

- Impact: a real web order reached the staff group as « Livraison : delivery » only; amount and city were lost.
- Cause: the privacy rule excluded every customer field, and the producer's text parsing failed on a
  locale-formatted total (`90,000 FCFA`) and a city with parentheses and commas.
- Resolution: type-scoped order contact facts (ADR-002) rendered by Notify; the producer sends a typed
  order snapshot instead of parsing human text.
- Prevention: tests for rendering, strict validation, dropping contact fields on other types and the
  4096-byte limit with a 10-item order. Generalized lesson: a privacy default needs a documented,
  type-scoped exception path, and producers should send typed values, not parsed display strings.

## 2026-12-03 — Cold staging activation is not proven by settings readback

- Impact: repeat endurance warmup Critical missed 30s, no measured wave started; safe cleanup completed.
- Observed: Critical invocation without batch stats; other lanes processed. Configuration propagation and 60s inactive retry are plausible but not yet established as cause.
- Prevention: sanitized fixed inactive-branch diagnostic; retain strict cold objective; optional bounded warmed-only evidence is explicitly nonqualifying if cold misses. Never reclassify a failed cold gate as a release success. Stop before adding load if terminal integrity, DLQ or isolation fails.

## 2026-12-03 — Incomplete broker age must not prevent safe teardown

- Impact: a remote warmup stopped on unknown native age, and initial cleanup could not finish because it reused the strict age gate. Subsequent readback proved drain and disabled staging; no new DLQ or real sends.
- Cause: coupled qualification and cleanup telemetry predicates; exact remote failing raw response unavailable. Request-start timestamps can also misclassify newly published messages as future-dated.
- Prevention: response-time observations, bounded read-only age resampling with explicit gap logs and persistent failure, strict counter/DLQ gates, count-only cleanup with verified zero backlog. Do not classify partial warmup as endurance success.

## 2026-12-04 — A successful settings update is not per-lane runtime readiness

- Context: the bounded native staging phase probe activated the existing synthetic worker through its authenticated Cloudflare settings API. Its Critical consumer used the new active version, while a Bulk invocation still used the preceding disabled version.
- Observed cause for this run: the old-version Bulk invocation logged `notify.async_staging_inactive`, reason `disabled`, batch size four and retry delay 60 seconds. A later invocation on the active version accepted the pending job once and reconciled the synthetic expired lease. This explains the observed activation delay in this run; it does not attribute the historical 107341ms outlier.
- Resolution: use the existing native control plane for this finite staging operation, record the version created by activation, observe the actual per-lane runtime before measured traffic, and separate propagation/retry time from active consumer phase timings. No generic remote-code endpoint or credential replacement is required for this operation.
- Prevention: keep cold activation evidence separate from warmed load evidence; retain failed cold objectives. Check both the durable ledger and broker drain before disabling the exact owned activation lease. Preserve historical DLQs and current deployment identity. See [the protocol and evidence](../async-native-staging-execution.md).

## 2026-12-04 — Keep the prolonged arrival clock inside the execution runtime

- Impact: two host-controlled prolonged attempts stopped without qualification. The first missed its second slot during a progress handoff; the next completed seven slots/35 total jobs before the MCP resource call timed out after 120 seconds. Owned workloads drained, the flag was disabled and historical DLQs stayed unchanged.
- Cause: arrivals depended on interactive control-plane requests completing on time. Moving UI notifications outside awaits corrected the handoff issue but could not bound connector availability.
- Resolution: the staging-only native scheduled producer owns the fixed minute slots, capacity-checked intake, existing fair publication and duplicate references. The connector configures and reads evidence. No new provider, public endpoint or credential.
- Prevention: preserve the 15-second arrival gate; use real scheduled-time observations, deterministic idempotent identities, a durable stop marker, one-snapshot foreign-work checks and an expiring profile. Missing slots cannot be hidden by catch-up arrivals. Real SQLite tests cover the complete profile, duplicate ticks, missed slots and foreign active rows. See [native scheduled endurance](../async-scheduled-endurance.md).
- Verification: the actual native campaign completed all 24 measured slots, 107 accepted-once jobs and 214 acknowledgments, with verified teardown. Native scheduled timestamps carried a 13-second offset inside their minute; bucket by minute for identities while preserving the original timestamp for the unchanged lateness/latency gates. Maximum observed start lateness was 526ms. Captured response replay is part of the backend test suite and rejects producer failures or foreign versions.

## 2026-12-10 — Credentialed WAHA calls must not follow redirects

- Context: before the bot WAHA instance was activated behind Cloudflare Tunnel and Access, a review checked whether authenticated calls could leak credentials. This was a near miss, caught before activation; no traffic was affected.
- Cause: `sendWahaText` and the `@lid` lookup used the default `redirect: follow`. Fetch removes only `Authorization` on a cross-origin redirect. It keeps `X-Api-Key` and `CF-Access-Client-*`, so a 3xx could send them to another origin. The media proxy, `sendImage`, group discovery and the watchdog already used `redirect: 'manual'`, so the rule was applied call by call and not enforced.
- Resolution: both calls now use `redirect: 'manual'`. A 3xx is a non-retryable rejection for a send and gives no phone for a lookup.
- Prevention: `test/core/waha-instances.test.ts` asserts `redirect: 'manual'` on both calls and checks that a 302 to another origin is never requested. Any new outbound call that carries credentials must set `redirect: 'manual'` and add the same assertion.

## 2026-12-10 — One WhatsApp media can arrive as two provider messages

- Context: during the Eli recette on WAHA, an HD photo produced two identical replies, and replies quoting an earlier message lost their context. Inbound and outbound ledgers showed one forward per inbound message and no retry: Notify behaved as designed on wrong identities.
- Cause: WhatsApp sends an HD photo as a standard message followed ~1 s later by an HD copy (`associatedChildMessage`, `messageAssociation` type 10) with its own key id, so the `(channel, message_id)` dedup saw two messages. The quote (`replyTo` / Meta `context.id`) was not part of the inbound contract, so it was dropped.
- Resolution: the HD copy takes its parent's key id (first copy received wins, no buffering); the forward carries an optional `reply_to{message_id,text?}` whose id has the outbound `provider_message_id` format.
- Prevention: `test/core/tenant-inbound.test.ts` covers both arrival orders and quotes on WAHA (`replyTo`, raw `stanzaId`) and Meta. Dedup must key on the provider's logical message, not on the transport envelope: check provider linkage fields (association, edits, reactions) before adding a new inbound type.

## 2026-12-10 — A platform 404 must never erase a consumer's schedule

- Context: during the Commerce recette, `POST /v1/jobs/schedules/sync` reported `unchanged` for the only shop, yet `notify_schedules` stayed empty while Commerce served the schedule (200) from outside. No summary was ever armed by Notify in production.
- Cause: the production Worker lacked the `global_fetch_strictly_public` compatibility flag, so its `fetch` to another Worker's `workers.dev` on the same account failed with a Cloudflare 1042 page (404). `syncSchedule` treated any 404 as "shop unknown" and deleted the schedule, so a routing fault silently erased data.
- Resolution: the flag is enabled in `wrangler.production.jsonc`; only a 404 `{"error":{"code":"shop_not_found"}}` removes a schedule, any other 404 answers `502 upstream_unreadable` without writing.
- Prevention: `test/core/tenant-jobs.test.ts` checks that an HTML 404 and a JSON 404 with another code keep the row, and that `shop_not_found` removes it. A destructive branch driven by an upstream status must require the upstream's own error code, never the bare status.

## 2026-12-13 — A new WAHA path must be opened in the tunnel ingress

- Context: right after #179 went live, Eli's first interactive list got `422 list_rejected`. WAHA logged no `/api/sendList` request. The text fallback worked. A check of the other paths found that the history catch-up from #177 (`/chats/overview`, `/chats/{number}@c.us/messages`) also never reached the bot instance: it returned nothing, without any error.
- Cause: the extra WAHA instance is reachable only through a Cloudflare Tunnel whose ingress filters by path and answers `404` to everything else. Two PRs added outbound WAHA paths without updating the documented allowlist or the ingress. Unit tests mock `fetch`, so they could not see it.
- Resolution: `POST /api/sendList` was added to the tunnel ingress after explicit approval (config version 2 → 3, backup kept). The catch-up paths are documented but wait for their own approval.
- Prevention: `test/waha-ingress-allowlist.test.mjs` fails when `src/core` calls an `/api/…` path that is missing from the allowlist in `docs/tenant-routing.md`. Changing that list means changing the ingress in the same rollout.
- Lesson: when a network filter sits in front of a provider, a contract test must tie the code's outbound paths to the filter's allowlist; mocked HTTP tests never cover it.

## 2026-12-14 — A recette reset cut the operator's own number

- Context: after the Eli/Commerce recette on 2026-12-13, the qa tenant was restored to its initial state at 19:09Z: it was disabled and the operator's number was detached. From then on, the operator's private messages to Eli ("Aide", "Yo", "Salut" on 12-14) got no reply. WAHA got `200` and Notify kept no trace: an unattached sender on a `drop` product is dropped before it is claimed.
- Cause: the operator had said several times that their number is superadmin and must never be detached. That rule lived only in the Eli session. It was not in Notify's reset plan or in the registry. The reset followed its own checklist ("restore the tenant to its initial state") and nothing in the API could tell an operator number from a test number. Classification: process gap (the rule was not where the action happens), made worse by a silent drop.
- Resolution: diagnosis from D1 and code (no regression in #179–#181). Re-attaching the number needs the operator's explicit OK.
- Prevention: `notify_tenant_contacts.protected` (migration 0020). An operator number is attached with `"protected":true`. Detaching it then returns `409 contact_protected`, and disabling its tenant returns `409 tenant_has_protected_contact`, until a separate call sets `"protected":false`. Covered by `test/core/tenant-registry.test.ts`. A reset plan must list protected numbers and leave them untouched.
- Lesson: a standing rule from the owner ("never do X to Y") must be enforced where X is executed (API guard or reset script), not only remembered by the session that heard it. A drop that leaves no trace turns a configuration change into a silent outage.

## 2026-12-14 — Near miss: a temporary file written into a VPS container

- Context: to read one WAHA message, a script was copied to `/tmp` inside the WAHA bot container, run, then deleted. The VPS rule is read-only without explicit approval.
- Cause: "read-only" was understood as "no lasting change", but a temporary file is still a write on the host.
- Resolution: no lasting effect (file removed, container not restarted). Flagged by the coordinating session.
- Prevention: read-only VPS work passes scripts on stdin (`docker exec -i … node -`) or uses GET requests. It writes no file, even a temporary one.

## 2026-12-30 — Near miss: confirmed alerts dropped by a certain refusal

- Context: qualification of confirmed ops alerts before activation. In a burst of 100 alerts against a simulated Telegram limit of 20 per minute, 40 ended `uncertain` and were never delivered. An alert left `pending` by a crash was never reported.
- Cause: three explicit 429 answers were treated like an ambiguous result, although a 429 proves that nothing was sent. No job looked at unresolved rows.
- Resolution: an explicit refusal stays `retryable` without an attempt limit; only an ambiguous result becomes `uncertain`. The cron reports alerts unresolved for 10 minutes, once, without resending them.
- Prevention: covered by `test/core/ops-alerts.test.ts`.
- Lesson: separate "certainly not delivered" (retry) from "maybe delivered" (never resend, tell a human). Every state that waits for a human needs something that tells the human.
