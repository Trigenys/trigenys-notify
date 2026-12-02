-- Separate shared SMTP/WAHA attempt ledger: contains no destinations or payloads.
CREATE TABLE IF NOT EXISTS notify_transport_attempts (
 reservation_id TEXT PRIMARY KEY,
 transport TEXT NOT NULL CHECK(transport IN ('smtp','waha')),
 project TEXT NOT NULL,
 created_at_ms INTEGER NOT NULL,
 lease_until_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notify_transport_attempt_rate ON notify_transport_attempts(transport,created_at_ms);
CREATE INDEX IF NOT EXISTS idx_notify_transport_attempt_lease ON notify_transport_attempts(transport,lease_until_ms);
CREATE INDEX IF NOT EXISTS idx_notify_transport_attempt_cleanup ON notify_transport_attempts(created_at_ms);
