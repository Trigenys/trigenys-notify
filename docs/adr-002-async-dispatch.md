# ADR-002 — Durable asynchronous dispatch (proposed)

Date: 2026-12-02. Roadmap NTF-01 to NTF-04, initial implementation slice.

## Baseline

Code review: synchronous routes for transactional SMTP, interactive Telegram, direct WhatsApp and group WhatsApp; Atelier Meta route; provider adapters and channel-specific receipts already exist. Xeption owns its source outbox, staff authorization and callbacks. Existing v1 HTTP 202 is provider acceptance, not proof of receipt. Do not change this contract or route existing traffic into the new pipeline implicitly.

Read-only D1 snapshot (2026-12-02): notify_whatsapp_receipts 52 retained rows; notify_email_deliveries, notify_telegram_deliveries and notify_whatsapp_direct_deliveries 0 each. These are retained row counts, not lifetime sends, throughput, latency or delivery rates; cleanup and other send paths affect them. Historical traffic, provider quotas, actual delivery and latency/cost baselines remain to be measured. Initial staging targets to validate: zero silent loss in fault-injection tests, one active delivery claim per job, no cross-tenant access, and bounded queue publishing/processing. Numerical latency and capacity SLOs remain provisional until measured.

## Decision

Keep the current Worker and D1. Introduce a separate versioned opt-in async intake. Persist the authorized, canonical event and outbox atomically in a single D1 job row before acknowledging it. Future v2 202 means durably accepted by Notify, not accepted by the provider. No dual write to Queue and D1 in the request transaction.

Cloudflare Queue messages carry references only (project, channel, eventId, priority); no destination, text, OTP, credential or ciphertext. Encrypt the validated payload with AES-GCM using a distinct server-owned encryption key and metadata as associated data. Use keyed HMAC fingerprints for idempotency. Future key management must support stable fingerprint keys, versioned decryption keys, rotation and retention; no key material committed. No new production key is needed for this unconnected foundation. Future ingress must authenticate and resolve current channel policy before intake; consumer revalidates authorization, policy, expiry, provider identity and appropriate quota before each actual provider call. Priority is assigned by server policy, never trusted from client input.

Queue producer claims a bounded due job via D1, publishes its reference and reschedules reconciliation. Queue delivery is at least once; missed publishes and crashes are recovered with leases, and duplicate references are harmless at the D1 claim boundary. Pending jobs are eligible only before expiry and due time. A conditional update acquires a unique delivery token. Sending jobs with expired claims are marked uncertain, not reclaimed. Retry only a proven non-acceptance, with bounded backoff, jitter, provider Retry-After and maximum attempts. A stale or ambiguous result cannot authorize a blind resend. Terminal rows erase ciphertext and retain an idempotency tombstone. Define tombstone retention, audit/replay and key retirement before rollout.

Three proposed queues: critical, transactional, bulk, each with DLQ. Configure bounded batches and concurrency; reserve capacity at shared providers, enforce tenant/provider quotas and fairness. Queue DLQ captures transport/consumer failures; terminal D1 states separately capture business/provider outcomes. Do not allow DLQ replay to bypass authorization, expiry or an uncertain outcome. Initial outbox code supports a bounded publish operation per priority and claim/finish/reconciliation, not provisioned queues or provider consumption.

## Rollout gates

1. CI and local SQL/crypto tests, no production routes touched.
2. Review schema, actual provider classifications, credential lifecycle, and privacy retention; add authenticated versioned intake and status endpoint, channel validation reuse and tenant admission.
3. Configure separate staging queues and DLQs, bind consumers; reconcile due work with a bounded scheduler and prompt publish after intake. Tune reconciliation frequency for critical deadlines; existing five-minute cron alone is not sufficient for short-lived OTPs.
4. Measure latency, queue age, depth, cost, provider concurrency and per-tenant fairness; load and fault-injection tests, including crash before/after publish and provider acceptance.
5. Canary a single approved noncritical channel. Keep v1 unchanged, forbid parallel sending of same logical event, drain or pause on rollback; never automatically replay uncertain sends.
6. Separate approval for production resource provisioning and cutover.

References: [Cloudflare delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/), [Queues configuration](https://developers.cloudflare.com/queues/configuration/), [D1](https://developers.cloudflare.com/d1/).
