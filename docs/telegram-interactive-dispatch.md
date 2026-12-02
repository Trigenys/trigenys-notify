# Interactive Telegram dispatch V1

Opt-in server-to-server route: `POST /v1/dispatch/{project}/telegram`. Notify sends private messages through the **existing product bot** and does not own its webhook or business callbacks. This first slice supports callback buttons only, not URLs, group routing, arbitrary Bot API methods, media, or bot registration.

## Request

```json
{
  "version": 1,
  "project": "xeption",
  "id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "occurredAt": "2026-12-02T07:00:00Z",
  "expiresAt": "2026-12-02T08:00:00Z",
  "recipient": "123456789",
  "message": {
    "text": "Nouveau dossier LockPay",
    "buttons": [[
      {"text": "Rattacher", "callback_data": "nav:lpb_attach"},
      {"text": "Ignorer", "callback_data": "nav:lpb_reject"}
    ]]
  }
}
```

Use Content-Type application/json and x-notify-auth with the configured product credential. Xeption explicitly reuses its existing server-side XEPTION_NOTIFY_INGEST_KEY. No token, bot identity, provider URL or arbitrary reply_markup from the caller. Project must match the path. One stable SHA-256 delivery ID per source event **and recipient**; retry with the same payload and expiry. Recipient is a positive private chat ID in string form. Four rows of at most four buttons, 1–64 UTF-8 bytes per callback, exact configured action or colon-delimited suffix. Text is plain and bounded. Maximum lifetime 24 hours. The example callback strings are illustrative: Xeption must preserve its actual resource context and callback format.

## Configuration (disabled until coordinated rollout)

- TELEGRAM_DISPATCH_ENABLED=true only after verification.
- XEPTION_NOTIFY_INGEST_KEY: existing Xeption producer credential (32–256 characters), already used by the central WhatsApp route. The policy explicitly authorizes its Telegram use too. Other tenants default to a dedicated TELEGRAM_<PROJECT>_INGEST_KEY unless explicitly configured to use their own <PROJECT>_NOTIFY_INGEST_KEY. No implicit fallback.
- TELEGRAM_PROJECTS_JSON: non-secret server policy, e.g. {"xeption":{"enabled":true,"ingestKeySecret":"XEPTION_NOTIFY_INGEST_KEY","botTokenSecret":"TELEGRAM_BOT_TOKEN","callbackPrefixes":["nav:lpb_attach","nav:lpb_reject"],"limits":{"perHour":60,"perRecipientPerHour":10}}}.
- TELEGRAM_BOT_TOKEN: existing Xeption bot binding used by the Mini App/watchdog, if actually configured. Do not rotate or copy it into payloads; verify bot identity without printing the token. For other products use their own bot secret binding and policy.
- Apply migrations 0008 and 0009 to the existing D1 before enabling; no new database.

The ingest key grants private message sending for that tenant. The trusted source must resolve authorized recipients, minimize message content, throttle fanout and protect its key. No recipient directory or live role lookup is performed in Notify. Notify independently reserves each possible provider attempt in an atomic D1 rolling-hour ledger, with default limits of 60 per project and 10 per recipient (configurable within bounded ranges). A concurrent duplicate may conservatively consume a reservation without sending. Accepted replays bypass the quota; other admitted attempts, including confirmed provider 429 retries, count toward it. Local quota rejection is HTTP 429 with Retry-After: 60. Only keyed recipient fingerprints are stored; expired reservations are removed by the existing cron. Source outbox throttling and 429 backoff are still required. No cross-product token binding should be configured unintentionally.

## Delivery semantics

202 accepted with matching project/channel/eventId and messageId is Bot API acceptance, not user receipt or action completion. D1 stores a keyed payload digest, claim, state, attempts and provider message ID only. Atomic claims fence concurrent retries; altered payload for the same ID is 409. A confirmed Telegram 429 is retryable (up to three attempts, source backoff); network errors, uncertain acknowledgement, other refusals and abandoned claims do not auto-resend. A failed receipt write after provider acceptance must not trigger another send. This conservative behavior deliberately favors avoiding duplicate action notifications; investigate unresolved events before issuing a fresh ID. Receipts expire one day after event expiry; expired attempt reservations are cleaned by the existing cron. No exactly-once delivery claim.

## Xeption integration and cutover

1. Reuse the existing requestActivation recipient resolver (linked and currently authorized staff, deduplicated chat IDs), not an environment group ID. Verify the role threshold against LockPay's actual policy.
2. Send one event per recipient through the source durable outbox, preserving actual callbacks and resource context. No direct Telegram send for the same event; no blind fallback after ambiguous results.
3. Keep telegram-bot-entry webhook and callback handling unchanged. Recheck staff authorization and dossier state on every click, answerCallbackQuery, and apply idempotent/atomic business transitions; multiple directors may act concurrently.
4. Test with a consenting linked staging staff account: confirm bot identity, both buttons, callback routing, duplicate suppression, unauthorized click rejection and business outcome.
5. Coordinate opt-in and rollback with Xeption. Do not migrate all existing Telegram events or remove working delivery paths globally. Remove LOCK_PAY_DIRECTION_CHAT_ID only after the new path is validated.

References: https://core.telegram.org/bots/api#sendmessage ; https://core.telegram.org/bots/api#inlinekeyboardbutton ; https://core.telegram.org/bots/api#callbackquery .

## Secret handoff

Xeption reuses XEPTION_NOTIFY_INGEST_KEY directly in both server-side environments. This explicitly expands the existing trusted producer credential to Telegram, so rotation/revocation affects both channels. No new key or alias is needed. Do not expose the value in issues, chats, commits or logs. Never accept another tenant's credential, admin credentials or provider tokens. Keep the source delivery switch off until the server route is enabled and authenticated validation is confirmed. A request with valid credentials and intentionally invalid JSON must return 400 without a provider call; no real staff notification is necessary for this readiness test.
