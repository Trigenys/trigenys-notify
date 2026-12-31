# Tenant routing: channel per tenant, inbound forwarding, outbound messages, scheduled jobs

Generic Notify capability for any product that serves end customers over WhatsApp (first consumer: the Eli commerce assistant).
Nothing is product-specific in code: products, endpoints and tenants are declared in D1 through admin/caller APIs, secrets are referenced **by name** only.

Disabled by default: with `NOTIFY_TENANTS_ENABLED` unset or `false` every new route answers 404, the cron does nothing and the existing WAHA staff path is unchanged.

## Model (migration `backend/migrations/0017_tenant_routing.sql`)

| Table | Owns |
|---|---|
| `notify_products` | product config: inbound URL + secret env name, jobs/payments base URL + token env names, `unattached_sender`, settings (renewal plans, optional week/month summaries, `window_hours`) |
| `notify_inbound_endpoints` | `(channel, endpoint)` → product. WAHA endpoint = session name, Meta endpoint = `phone_number_id` |
| `notify_tenants` | tenant (`= account_id`) → product, channel `waha|meta_cloud`, enabled, locale `fr|en`, `notify_to` |
| `notify_tenant_contacts` | keyed hash of a phone number → tenant (one number = one tenant; moving it needs an explicit detach) |
| `notify_inbound_messages` | dedup ledger on `(channel, message_id)` with lease; no body, no phone |
| `notify_contact_windows` | last inbound per Meta contact (24 h customer-service window) |
| `notify_outbound_messages` | `/v1/messages` idempotency ledger (request hash, state, replayed response) |
| `notify_schedules`, `notify_jobs` | synced summary schedules and materialized jobs (summary / renewal_reminder / read_only_notice / payment_confirmation) |

Phone numbers are never stored in clear in routing tables (HMAC with `NOTIFY_CONTACT_HASH_KEY`) and never logged in full.

## API

Errors: `{"error":{"code","message"}}`.

### Administration (`x-notify-admin-key: $NOTIFY_ADMIN_KEY`) — all `PUT`, idempotent, response carries `changed`, `?dry_run=1` writes nothing

- `PUT /v1/admin/products/{product}`
  ```json
  {"inbound_url":"https://eli.example/v1/inbound","inbound_secret_env":"ELI_INBOUND_SECRET","unattached_sender":"drop",
   "jobs_base_url":"https://commerce.example","jobs_token_env":"ELI_JOBS_TOKEN",
   "payments_base_url":"https://payments.example","payments_token_env":"ELI_PAYMENTS_TOKEN",
   "settings":{"renewal":{"default_plan":"essentiel","plans":{"essentiel":{"months":1},"pro":{"months":1}}},"window_hours":24}}
  ```
  URLs: https, no credentials/query/fragment. `*_env` are Worker secret **names** (`[A-Z][A-Z0-9_]*`), never values.
- `PUT /v1/admin/endpoints/{waha|meta_cloud}/{endpoint}` `{"product":"eli-commerce"}`

### Product callers (`Authorization: Bearer $NOTIFY_CALLER_<NAME>_TOKEN`, scoped by `NOTIFY_API_CALLERS_JSON`)

- `PUT /v1/tenants/{tenant_id}` `{"product","channel":"waha|meta_cloud","enabled","locale","notify_to"}` — **channel switch is reversible at runtime, no redeploy**.
- `GET /v1/tenants/{tenant_id}` → `{tenant_id, product, channel, enabled, locale, notify_to_set}`
- `POST /v1/tenants/{tenant_id}/contacts` `{"phone":"+237…","action":"attach|detach"}` — 409 `contact_attached_elsewhere`.
  Optional `"protected":true|false` (with `attach` only) marks an operator number: detaching it returns 409 `contact_protected`, and disabling its tenant returns 409 `tenant_has_protected_contact`, until it is re-attached with `"protected":false`. Recette resets must never unprotect an operator number.
