-- Bound active backlog queries without scanning terminal tombstones.
CREATE INDEX IF NOT EXISTS idx_notify_async_active_project_lane
  ON notify_async_jobs(project,priority,state,publish_after_ms)
  WHERE state IN ('pending','sending');
CREATE INDEX IF NOT EXISTS idx_notify_async_active_lane
  ON notify_async_jobs(priority,state)
  WHERE state IN ('pending','sending');
