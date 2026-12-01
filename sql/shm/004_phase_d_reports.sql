-- Service Health & Incident Management Platform
-- Phase D Schema: Public Status Page Indexes, Scheduled Reports & Report Runs

CREATE INDEX IF NOT EXISTS idx_services_public
  ON services(workspace_id)
  WHERE is_public = TRUE;

CREATE INDEX IF NOT EXISTS idx_incidents_public
  ON incidents(workspace_id, created_at DESC)
  WHERE is_public = TRUE;

CREATE INDEX IF NOT EXISTS idx_maint_public
  ON maintenance_windows(workspace_id, ends_at DESC)
  WHERE is_public = TRUE;

CREATE TABLE IF NOT EXISTS scheduled_reports (
  schedule_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id         UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  service_id           UUID REFERENCES services(service_id) ON DELETE SET NULL,
  created_by           UUID REFERENCES users(user_id) ON DELETE SET NULL,
  name                 TEXT NOT NULL,
  format               TEXT NOT NULL CHECK (format IN ('csv','xlsx')),
  period_days          INTEGER NOT NULL DEFAULT 7 CHECK (period_days BETWEEN 1 AND 90),
  cron_expr            TEXT NOT NULL,
  timezone             TEXT NOT NULL DEFAULT 'UTC',
  enabled              BOOLEAN NOT NULL DEFAULT TRUE,
  lease_token          UUID,
  locked_at            TIMESTAMPTZ,
  next_run_at          TIMESTAMPTZ NOT NULL,
  last_run_at          TIMESTAMPTZ,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_scheduled_reports_due
  ON scheduled_reports(next_run_at)
  WHERE enabled = TRUE;

CREATE TABLE IF NOT EXISTS report_runs (
  report_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  schedule_id    UUID REFERENCES scheduled_reports(schedule_id) ON DELETE SET NULL,
  service_id     UUID REFERENCES services(service_id) ON DELETE SET NULL,
  requested_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  occurrence_key TEXT NOT NULL UNIQUE, -- manual:<report_id> or sched:<schedule_id>:<scheduled_for_iso>
  format         TEXT NOT NULL CHECK (format IN ('csv','xlsx')),
  period_days    INTEGER NOT NULL DEFAULT 7 CHECK (period_days BETWEEN 1 AND 90),
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','completed','failed')),
  attempts       INTEGER NOT NULL DEFAULT 0,
  enqueued_at    TIMESTAMPTZ,
  lease_token    UUID,
  locked_at      TIMESTAMPTZ,
  s3_key         TEXT,
  file_size_bytes BIGINT,
  error_message  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_report_runs_workspace ON report_runs(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_report_runs_recovery ON report_runs(status, enqueued_at, locked_at) WHERE status IN ('pending','running','failed');