- `PUT|DELETE /v1/tenants/{tenant_id}/schedules/{shop_id}` — PUT pulls `GET {jobs_base_url}/v1/shops/{shop_id}/schedule` (`{"summary_time":"20:00","recipients":[…]}`); only a 404 `{"error":{"code":"shop_not_found"}}` removes the schedule; any other 404 (platform error page, wrong route) answers `502 upstream_unreadable` and writes nothing.
- `POST /v1/messages`
  ```json
  {"tenant_id":"acct-1","to":"+2376…","idempotency_key":"sale-42",
   "text":"…" | "media":{"url":"https://…","mime":"image/jpeg","caption":"…"} | "template":{"name":"daily_summary","params":{…}}}
  ```
  - `waha`: direct send (template rendered as text in the tenant locale; media sent as a link unless `WAHA_SEND_MEDIA=true`).
  - `meta_cloud`: free text/media inside the 24 h window; outside it a utility template is required (422 `template_required`) and must be listed in `NOTIFY_META_APPROVED_TEMPLATES` (422 `template_not_approved`).
  - Optional `"list":{"title","button","description?","rows":[{"id","title","description?"}]}` (flat rows, one section headed by the title cut to 24 characters) or with `"sections":[{"title","rows":[...]}]` instead of `rows`. `text` is required (not with `media`/`template`) and is the list body unless `list.description` is set; only the list is sent: interactive list, `waha` only (`POST /api/sendList`, private chats). Bounds (in characters, an emoji counts as one): 1-10 sections, at most 10 rows in total, unique row ids `[A-Za-z0-9_.:@-]{1,160}`, title ≤ 60, button ≤ 20, section and row titles ≤ 24, row description ≤ 72, single-line labels. 202 `mode:"list"`; a WAHA refusal (4xx, 501) answers 422 `list_rejected` (with `error.provider_status`, the WAHA HTTP status), `meta_cloud` answers 422 `list_unsupported`: the product sends its own text fallback, Notify never sends one. 5xx/429/network: 503 `provider_unavailable` as for text.
  - Optional `require_contact_channel: "waha" | "meta_cloud"`: proactive delivery precondition. Immediately before a new provider dispatch, verify that the recipient is still attached to this enabled tenant and its expected channel using the existing authoritative contact registry. Otherwise return terminal 409 `contact_route_changed`, with no provider call. Existing callers without this field are unchanged. The field participates in the idempotency hash; an accepted replay returns the original receipt, not a new delivery. This is a routing check, not an atomic guarantee against concurrent revocation during provider dispatch.
  - 202 `{accepted:true, channel, mode, provider_message_id?}`; same key + same body → stored response with `duplicate:true`; same key + other body → 409 `idempotency_conflict`; concurrent → 409 `in_progress`.

