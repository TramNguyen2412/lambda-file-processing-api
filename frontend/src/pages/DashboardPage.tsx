import React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { MonitorsDonutChart, Sparkline, SystemOverviewChart } from '../components/DashboardCharts';
import {
  IconCheckCircle,
  IconIncidents,
  IconMonitors,
  IconReports,
  IconUsers,
  IconWorkspaces,
  IconZap,
  ShmShieldLogo,
} from '../components/Icons';
import type {
  CheckResultSummary,
  IncidentSummary,
  MonitorSummary,
  ReportMetricsSummary,
  Workspace,
} from '../types';

interface DashboardPageProps {
  workspaces: Workspace[];
  activeWs: Workspace | null;
  monitors: MonitorSummary[];
  incidents: IncidentSummary[];
  checks: CheckResultSummary[];
  metrics: ReportMetricsSummary | null;
  days: number;
  onDaysChange: (days: number) => void;
  loading: boolean;
  searchQuery: string;
}

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

function mapIncidentBadge(status: IncidentSummary['status']): { label: string; cls: string; dot: string } {
  if (status === 'resolved') return { label: 'Resolved', cls: 'pill-ok', dot: '#10b981' };
  if (status === 'monitoring') return { label: 'Monitoring', cls: 'pill-info', dot: '#2563eb' };
  if (status === 'identified') return { label: 'Identified', cls: 'pill-warn', dot: '#f59e0b' };
  return { label: 'Investigating', cls: 'pill-danger', dot: '#ef4444' };
}

