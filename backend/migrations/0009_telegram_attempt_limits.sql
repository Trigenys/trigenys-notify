-- Atomic admission ledger for actual Telegram send attempts; no raw recipient or payload.
CREATE TABLE IF NOT EXISTS notify_telegram_attempts (
  reservation_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  recipient_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notify_telegram_attempt_project ON notify_telegram_attempts(project,created_at_ms);
CREATE INDEX IF NOT EXISTS idx_notify_telegram_attempt_recipient ON notify_telegram_attempts(project,recipient_hash,created_at_ms);
CREATE INDEX IF NOT EXISTS idx_notify_telegram_attempt_expiry ON notify_telegram_attempts(created_at_ms);
