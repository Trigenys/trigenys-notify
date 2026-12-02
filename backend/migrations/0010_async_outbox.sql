-- Durable intake and outbox in one row: no dual-write transaction with Queues.
-- Payload is an authenticated ciphertext envelope, never plaintext or credentials.
CREATE TABLE IF NOT EXISTS notify_async_jobs (
  project TEXT NOT NULL,
  channel TEXT NOT NULL CHECK(channel IN ('email','telegram','whatsapp-direct','whatsapp')),
  event_id TEXT NOT NULL,
  priority TEXT NOT NULL CHECK(priority IN ('critical','transactional','bulk')),
  payload_hash TEXT NOT NULL,
  sealed_payload TEXT,
  state TEXT NOT NULL CHECK(state IN ('pending','sending','accepted','uncertain','dead','expired')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  due_at_ms INTEGER NOT NULL,
  publish_after_ms INTEGER NOT NULL,
  publish_token TEXT,
  delivery_token TEXT,
  delivery_deadline_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY(project,channel,event_id),
  CHECK(expires_at_ms>created_at_ms),
  CHECK((state IN ('pending','sending') AND sealed_payload IS NOT NULL) OR
        (state IN ('accepted','uncertain','dead','expired') AND sealed_payload IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_notify_async_due
  ON notify_async_jobs(priority,publish_after_ms,due_at_ms) WHERE state='pending';
CREATE INDEX IF NOT EXISTS idx_notify_async_expiry
  ON notify_async_jobs(state,expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_notify_async_claim
  ON notify_async_jobs(delivery_deadline_ms) WHERE state='sending';
