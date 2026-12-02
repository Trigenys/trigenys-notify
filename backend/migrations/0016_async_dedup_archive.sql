-- Preserve a compact, durable dedup fence when old resolved jobs are retired.
-- No payload, recipient, encryption key, lease or retry metadata is retained.
CREATE TABLE IF NOT EXISTS notify_async_dedup_archive (
 project TEXT NOT NULL,
 channel TEXT NOT NULL,
 event_id TEXT NOT NULL,
 priority TEXT NOT NULL,
 payload_hash TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('accepted','dead','expired')),
 expires_at_ms INTEGER NOT NULL,
 updated_at_ms INTEGER NOT NULL,
 PRIMARY KEY(project,channel,event_id)
) WITHOUT ROWID;

-- statement-breakpoint
-- Atomic with the original DELETE, including concurrent intake transactions.
CREATE TRIGGER IF NOT EXISTS notify_async_archive_before_delete
 BEFORE DELETE ON notify_async_jobs
 BEGIN
   SELECT CASE WHEN OLD.state NOT IN ('accepted','dead','expired') OR OLD.sealed_payload IS NOT NULL
     OR EXISTS(SELECT 1 FROM notify_async_replay_audit a WHERE a.project=OLD.project AND a.channel=OLD.channel AND a.event_id=OLD.event_id)
     THEN RAISE(ABORT,'PROTECTED_ASYNC_JOB') END;
   INSERT INTO notify_async_dedup_archive(project,channel,event_id,priority,payload_hash,state,expires_at_ms,updated_at_ms)
     VALUES(OLD.project,OLD.channel,OLD.event_id,OLD.priority,OLD.payload_hash,OLD.state,OLD.expires_at_ms,OLD.updated_at_ms);
 END;
-- statement-breakpoint
CREATE TRIGGER IF NOT EXISTS notify_async_archive_prevent_reuse
 BEFORE INSERT ON notify_async_jobs
 WHEN EXISTS(SELECT 1 FROM notify_async_dedup_archive a WHERE a.project=NEW.project AND a.channel=NEW.channel AND a.event_id=NEW.event_id)
 BEGIN
   SELECT RAISE(IGNORE);
 END;
