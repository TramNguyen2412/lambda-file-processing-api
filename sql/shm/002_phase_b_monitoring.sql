-- Service Health & Incident Management Platform
-- Phase B Schema: Services, Monitors, Health Checks, Maintenance Windows, Outbox, Audit & Daily Summaries

CREATE TABLE IF NOT EXISTS services (
  service_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  description   TEXT,
  is_public     BOOLEAN NOT NULL DEFAULT FALSE,
  created_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, name),
  UNIQUE (workspace_id, service_id)
);

CREATE TABLE IF NOT EXISTS monitors (
  monitor_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id             UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  service_id               UUID NOT NULL,
  name                     TEXT NOT NULL,
  url                      TEXT NOT NULL,
  http_method              TEXT NOT NULL DEFAULT 'GET',
  expected_status_codes    INTEGER[] NOT NULL DEFAULT '{200}',
  timeout_ms               INTEGER NOT NULL DEFAULT 5000 CHECK (timeout_ms BETWEEN 1000 AND 15000),
  interval_seconds         INTEGER NOT NULL DEFAULT 60 CHECK (interval_seconds IN (60, 180, 300, 600, 900)),
  failure_threshold        INTEGER NOT NULL DEFAULT 3 CHECK (failure_threshold BETWEEN 1 AND 10),
  recovery_threshold       INTEGER NOT NULL DEFAULT 2 CHECK (recovery_threshold BETWEEN 1 AND 10),
  auto_resolve_on_recovery BOOLEAN NOT NULL DEFAULT TRUE,
  monitor_status           TEXT NOT NULL DEFAULT 'active',
  health_state             TEXT NOT NULL DEFAULT 'unknown',
  consecutive_failures     INTEGER NOT NULL DEFAULT 0,
  consecutive_successes    INTEGER NOT NULL DEFAULT 0,
  in_flight                BOOLEAN NOT NULL DEFAULT FALSE,
  dispatch_lease_token     UUID,
  last_dispatched_at       TIMESTAMPTZ,
  next_check_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_checked_at          TIMESTAMPTZ,
  cooldown_until           TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_http_method CHECK (http_method IN ('GET','HEAD','POST')),
  CONSTRAINT valid_monitor_status CHECK (monitor_status IN ('active','paused')),
  CONSTRAINT valid_health_state CHECK (health_state IN ('unknown','up','degraded','down','maintenance')),
  UNIQUE (workspace_id, monitor_id),
  FOREIGN KEY (workspace_id, service_id) REFERENCES services(workspace_id, service_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_monitors_due ON monitors(next_check_at) WHERE monitor_status = 'active';
CREATE INDEX IF NOT EXISTS idx_monitors_service ON monitors(workspace_id, service_id);

CREATE TABLE IF NOT EXISTS health_check_results (
  check_id       BIGSERIAL PRIMARY KEY,
  monitor_id     UUID NOT NULL,
  workspace_id   UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  status         TEXT NOT NULL,
  http_status    INTEGER,
  response_ms    INTEGER,
  failure_reason TEXT,
  checked_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_check_status CHECK (status IN ('success','failure','timeout','in_maintenance')),
  FOREIGN KEY (workspace_id, monitor_id) REFERENCES monitors(workspace_id, monitor_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_checks_monitor_time ON health_check_results(monitor_id, checked_at DESC);
CREATE INDEX IF NOT EXISTS idx_checks_workspace_time ON health_check_results(workspace_id, checked_at DESC);

CREATE TABLE IF NOT EXISTS maintenance_windows (
  window_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  service_id      UUID,
  title           TEXT NOT NULL,
  description     TEXT,
  starts_at       TIMESTAMPTZ NOT NULL,
  ends_at         TIMESTAMPTZ NOT NULL,
  suppress_alerts BOOLEAN NOT NULL DEFAULT TRUE,
  is_public       BOOLEAN NOT NULL DEFAULT TRUE,
  created_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_window_range CHECK (ends_at > starts_at),
  FOREIGN KEY (workspace_id, service_id) REFERENCES services(workspace_id, service_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_maint_active ON maintenance_windows(workspace_id, starts_at, ends_at);

CREATE TABLE IF NOT EXISTS outbox (
  id             BIGSERIAL PRIMARY KEY,
  event_id       UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  workspace_id   UUID REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  aggregate_type TEXT NOT NULL,
  aggregate_id   UUID NOT NULL,
  event_type     TEXT NOT NULL,
  dedup_key      TEXT NOT NULL UNIQUE,
  payload        JSONB NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending',
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  lease_token    UUID,
  locked_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at   TIMESTAMPTZ,
  CONSTRAINT valid_outbox_status CHECK (status IN ('pending','published','failed'))
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox(created_at) WHERE status IN ('pending','failed');

CREATE TABLE IF NOT EXISTS audit_logs (
  id           BIGSERIAL PRIMARY KEY,
  workspace_id UUID REFERENCES workspaces(workspace_id) ON DELETE SET NULL,
  event_type   TEXT NOT NULL,
  aggregate_id UUID,
  message      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_ws_time ON audit_logs(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS daily_service_summaries (
  summary_date     DATE NOT NULL,
  service_id       UUID NOT NULL REFERENCES services(service_id) ON DELETE CASCADE,
  workspace_id     UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  total_checks     INTEGER NOT NULL DEFAULT 0,
  failed_checks    INTEGER NOT NULL DEFAULT 0,
  avg_response_ms  INTEGER,
  incidents_opened INTEGER NOT NULL DEFAULT 0,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (summary_date, service_id)
);

CREATE TABLE IF NOT EXISTS consumer_processed_events (
  consumer_name TEXT NOT NULL,
  event_id      TEXT NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (consumer_name, event_id)
);