- `POST /v1/alerts` (operational alert from a caller to the operator, `src/core/ops-alerts.ts`)
  ```json
  {"severity":"warning"|"critical","code":"inbox_abandoned","summary":"≤500 chars","dedup_key":"eli:inbox:abandoned"}
  ```
  Same bearer as `/v1/messages`; header `X-Request-Id` (1–128 visible ASCII) is required.
  - Delivered on the existing ops Telegram chat (`TELEGRAM_BOT_TOKEN` + `OPS_TELEGRAM_CHAT_ID`, already used by the WAHA watchdog), not on WhatsApp: the alert must still arrive when WhatsApp is the failing channel. Phone-like digit runs in `summary` are masked (`••12`); logs carry caller, code and state only.
  - Dedup per `(caller, dedup_key)` for `NOTIFY_ALERT_WINDOW_S` seconds (optional, 60–86400, default 3600); state in `notify_ops_alerts` (migration 0019), rows older than 7 days purged by the cron.
  - 202 `{state:"sent"}` (also for a retry with the same `X-Request-Id`); 200 `{state:"suppressed",window_s}` inside the window; 400 `invalid_request`/`invalid_json`; 401 `unauthorized`; 413 `body_too_large`; 503 `alert_channel_unavailable` (channel unset or Telegram refused; the window is reopened so a retry can deliver) or `storage_unavailable`; 404 when `NOTIFY_TENANTS_ENABLED` is off.
  - WAHA outages are already alerted by the watchdog (same Telegram chat); callers should not report them again.
  - Optional **confirmed-v1** receipt mode: add `X-Notify-Receipt-Mode: confirmed-v1`.
    Only separately authorized caller names in `NOTIFY_CONFIRMED_ALERT_CALLERS_JSON`
    are allowed. Apply migration 0021 before deploying. Use one stable request ID
    and dedup key per event, with unchanged payload on retry; not a time-window
    suppression mode. Only a successful Telegram JSON acknowledgement containing
    a valid message ID followed by a durable receipt returns 202 with response
    header `X-Notify-Receipt-Mode: confirmed-v1`. Concurrent/pending/uncertain
    requests return 503 rather than claiming delivery. A Telegram 429 or an
    explicit Telegram refusal (4xx with `ok:false`) is a certain non-delivery:
    the same request can retry after its backoff (60 s, 300 s for a refusal, or
    Telegram's `retry_after`), without an attempt cap. The caller bounds its own
    retries. Ambiguous results or an interrupted claim never auto-resend: after
    10 minutes the cron sends one summary (caller, code, count) to the ops chat,
    once per event, so the operator checks the source directly.
    Give each producer its own caller name: a shared caller lets one producer
    pre-claim another's event identity and silence it.
    Identity conflicts on request ID, code or severity are refused; the caller
    remains responsible for keeping summary unchanged. No summary or Telegram ID
    stored. Receipts retained 30 days, not an exactly-once or inbox-read guarantee.
    Existing callers without the header retain their legacy behavior. Rollback:
    disable confirmed callers/consumers first and preserve the separate ledger.
  - Grouped receipts: header `X-Notify-Receipt-Mode: confirmed-group-v1`, same caller
    opt-in and ledger. The body replaces `dedup_key` with `events`, 1 to 100
    distinct `{dedup_key, ref}` (32 KiB at most); all share severity, code and summary.
    One Telegram message gives the count and the first 20 references. The answer is
    200 with the state of **each event**: `sent` (durable receipt), `waiting` (certainly
    not delivered, retry after `retry_after_s`), `unresolved` (outcome unknown, never
    resent, reported to the operator) or `conflict`. Acknowledge only `sent` events.
    Events already sent are left out of the message, so a retry may regroup them freely.
    Two messages of the same caller and code are at least 5 minutes apart. Two concurrent
    calls with different events may both pass that check: keep one consumer per caller.


### Provider webhooks

- WAHA: the existing `POST /v1/whatsapp/groups/webhook` route (WAHA HMAC unchanged). A session attached to a product is routed to that product; any other session keeps the historical staff path.
- Meta: `GET|POST /v1/meta/webhook` (subscription challenge with `META_WEBHOOK_VERIFY_TOKEN`; `X-Hub-Signature-256` with `META_APP_SECRET`).

Each inbound message is claimed once on `(channel, message_id)` and forwarded:

```
POST {inbound_url}
X-Timestamp: <unix s>   X-Signature: sha256=hex(HMAC(secret, ts + "." + raw))   X-Request-Id: inbound:{channel}:{message_id}
{"message_id","channel","tenant_id"|null,"from":{"phone","name?"},"type":"text|image|audio","text?","media_url?","media_mime?","reply_to?":{"message_id","text?"},"selected_row_id?","stanza_id?","received_at"}
```

A non-2xx/timeout answer marks the claim `failed` and Notify answers 503 so the provider retries; a duplicate is never forwarded twice. `received_at` is local time (`NOTIFY_SCHEDULE_UTC_OFFSET`, default `+01:00`).
`reply_to` (optional, absent when the message quotes nothing) identifies the quoted message: `message_id` has exactly the format of the `provider_message_id` Notify returns for an outbound send (WAHA: the WhatsApp key id, e.g. `3EB0…`; Meta: the `wamid.…`), so a product can match it against its own sent messages. `text` is the quoted text (WAHA only, at most 1000 characters).

`selected_row_id` and `stanza_id` (optional, WAHA only, absent otherwise) are set when the message is a choice in an interactive list: `selected_row_id` is the row `id` the product sent, `stanza_id` the `provider_message_id` of the list message. `text` stays the row title, so consumers that ignore them are unchanged.
WhatsApp HD photos and videos arrive as two messages (standard copy, then an HD copy linked by `messageAssociation` HD_IMAGE/HD_VIDEO_DUAL_UPLOAD). The HD copy carries its parent's `message_id`, so only the first copy received is forwarded (in practice the standard one); the other is a duplicate.
**History catch-up (WAHA only).** When a number becomes routable — attached to an enabled tenant (`POST /v1/tenants/{id}/contacts`, `attach` that changes something), or its tenant goes from disabled to enabled (`PUT /v1/tenants/{id}`, never on `dry_run`) — Notify reads from WAHA the private messages that number sent in the last 24 h (at most the 10 newest, `fromMe` excluded) and forwards them oldest first through the same path, with the same `message_id`. The `(channel, message_id)` claim makes it idempotent: a message already forwarded live, or by an earlier catch-up, is a duplicate. It runs after the response (`waitUntil`, best effort, about 20 s): it stops at the first product failure and resumes on the next trigger. Notify stores no content; logs carry only `notify.inbound_catchup` with the masked number and counters. A product with Meta endpoints only has nothing to catch up (Meta keeps no history).
Media are exposed through `GET /v1/media/{token}`: signed (`NOTIFY_MEDIA_URL_KEY`), expiring (`NOTIFY_MEDIA_URL_TTL_S`, default 3600 s), proxied from the provider; the provider URL is never disclosed.

### Entitlement (`POST /v1/events/entitlement`, HMAC like the inbound forward, secret `NOTIFY_ENTITLEMENT_WEBHOOK_SECRET`)

Body `{"account_id","state":"trial|active|reminder|read_only|dormant","ends_at","plan?","months?","payment_ref?"}`. Jobs keyed `{kind}:{account_id}:{ends_at_ms}`:
`renewal_reminder` at J-7 (or now if already inside), `read_only_notice` at J0. Replaying the same event is a no-op; a moved `ends_at` cancels the old pending jobs; `dormant` cancels everything.
At run time the reminder calls `POST {payments_base_url}/v1/payment-links {request_id, account_id, plan, months, amount_xaf?, phone}` → `{link_url, reference, expires_at, amount_xaf?}` and sends the `renewal_reminder` template with `idempotency_key = job_key`.

`amount_xaf` in a renewal plan is optional. When the payment orchestrator owns the plan price (`SUBSCRIPTION_PLANS`), leave it out: Notify then omits it from the payment-link call, and the reminder shows the amount the orchestrator returns. If neither the plan nor the orchestrator response gives an amount, the job fails with `payments_amount_missing` and no message is sent. Deploy the orchestrator with plan prices before removing amounts here; otherwise payment-link calls fail with `400 invalid_amount`. Plan keys must be plans of the orchestrator catalog (`unknown_plan` otherwise); an amount sent here that differs from the catalog is refused (`422 amount_mismatch`), so omit it.

**Payment confirmation.** An event carrying `payment_ref` (`[A-Za-z0-9_.:-]{1,160}`, sent by Entitlement after an `extend`) also creates the job `payment_confirmation:{payment_ref}` with `ON CONFLICT DO NOTHING`, whatever the deadline jobs do: the payment reference is the idempotency key, so a replayed or reordered event never confirms a payment twice. At run time Notify calls `GET {payments_base_url}/v1/payments/{payment_ref}` (same bearer as payment links) → `{request_id, reference, link_url, amount_xaf, expires_at, status}` and sends the `payment_confirmation` template (amount actually paid, `ends_at` confirmed by Entitlement, reference) only when `status` is `paid`. `pending`/`creating` and 5xx/429 are retried; 401, 404 `unknown_reference`, `failed`/`creation_failed` or a missing amount fail the job without sending. Requires migration `0018` (adds the job kind).

**Late replays.** A payment only extends the deadline. If an event carrying `payment_ref` has an `ends_at` older than the current deadline (the latest one that still owns a non-cancelled `renewal_reminder`/`read_only_notice` job), Notify leaves the deadline jobs untouched: it neither cancels the current reminders nor revives old ones. It still creates `payment_confirmation:{payment_ref}` (`ON CONFLICT DO NOTHING`) and answers `stale: true`. Events without `payment_ref` (cron, manual adjustments) keep converging, because a legitimate shortening exists. The shared sequence `test/fixtures/renewal-replay-sequence.json` (copied from entitlement-service) covers trial → A → B → late replay of A.

### Scheduler

The existing `*/5 * * * *` cron materializes due summaries (`summary:{tenant}:{shop}:{period}:{date}`, local date, catch-up window 6 h) with `INSERT … ON CONFLICT DO NOTHING`, then runs due jobs with a lease:
`POST {jobs_base_url}/v1/jobs/summary {request_id, account_id, shop_id, period, date}`. Commerce decides whether there is activity and sends via `/v1/messages`.

## Meta utility templates

Catalogue: [`config/meta-templates/notify-utility-templates.json`](../config/meta-templates/notify-utility-templates.json) (daily_summary, stock_alert, renewal_reminder, read_only_notice, payment_confirmation; fr/en; Meta names `notify_*_v1`). A test keeps it identical to the runtime copy. Submit them in Meta Business Manager, then list the approved `name:locale` pairs in `NOTIFY_META_APPROVED_TEMPLATES`.

## Configuration

| Variable | Kind | Purpose |
|---|---|---|
| `NOTIFY_TENANTS_ENABLED` | var | `true` enables routes and cron (default off) |
| `NOTIFY_ADMIN_KEY` | secret ≥32 | admin routes |
| `NOTIFY_API_CALLERS_JSON` | var | `{"eli":{"products":["eli-commerce"]}}` |
| `NOTIFY_CALLER_<NAME>_TOKEN` | secret ≥32 | bearer per caller |
| `NOTIFY_CONTACT_HASH_KEY` | secret ≥32 | keyed hash of phone numbers |
| `NOTIFY_MEDIA_URL_KEY` / `NOTIFY_MEDIA_URL_TTL_S` | secret / var | temporary media URLs |
| `NOTIFY_ENTITLEMENT_WEBHOOK_SECRET` | secret ≥32 | entitlement HMAC |
| `NOTIFY_META_APPROVED_TEMPLATES` | var | `notify_daily_summary_v1:fr,…` |
| `NOTIFY_SCHEDULE_UTC_OFFSET` | var | `+01:00` (Africa/Douala, no DST) |
| `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN` | secrets | Meta webhook |
| `META_CLOUD_ACCESS_TOKEN`, `META_CLOUD_API_VERSION` | secret / var | Meta send + media (existing) |
| `WAHA_BASE_URL`, `WAHA_API_KEY`, `WAHA_SEND_MEDIA` | var / secret / var | WAHA send (existing) |
| `WAHA_INSTANCES_JSON` + secrets it names (e.g. `WAHA_BOT_API_KEY`, `WAHA_BOT_WEBHOOK_HMAC_KEY`) | var / secrets | extra WAHA instances (see below) |
| per product: names given in `inbound_secret_env`, `jobs_token_env`, `payments_token_env` | secrets ≥32 | e.g. `ELI_INBOUND_SECRET`, `ELI_JOBS_TOKEN`, `ELI_PAYMENTS_TOKEN` |

## Multiple WAHA instances

The historical `WAHA_BASE_URL`, `WAHA_API_KEY`, `WAHA_SESSION` and `WAHA_WEBHOOK_HMAC_KEY` remain the **default instance**; nothing changes for its sessions or consumers. Further instances are declared in the var `WAHA_INSTANCES_JSON` (names of secrets only, never values):

```json
[{"name":"bot","base_url":"https://<waha-bot-host>","api_key_env":"WAHA_BOT_API_KEY",
  "webhook_hmac_env":"WAHA_BOT_WEBHOOK_HMAC_KEY","sessions":["benskin-bot"],
  "access_client_id_env":"WAHA_BOT_ACCESS_CLIENT_ID","access_client_secret_env":"WAHA_BOT_ACCESS_CLIENT_SECRET"}]
```

| Field | Rule |
|---|---|
| `name` | `[a-z0-9-]`, unique, not `default` |
| `base_url` | `https://` origin only (no path) |
| `api_key_env`, `webhook_hmac_env` | names of Worker secrets, must start with `WAHA_` (≥32 chars for the HMAC key, distinct from every other instance's key) |
| `access_client_id_env`, `access_client_secret_env` | optional, names of Worker secrets (`WAHA_` prefix) holding a Cloudflare Access service token; both resolved → `CF-Access-Client-Id` / `CF-Access-Client-Secret` are sent with `X-Api-Key` on every call to the instance; declared but unresolved → the instance is treated as not configured (no call without Access) |
| `sessions` | explicit list; a session belongs to one instance; the default `WAHA_SESSION` cannot be claimed |

Invalid JSON declares no extra instance (fail closed); an invalid entry is skipped.

Behaviour:

- **Webhook** (`POST /v1/whatsapp/groups/webhook`, same URL for every instance): the signature is checked with the default key first, then each extra instance key. A session is accepted only with the key of the instance that owns it (`400 UNKNOWN_SESSION` otherwise).
- **Extra instances only reach tenant routing**: a `message` from a session attached to a product (`PUT /v1/admin/endpoints/waha/{session}`) is forwarded to that product; everything else (groups, `fromMe`, reactions, group lifecycle, unattached sessions) is acknowledged `200 {"ignored":true}` and never reaches the group registry or staff actions. Group traffic of a shared number therefore stays with its existing consumer.
- **Outbound**: `POST /v1/messages`, media proxy and LID lookups use the base URL, API key and Access headers of the instance that owns the session. Calls made to an extra instance (allowlist for its ingress, everything else can answer `404`): `POST /api/sendText`, `POST /api/sendList` (interactive lists), `POST /api/sendImage` (only when `WAHA_SEND_MEDIA=true`), `GET /api/files/{session}/…` (media proxy), `GET /api/{session}/lids/{lid}` (sender `@lid` → number), `GET /api/{session}/chats/overview` and `GET /api/{session}/chats/{number}@c.us/messages` (history catch-up). This is what the bot instance's ingress (`trigenys-waha-bot`, config version 4, 2026-12-13) lets through.
  Pending, not open in that ingress yet (a pending path answers `404` on that instance): none.
  `test/waha-ingress-allowlist.test.mjs` fails when the core calls a path that is in neither list, and when a pending path has no dated exception in the test.
- **Replays**: an inbound message is de-duplicated on (`waha`, WAHA message id) before forwarding; a replayed event is acknowledged without a second forward. A product sends from its first attached WAHA session (alphabetical): attach one WAHA session per product.

Recommended WAHA session webhook for an extra instance: URL `https://<notify>/v1/whatsapp/groups/webhook`, events `["message"]`, HMAC `sha512` with the value of `webhook_hmac_env`. Add it as a **session** webhook so the instance's other webhooks stay untouched.

Rotation (per instance, no downtime): the Worker accepts one key per instance, so rotate the API key by adding the new key in WAHA, `wrangler secret put WAHA_BOT_API_KEY`, then removing the old key; rotate the HMAC key by `wrangler secret put WAHA_BOT_WEBHOOK_HMAC_KEY` and updating the session webhook immediately after (events signed with the old key in between get `401` and WAHA retries them).

Exposure: publish the extra instance through a Cloudflare Tunnel protected by Cloudflare Access (Service Auth policy with a token dedicated to Notify), keeping WAHA's native `X-Api-Key`; restrict the tunnel ingress to the paths above.

Rollback: remove the entry from `WAHA_INSTANCES_JSON` (or the endpoint attachment) and redeploy; the instance's events are then rejected and the default instance is unaffected. On the WAHA side, save the session's webhook configuration before adding Notify's webhook and restore exactly that saved configuration (never an empty list).

## Deployment runbook (not executed — requires explicit approval)

1. `npx wrangler d1 migrations apply <db> --remote` (0017 is additive: new tables only).
   0018 rebuilds `notify_jobs` to widen its `kind` check, copying every row; apply it **before** the code that emits `payment_confirmation` is deployed, otherwise events with `payment_ref` get a 500 (Entitlement retries them, no message is lost).
   0019 adds `notify_ops_alerts` (new table only); apply it before the code serving `/v1/alerts`.
   0020 adds `notify_tenant_contacts.protected` (column with default 0); apply it before the code that reads it, otherwise contact writes and tenant disables return 500.
2. `wrangler secret put` each secret above; set vars in `wrangler.production.jsonc`; keep `NOTIFY_TENANTS_ENABLED=false`.
3. Deploy; verify existing smoke tests.
4. `PUT` product + endpoints with `?dry_run=1`, then without; `PUT` tenants; attach contacts.
5. Meta: register `https://<notify>/v1/meta/webhook`, submit templates, fill `NOTIFY_META_APPROVED_TEMPLATES`.
6. A change that adds a WAHA path to the allowlist above changes the extra instance's ingress in the same rollout (and bumps the config version here); until then the path stays under "Pending".
7. Flip `NOTIFY_TENANTS_ENABLED=true`. Rollback: flip it back (all tables stay, historical WAHA path is untouched).
