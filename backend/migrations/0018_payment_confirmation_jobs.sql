-- Adds the payment_confirmation job kind. SQLite cannot alter a CHECK constraint, so the table is
-- rebuilt with every row copied unchanged. Compatible with the previous Worker version: it only
-- widens the accepted kinds.
CREATE TABLE notify_jobs_v18 (
  job_key TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('summary','renewal_reminder','read_only_notice','payment_confirmation')),
  due_at_ms INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','running','done','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
INSERT INTO notify_jobs_v18(job_key,tenant_id,kind,due_at_ms,payload_json,state,attempts,lease_until_ms,last_error,created_at_ms,updated_at_ms)
  SELECT job_key,tenant_id,kind,due_at_ms,payload_json,state,attempts,lease_until_ms,last_error,created_at_ms,updated_at_ms FROM notify_jobs;
DROP TABLE notify_jobs;
ALTER TABLE notify_jobs_v18 RENAME TO notify_jobs;
CREATE INDEX IF NOT EXISTS idx_notify_jobs_due ON notify_jobs(state,due_at_ms);
CREATE INDEX IF NOT EXISTS idx_notify_jobs_tenant ON notify_jobs(tenant_id,kind,state);
