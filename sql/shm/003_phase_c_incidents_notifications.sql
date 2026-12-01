-- Service Health & Incident Management Platform
-- Phase C Schema: Incidents, Escalation, Notifications, Delivery Outbox, Push & WebSocket

CREATE TABLE IF NOT EXISTS escalation_policies (
  policy_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id          UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  unacked_after_minutes INTEGER NOT NULL DEFAULT 15 CHECK (unacked_after_minutes BETWEEN 5 AND 1440),
  escalate_to_role      TEXT NOT NULL DEFAULT 'admin',
  enabled               BOOLEAN NOT NULL DEFAULT TRUE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_esc_role CHECK (escalate_to_role IN ('admin','owner'))
);

CREATE TABLE IF NOT EXISTS incidents (
  incident_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  service_id        UUID REFERENCES services(service_id) ON DELETE SET NULL,
  source_monitor_id UUID REFERENCES monitors(monitor_id) ON DELETE SET NULL,
  title             TEXT NOT NULL,
  public_summary    TEXT,
  is_public         BOOLEAN NOT NULL DEFAULT FALSE,
  severity          TEXT NOT NULL DEFAULT 'sev3',
  status            TEXT NOT NULL DEFAULT 'investigating',
  source            TEXT NOT NULL DEFAULT 'auto',
  created_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  acknowledged_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  acknowledged_at   TIMESTAMPTZ,
  escalated         BOOLEAN NOT NULL DEFAULT FALSE,
  escalated_at      TIMESTAMPTZ,
  resolved_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  resolved_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_inc_severity CHECK (severity IN ('sev1','sev2','sev3','sev4')),
  CONSTRAINT valid_inc_status CHECK (status IN ('investigating','identified','monitoring','resolved')),
  CONSTRAINT valid_inc_source CHECK (source IN ('auto','manual'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_open_monitor
  ON incidents(source_monitor_id)
  WHERE source_monitor_id IS NOT NULL AND status != 'resolved';
CREATE INDEX IF NOT EXISTS idx_incidents_workspace_status ON incidents(workspace_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_escalation
  ON incidents(status, escalated, created_at)
  WHERE status != 'resolved' AND acknowledged_at IS NULL AND escalated = FALSE;

CREATE TABLE IF NOT EXISTS incident_monitors (
  incident_id  UUID NOT NULL REFERENCES incidents(incident_id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  monitor_id   UUID NOT NULL,
  linked_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (incident_id, monitor_id),
  FOREIGN KEY (workspace_id, monitor_id) REFERENCES monitors(workspace_id, monitor_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS incident_assignments (
  incident_id UUID NOT NULL REFERENCES incidents(incident_id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  assigned_by UUID NOT NULL REFERENCES users(user_id),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (incident_id, user_id)
);

CREATE TABLE IF NOT EXISTS incident_events (
  event_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id  UUID NOT NULL REFERENCES incidents(incident_id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  actor_id     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  event_type   TEXT NOT NULL,
  message      TEXT NOT NULL,
  metadata     JSONB NOT NULL DEFAULT '{}',
  is_public    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_incident_events_timeline ON incident_events(incident_id, created_at ASC);

CREATE TABLE IF NOT EXISTS incident_comments (
  comment_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id  UUID NOT NULL REFERENCES incidents(incident_id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  author_id    UUID NOT NULL REFERENCES users(user_id),
  body         TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_incident_comments_inc ON incident_comments(incident_id, created_at ASC);

CREATE TABLE IF NOT EXISTS notifications (
  notification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  source_event_id UUID NOT NULL,
  type            TEXT NOT NULL,
  title           TEXT NOT NULL,
  body            TEXT NOT NULL,
  metadata        JSONB NOT NULL DEFAULT '{}',
  read_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, source_event_id)
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, created_at DESC) WHERE read_at IS NULL;

CREATE TABLE IF NOT EXISTS notification_deliveries (
  delivery_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id UUID NOT NULL REFERENCES notifications(notification_id) ON DELETE CASCADE,
  channel         TEXT NOT NULL CHECK (channel IN ('ws','email','push')),
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed','skipped')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  lease_token     UUID,
  locked_at       TIMESTAMPTZ,
  sent_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (notification_id, channel)
);
CREATE INDEX IF NOT EXISTS idx_notif_deliveries_pending ON notification_deliveries(created_at) WHERE status IN ('pending','sending');

CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id       UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  workspace_id  UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  ws_enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  email_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  push_enabled  BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (user_id, workspace_id)
);

CREATE TABLE IF NOT EXISTS device_tokens (
  device_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  platform     TEXT NOT NULL DEFAULT 'android' CHECK (platform IN ('android','ios')),
  token        TEXT NOT NULL UNIQUE,
  endpoint_arn TEXT,
  is_active    BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_device_tokens_user_active ON device_tokens(user_id) WHERE is_active = TRUE;

CREATE TABLE IF NOT EXISTS ws_connections (
  connection_id TEXT PRIMARY KEY,
  user_id       UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  connected_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ws_connections_user ON ws_connections(user_id);

CREATE TABLE IF NOT EXISTS ws_tickets (
  ticket_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