export function DashboardPage({
  workspaces,
  activeWs,
  monitors,
  incidents,
  checks,
  metrics,
  days,
  onDaysChange,
  loading,
  searchQuery,
}: DashboardPageProps) {
  const navigate = useNavigate();
  const q = searchQuery.trim().toLowerCase();

  const openIncidents = incidents.filter((i) => i.status !== 'resolved');
  const filteredIncidents = q
    ? incidents.filter(
        (i) =>
          i.title.toLowerCase().includes(q) ||
          i.severity.toLowerCase().includes(q) ||
          (i.service_name || '').toLowerCase().includes(q),
      )
    : incidents;
  const recentIncidents = filteredIncidents.slice(0, 4);

  const responseSeries = checks
    .slice(0, 12)
    .reverse()
    .map((c) => c.response_ms ?? 0);

  const activeMonitors = monitors.filter((m) => m.monitor_status === 'active');
  const activeUptimeValues = activeMonitors.map((m) => m.uptime_24h).filter((v): v is number => v != null);
  const activeAvgUptime =
    activeUptimeValues.length > 0
      ? activeUptimeValues.reduce((s, v) => s + v, 0) / activeUptimeValues.length
      : null;

  const uptimeDisplay =
    activeAvgUptime !== null
      ? `${activeAvgUptime.toFixed(1)}%`
      : metrics && metrics.uptimePct !== null
        ? `${metrics.uptimePct.toFixed(1)}%`
        : activeMonitors.length > 0 && activeMonitors.every((m) => m.health_state === 'up')
          ? '100.0%'
          : '—';

  const avgResponseDisplay =
    metrics && metrics.avgResponseMs !== null
      ? `${Math.round(metrics.avgResponseMs)} ms`
      : checks.length > 0
        ? `${Math.round(checks.reduce((s, c) => s + (c.response_ms ?? 0), 0) / checks.length)} ms`
        : '—';

  return (
    <div className="page-stack">
      {/* Hero Banner */}
      <section className="hero-banner">
        <div className="hero-left">
          <div className="hero-icon-box">
            <ShmShieldLogo size={38} />
          </div>
          <div>
            <h1 className="hero-title">Service Health &amp; Incident Management</h1>
            <p className="hero-subtitle">Monitor &bull; Detect &bull; Respond &bull; Resolve</p>
          </div>
        </div>
        <div className="hero-right">
          {activeWs ? (
            <div className="hero-ws-chip">
              <span>Workspace:</span>
              <strong>{activeWs.name}</strong>
              {activeWs.status_page_enabled && (
                <Link to={`/status/${activeWs.slug}`} className="hero-status-link">
                  Public Status &rarr;
                </Link>
              )}
            </div>
          ) : (
            <button type="button" className="hero-cta" onClick={() => navigate('/workspaces')}>
              Create Workspace
            </button>
          )}
        </div>
      </section>

      {/* 4 KPI Cards */}
      <section className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-top">
            <div className="kpi-icon kpi-blue">
              <IconMonitors size={20} />
            </div>
            <div>
              <div className="kpi-value">{loading ? '…' : monitors.length}</div>
              <div className="kpi-label">Monitors</div>
            </div>
            <span className="kpi-meta">{monitors.filter((m) => m.monitor_status === 'active').length} active</span>
          </div>
          <Sparkline id="monitors" values={monitors.length ? [1, 2, monitors.length] : [0, 0]} color="#2563eb" />
        </div>

        <div className="kpi-card">
          <div className="kpi-top">
            <div className="kpi-icon kpi-amber">
              <IconIncidents size={20} />
            </div>
            <div>
              <div className="kpi-value">{loading ? '…' : openIncidents.length}</div>
              <div className="kpi-label">Open Incidents</div>
            </div>
            <span className="kpi-meta">{incidents.length} total</span>
          </div>
          <Sparkline id="incidents" values={openIncidents.length ? [1, openIncidents.length] : [0, 0]} color="#f59e0b" />
        </div>

        <div className="kpi-card">
          <div className="kpi-top">
            <div className="kpi-icon kpi-green">
              <IconCheckCircle size={20} />
            </div>
            <div>
              <div className="kpi-value">{loading ? '…' : uptimeDisplay}</div>
              <div className="kpi-label">Service Uptime</div>
            </div>
            <span className="kpi-meta">{days}d window</span>
          </div>
          <Sparkline
            id="uptime"
            values={metrics?.uptimePct != null ? [98, 99, metrics.uptimePct] : [0, 0]}
            color="#10b981"
          />
        </div>

        <div className="kpi-card">
          <div className="kpi-top">
            <div className="kpi-icon kpi-purple">
              <IconWorkspaces size={20} />
            </div>
            <div>
              <div className="kpi-value">{workspaces.length}</div>
              <div className="kpi-label">Workspaces</div>
            </div>
            <span className="kpi-meta">{activeWs?.role || 'none'}</span>
          </div>
          <Sparkline id="workspaces" values={workspaces.length ? [1, workspaces.length] : [0, 0]} color="#8b5cf6" />
        </div>
      </section>

      {/* Main 2-column grid */}
      <section className="dashboard-main-grid">
        <div className="card">
          <div className="card-header">
            <div className="card-title-row">
              <IconReports size={18} />
              <h3>System Overview</h3>
            </div>
            <div className="row" style={{ gap: 12 }}>
              <span className="chart-legend-pill">
                <span className="legend-dot" style={{ background: '#2563eb' }} /> Uptime
              </span>
              <span className="chart-legend-pill">
                <span className="legend-dot" style={{ background: '#10b981' }} /> Response Time (ms)
              </span>
              <select
                aria-label="Overview timeframe"
                value={days}
                onChange={(e) => onDaysChange(Number(e.target.value))}
                className="compact-select"
              >
                <option value={1}>Last 24 hours</option>
                <option value={7}>Last 7 days</option>
                <option value={30}>Last 30 days</option>
              </select>
            </div>
          </div>
          {loading && checks.length === 0 ? (
            <div className="skeleton-line" style={{ height: 180, width: '100%' }} />
          ) : (
            <SystemOverviewChart checks={checks} />
          )}
          <div className="helper-text" style={{ marginTop: 6 }}>
            Service Uptime is calculated from active monitors only (paused monitors are excluded).
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div className="card-title-row">
              <span style={{ color: '#ef4444', display: 'inline-flex' }}>
                <IconIncidents size={18} />
              </span>
              <h3>Recent Incidents</h3>
            </div>
            <Link to="/incidents" className="view-all-link">
              View all &rarr;
            </Link>
          </div>
          {recentIncidents.length === 0 ? (
            <div className="empty-inline">
              {activeWs
                ? 'No incidents recorded in this workspace.'
                : 'Select or create a workspace to view incidents.'}
            </div>
          ) : (
            <div className="recent-list">
              {recentIncidents.map((inc) => {
                const badge = mapIncidentBadge(inc.status);
                return (
                  <div
                    key={inc.incident_id}
                    className="recent-item"
                    onClick={() => navigate('/incidents')}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => e.key === 'Enter' && navigate('/incidents')}
                  >
                    <span className="recent-dot" style={{ background: badge.dot }} />
                    <div className="recent-body">
                      <div className="recent-code">
                        #{inc.incident_id.slice(0, 8).toUpperCase()} &middot; {inc.severity.toUpperCase()}
                      </div>
                      <div className="recent-title">{inc.title}</div>
                    </div>
                    <div className="recent-meta">
                      <span className={`pill ${badge.cls}`}>{badge.label}</span>
                      <span className="recent-time">{formatRelativeTime(inc.created_at)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Bottom 3-column grid */}
      <section className="dashboard-bottom-grid">
        <div className="card">
          <div className="card-header">
            <h3>Monitors by Status</h3>
          </div>
          <MonitorsDonutChart monitors={monitors} />
        </div>

        <div className="card">
          <div className="card-header">
            <div className="card-title-row">
              <span style={{ color: '#2563eb', display: 'inline-flex' }}>
                <IconZap size={18} />
              </span>
              <h3>Response Time</h3>
            </div>
          </div>
          <div className="response-metric">
            <span className="response-big">{avgResponseDisplay}</span>
            {metrics?.p95ResponseMs != null && (
              <span className="pill pill-info">P95: {Math.round(metrics.p95ResponseMs)} ms</span>
            )}
          </div>
          <div className="kpi-label" style={{ marginBottom: 10 }}>
            Average response time ({metrics?.effectiveChecks ?? checks.length} checks)
          </div>
          <Sparkline
            id="response-bottom"
            values={responseSeries.length >= 2 ? responseSeries : [0, 0]}
            color="#6366f1"
            height={48}
          />
        </div>

        <div className="card">
          <div className="card-header">
            <div className="card-title-row">
              <span style={{ color: '#2563eb', display: 'inline-flex' }}>
                <IconZap size={18} />
              </span>
              <h3>Quick Actions</h3>
            </div>
          </div>
          <div className="quick-actions-grid">
            <button type="button" className="quick-action-btn" onClick={() => navigate('/monitors')}>
              <IconMonitors size={16} />
              <span>Create Monitor</span>
            </button>
            <button type="button" className="quick-action-btn" onClick={() => navigate('/incidents')}>
              <IconIncidents size={16} />
              <span>Report Incident</span>
            </button>
            <button type="button" className="quick-action-btn" onClick={() => navigate('/workspaces')}>
              <IconUsers size={16} />
              <span>Invite Member</span>
            </button>
            <button type="button" className="quick-action-btn" onClick={() => navigate('/reports')}>
              <IconReports size={16} />
              <span>View Reports</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
