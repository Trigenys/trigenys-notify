-- Opt-in shared Telegram budget. Existing reservation rows remain valid.
ALTER TABLE notify_telegram_attempts ADD COLUMN bot_id TEXT;
ALTER TABLE notify_telegram_attempts ADD COLUMN bot_recipient_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_notify_telegram_attempt_bot
 ON notify_telegram_attempts(bot_id,created_at_ms) WHERE bot_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_notify_telegram_attempt_bot_recipient
 ON notify_telegram_attempts(bot_id,bot_recipient_hash,created_at_ms) WHERE bot_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS notify_telegram_bot_cooldown (
 bot_id TEXT PRIMARY KEY,
 until_ms INTEGER NOT NULL
);
