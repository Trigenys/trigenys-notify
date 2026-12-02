-- Metadata-only ledger for authorized republish requests. No payloads or credentials.
CREATE TABLE IF NOT EXISTS notify_async_replay_audit (
  request_id TEXT PRIMARY KEY,
  source_queue TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  project TEXT NOT NULL,
  channel TEXT NOT NULL,
  event_id TEXT NOT NULL,
  priority TEXT NOT NULL CHECK(priority IN ('critical','transactional','bulk')),
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('BROKER_RECOVERED','OPERATOR_VERIFIED')),
  requested_at_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('requested','scheduled')),
  UNIQUE(source_queue,source_message_id)
);
CREATE INDEX IF NOT EXISTS idx_notify_async_replay_job
 ON notify_async_replay_audit(project,channel,event_id,requested_at_ms);
