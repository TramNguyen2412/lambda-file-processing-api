export type WorkspaceRole = 'owner' | 'admin' | 'responder' | 'viewer';

export interface Workspace {
  workspace_id: string;
  name: string;
  slug: string;
  status_page_enabled: boolean;
  owner_id: string;
  role: WorkspaceRole;
  created_at?: string;
}

export interface Member {
  user_id: string;
  email: string;
  display_name: string;
  role: WorkspaceRole;
  joined_at: string;
}

export interface Invitation {
  invitation_id: string;
  email: string;
  role: string;
  status: string;
  expires_at: string;
}

export interface MonitorSummary {
  monitor_id: string;
  service_id: string;
  service_name: string;
  name: string;
  url: string;
  http_method: string;
  expected_status_codes?: number[];
  interval_seconds: number;
  timeout_ms: number;
  failure_threshold?: number;
  recovery_threshold?: number;
  monitor_status: 'active' | 'paused';
  health_state: 'unknown' | 'up' | 'degraded' | 'down' | 'maintenance';
  last_checked_at: string | null;
  last_response_ms?: number | null;
  uptime_24h?: number | null;
}

export interface CheckResultSummary {
  check_id: number;
  status: string;
  http_status: number | null;
  response_ms: number | null;
  failure_reason: string | null;
  checked_at: string;
}

export interface IncidentSummary {
  incident_id: string;
  title: string;
  severity: 'sev1' | 'sev2' | 'sev3' | 'sev4';
  status: 'investigating' | 'identified' | 'monitoring' | 'resolved';
  source: 'auto' | 'manual';
  service_name: string | null;
  acknowledged_at: string | null;
  escalated: boolean;
  is_public: boolean;
  created_at: string;
}

export interface ReportMetricsSummary {
  periodDays: number;
  effectiveChecks: number;
  failedChecks: number;
  uptimePct: number | null;
  avgResponseMs: number | null;
  p95ResponseMs: number | null;
  incidentCount: number;
  downtimeMinutes: number;
  mttaMinutes: number | null;
  mttrMinutes: number | null;
}

export interface NotificationMetadata {
  incidentId?: string;
  monitorId?: string;
  reportId?: string;
  workspaceId?: string;
  eventId?: string;
  severity?: string;
  newState?: string;
  [key: string]: unknown;
}

export interface NotificationSummary {
  notification_id: string;
  workspace_id?: string;
  type: string;
  title: string;
  body: string;
  metadata?: NotificationMetadata | null;
  read_at: string | null;
  created_at: string;
}
