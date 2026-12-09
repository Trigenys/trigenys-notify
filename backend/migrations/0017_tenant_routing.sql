-- Tenant registry, inbound routing, outbound idempotency and scheduled jobs.
-- Additive only: no existing table is altered. Secrets are never stored here: the
-- *_secret_env / *_token_env columns hold the NAME of a Worker secret, not its value.
-- Contact numbers used for inbound lookup are keyed HMACs (contact_hash), never plaintext.

-- A consumer product (e.g. an assistant) and its integration endpoints.
CREATE TABLE IF NOT EXISTS notify_products (
  product TEXT PRIMARY KEY CHECK(length(product) BETWEEN 2 AND 49),
  inbound_url TEXT,
  inbound_secret_env TEXT,
  unattached_sender TEXT NOT NULL DEFAULT 'drop' CHECK(unattached_sender IN ('drop','forward')),
  jobs_base_url TEXT,
  jobs_token_env TEXT,
  payments_base_url TEXT,
  payments_token_env TEXT,
  -- {"renewal":{"default_plan","plans":{name:{months,amount_xaf}}},"summaries":{"day":true,"week":"08:00","month":"08:00"},"window_hours":24}
  settings_json TEXT NOT NULL DEFAULT '{}',
  updated_at_ms INTEGER NOT NULL
);

-- Receiving endpoints (WAHA session name or Meta phone_number_id) owned by a product.
CREATE TABLE IF NOT EXISTS notify_inbound_endpoints (
  channel TEXT NOT NULL CHECK(channel IN ('waha','meta_cloud')),
  endpoint TEXT NOT NULL,
  product TEXT NOT NULL REFERENCES notify_products(product),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY(channel,endpoint)
);

-- tenant_id is the consumer's account_id. channel is switchable at runtime (no redeploy).
CREATE TABLE IF NOT EXISTS notify_tenants (
  tenant_id TEXT PRIMARY KEY CHECK(length(tenant_id) BETWEEN 1 AND 64),
  product TEXT NOT NULL REFERENCES notify_products(product),
  channel TEXT NOT NULL CHECK(channel IN ('waha','meta_cloud')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  locale TEXT NOT NULL DEFAULT 'fr' CHECK(locale IN ('fr','en')),
  -- Address for platform-initiated notices (renewal J-7 / read-only J0). Never logged in full.
  notify_to TEXT,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notify_tenants_product ON notify_tenants(product);

-- Numbers attached to a tenant: inbound messages from them carry this tenant_id.
CREATE TABLE IF NOT EXISTS notify_tenant_contacts (
  contact_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES notify_tenants(tenant_id) ON DELETE CASCADE,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notify_tenant_contacts_tenant ON notify_tenant_contacts(tenant_id);

-- Inbound de-duplication on (channel, message_id). No message content is persisted:
-- a failed forward is released ('failed') so the provider's own webhook retry reprocesses it.
CREATE TABLE IF NOT EXISTS notify_inbound_messages (
  channel TEXT NOT NULL CHECK(channel IN ('waha','meta_cloud')),
  message_id TEXT NOT NULL,
  product TEXT NOT NULL,
  tenant_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('forwarding','forwarded','failed','dropped')),
  claim_token TEXT NOT NULL,
  attempts INTEGER NOT NULL CHECK(attempts>=1),
  lease_until_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY(channel,message_id)
);
CREATE INDEX IF NOT EXISTS idx_notify_inbound_messages_created ON notify_inbound_messages(created_at_ms);

-- Last inbound message per (tenant, contact): Meta 24-hour customer service window.
CREATE TABLE IF NOT EXISTS notify_contact_windows (
  tenant_id TEXT NOT NULL,
  contact_hash TEXT NOT NULL,
  last_inbound_ms INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,contact_hash)
);

-- Outbound idempotency for POST /v1/messages: same key => same stored response, zero writes.
CREATE TABLE IF NOT EXISTS notify_outbound_messages (
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('sending','sent','retry','rejected','uncertain')),
  claim_token TEXT NOT NULL,
  attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 5),
  response_json TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  lease_until_ms INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_notify_outbound_messages_created ON notify_outbound_messages(created_at_ms);

-- Per-subject recurring schedules (e.g. a shop's summary time), refreshed from the product.
CREATE TABLE IF NOT EXISTS notify_schedules (
  tenant_id TEXT NOT NULL REFERENCES notify_tenants(tenant_id) ON DELETE CASCADE,
  subject_id TEXT NOT NULL,
  local_time TEXT NOT NULL CHECK(local_time GLOB '[0-2][0-9]:[0-5][0-9]'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  source_hash TEXT NOT NULL,
  refreshed_at_ms INTEGER NOT NULL,
  PRIMARY KEY(tenant_id,subject_id)
);

-- Durable one-shot jobs. job_key is the business idempotency key: INSERT OR IGNORE
-- guarantees a deadline/period is never scheduled (hence sent) twice.
CREATE TABLE IF NOT EXISTS notify_jobs (
  job_key TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('summary','renewal_reminder','read_only_notice')),
  due_at_ms INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','running','done','failed','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notify_jobs_due ON notify_jobs(state,due_at_ms);
CREATE INDEX IF NOT EXISTS idx_notify_jobs_tenant ON notify_jobs(tenant_id,kind,state);
