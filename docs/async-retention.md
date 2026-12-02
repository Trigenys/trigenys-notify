# Async data lifecycle — proposed retention policy

Keep encrypted job payloads only while pending/sending; terminal transitions already clear them. Terminal metadata is necessary for idempotency, including expired events and cross-version Telegram receipts. Do not interpret ciphertext deletion as removal of every identifier.

Initial proposed minimums: 30 days after both terminal transition and expiry for accepted/dead/expired metadata; 90 days after replay request for completed audit records. Uncertain outcomes, active jobs, unfinished audit requests, and jobs linked to existing audit records remain protected. An audit attached to a job with uncertain outcome is not eligible. Missing linked jobs require investigation. Actual retention may need to be longer depending on producer retry/idempotency contracts and regulatory/operational obligations.

The read-only preview function reports aggregate counts, never deletes rows, returns no payloads or event IDs, and fails closed on invalid policy. It is intentionally not on a cron or HTTP route. Full ledger scans should be reviewed under load before recurring use. No automatic purge is configured. Audit-linked tombstones remain protected until separately approved audit resolution and retention rules are implemented. Do not infer that an eligible candidate may already be deleted.

Before enabling purge, ratify the idempotency horizon with all producers, reject reuse of old IDs even after tombstone expiry (or keep durable dedup evidence), align synchronous provider receipts and key rotation, determine DLQ retention/resolution and backups, measure D1 costs and validate bounded transactional deletion with explicit authorization and audit. The Cloudflare broker's own retention is independent. A purge must not resurrect uncertain work or cause duplicate sends. No new external data collection or schedule.

Remote tests on 2026-12-02 used synthetic data only, with terminal encrypted payloads cleared. See async-dlq-replay.md for exact qualification evidence.
