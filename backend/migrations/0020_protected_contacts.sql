-- Operator (superadmin) numbers: a protected contact keeps its route. Detaching it, or disabling
-- its tenant, is refused until it is re-attached with "protected":false.
-- Additive column with a default; the previous Worker version never reads it.
ALTER TABLE notify_tenant_contacts ADD COLUMN protected INTEGER NOT NULL DEFAULT 0;
