-- Recent terminal-window health lookups; no scan of historical tombstones.
CREATE INDEX IF NOT EXISTS idx_notify_async_terminal_updated
 ON notify_async_jobs(updated_at_ms,priority,state)
 WHERE state IN ('accepted','uncertain','dead','expired');
