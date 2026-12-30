-- Opt-in, per-event confirmed receipts. Legacy operational alerts remain unchanged.
CREATE TABLE IF NOT EXISTS notify_confirmed_ops_alerts (
  caller TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  code TEXT NOT NULL,
  severity TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','retryable','uncertain','sent')),
  attempts INTEGER NOT NULL CHECK(attempts>=1),
  updated_ms INTEGER NOT NULL,
  next_attempt_ms INTEGER NOT NULL,
  reported_ms INTEGER,
  PRIMARY KEY(caller,dedup_key),
  UNIQUE(caller,request_id)
);
CREATE INDEX IF NOT EXISTS notify_confirmed_ops_alerts_updated ON notify_confirmed_ops_alerts(updated_ms);
