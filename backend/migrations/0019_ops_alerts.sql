-- Dedup state of POST /v1/alerts: one row per (caller, dedup_key), last delivered request.
-- Additive table; the previous Worker version never reads it.
CREATE TABLE IF NOT EXISTS notify_ops_alerts (
  caller TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  last_sent_ms INTEGER NOT NULL,
  PRIMARY KEY (caller, dedup_key)
);
