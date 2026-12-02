# V2 async Telegram pilot

Status: code-only, disabled pending isolated staging validation. Telegram was selected as first transactional channel because the v1 transport already has atomically enforced quotas and provider receipts. No other channel or existing consumer is migrated.

- POST /v2/dispatch/{project}/telegram: same validated Telegram event as v1, same x-notify-auth credential; 202 means durable_intake and includes the current job state, not provider acceptance.
- GET /v2/dispatch/{project}/telegram/{eventId}: authenticated scoped status with state, attempts and update time; no recipient or payload returned.
- Priority is server-assigned transactional. No client-selected priority.
- Producer and consumer reuse v1 authorization, callback validation, provider identity, quota and receipt path. The async payload pins the bot ID and a keyed producer-credential fingerprint. Changed bot or producer credential prevents queued sends. Never run v1/v2 in parallel intentionally; the shared receipt protects matching events under unchanged credentials, but does not make provider delivery exactly-once.
- Durable acceptance precedes best-effort immediate enqueue; scheduler reconciles failures. Queue bodies contain job references only.
- A 429 from v1 allows bounded jittered retry; ambiguous 503 becomes uncertain. Existing Telegram receipt attempts remain authoritative (three provider attempts). Global disable pauses the Worker queue handler; project disable stops queued work. Operators must reconcile and drain before credential rotation or cutover.
- NOTIFY_ASYNC_ENABLED defaults disabled; NOTIFY_ASYNC_TELEGRAM_PROJECTS_JSON explicitly enables selected projects; bind all three queues for scheduler recovery. Do not set flags in a live environment yet.
- NOTIFY_ASYNC_KEYRING_JSON is a future internal server secret containing active key ID, encryption map (32-byte base64 AES keys) and separate stable 32-byte base64 fingerprint key. It is not a new consumer credential. Retain old encryption keys until all associated jobs expire; fingerprint rotation needs an explicit migration plan. Never expose secret values.
- Apply 0010 only in isolated test D1 first; configure staging queues/DLQs and synthetic provider tests. Existing five-minute cron is insufficient for short-lived OTPs, which are excluded from the pilot. No live send, provisioning or cutover in this PR.

Remaining gates: atomic intake admission per tenant, shared-provider fairness and concurrency, scheduler tuning, bounded retention and key lifecycle, DLQ inspection/replay, queue smoke and fault-injection/load testing, actual provider canary with consenting recipient. API and runtime remain disabled until these gates are satisfied.
