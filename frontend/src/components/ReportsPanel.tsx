import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

interface Metrics {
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

interface ReportRun {
  report_id: string;
  format: 'csv' | 'xlsx';
  period_days: number;
  status: string;
  created_at: string;
}

interface Schedule {
  schedule_id: string;
  name: string;
  format: 'csv' | 'xlsx';
  period_days: number;
  cron_expr: string;
  timezone: string;
  enabled: boolean;
  next_run_at: string;
  consecutive_failures: number;
  last_error: string | null;
}

export function ReportsPanel({
  workspaceId,
  role,
  token,
  onColdResume,
  onError,
}: {
  workspaceId: string;
  role: 'owner' | 'admin' | 'responder' | 'viewer';
  token: string;
  onColdResume: (v: boolean) => void;
  onError: (msg: string) => void;
}) {
  const canExport = role === 'owner' || role === 'admin' || role === 'responder';
  const canSchedule = role === 'owner' || role === 'admin';

  const [periodDays, setPeriodDays] = useState(7);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [reports, setReports] = useState<ReportRun[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);

  const [exportFormat, setExportFormat] = useState<'csv' | 'xlsx'>('csv');
  const [schedName, setSchedName] = useState('');
  const [schedCron, setSchedCron] = useState('0 8 * * 1');
  const [schedTz, setSchedTz] = useState('Australia/Sydney');
  const [schedFormat, setSchedFormat] = useState<'csv' | 'xlsx'>('xlsx');

  async function loadAll() {
    const [mRes, rRes, sRes] = await Promise.all([
      apiFetch<{ metrics: Metrics }>(`/api/workspaces/${workspaceId}/reports/metrics?periodDays=${periodDays}`, { token, onColdResume }),
      apiFetch<{ reports: ReportRun[] }>(`/api/workspaces/${workspaceId}/reports`, { token, onColdResume }),
      apiFetch<{ schedules: Schedule[] }>(`/api/workspaces/${workspaceId}/report-schedules`, { token, onColdResume }),
    ]);
    setMetrics(mRes.metrics);
    setReports(rRes.reports);
    setSchedules(sRes.schedules);
  }

  useEffect(() => {
    loadAll().catch((e) => onError((e as Error).message));
  }, [workspaceId, periodDays]);

  async function handleExport(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/reports`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({ format: exportFormat, periodDays }),
      });
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleDownload(reportId: string) {
    onError('');
    try {
      const res = await apiFetch<{ downloadUrl: string }>(`/api/workspaces/${workspaceId}/reports/${reportId}/download`, {
        token,
        onColdResume,
      });
      window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleCreateSchedule(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/report-schedules`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({
          name: schedName,
          format: schedFormat,
          periodDays,
          cronExpr: schedCron,
          timezone: schedTz,
        }),
      });
      setSchedName('');
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleDeleteReport(reportId: string) {
    if (!window.confirm('Delete this report and its generated S3 file?')) return;
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/reports/${reportId}`, {
        method: 'DELETE',
        token,
        onColdResume,
      });
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleDeleteSchedule(scheduleId: string, name: string) {
    if (!window.confirm(`Delete scheduled report "${name}"?`)) return;
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/report-schedules/${scheduleId}`, {
        method: 'DELETE',
        token,
        onColdResume,
      });
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  return (
    <div className="card">
      <div className="row between" style={{ marginBottom: 12 }}>
        <h3 style={{ margin: 0 }}>Reliability Metrics &amp; Reports</h3>
        <select value={periodDays} onChange={(e) => setPeriodDays(Number(e.target.value))}>
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
        </select>
      </div>

      {metrics && (
        <div className="row" style={{ marginBottom: 14 }}>
          <span className="badge">Uptime: {metrics.uptimePct !== null ? `${metrics.uptimePct}%` : 'N/A'}</span>
          <span className="badge">Avg Latency: {metrics.avgResponseMs !== null ? `${metrics.avgResponseMs} ms` : 'N/A'}</span>
          <span className="badge">P95 Latency: {metrics.p95ResponseMs !== null ? `${metrics.p95ResponseMs} ms` : 'N/A'}</span>
          <span className="badge">Incidents: {metrics.incidentCount}</span>
          <span className="badge">Downtime: {metrics.downtimeMinutes} min</span>
          <span className="badge">MTTA: {metrics.mttaMinutes !== null ? `${metrics.mttaMinutes} min` : 'N/A'}</span>
          <span className="badge">MTTR: {metrics.mttrMinutes !== null ? `${metrics.mttrMinutes} min` : 'N/A'}</span>
        </div>
      )}

      {canExport && (
        <form onSubmit={handleExport} className="row" style={{ marginBottom: 14 }}>
          <select value={exportFormat} onChange={(e) => setExportFormat(e.target.value as 'csv' | 'xlsx')}>
            <option value="csv">CSV</option>
            <option value="xlsx">XLSX</option>
          </select>
          <button type="submit">Generate Report ({periodDays}d)</button>
        </form>
      )}

      {reports.length > 0 && (
        <table style={{ marginBottom: 16 }}>
          <thead>
            <tr>
              <th>Format</th>
              <th>Period</th>
              <th>Status</th>
              <th>Created</th>
              <th>Download</th>
            </tr>
          </thead>
          <tbody>
            {reports.map((r) => (
              <tr key={r.report_id}>
                <td>{r.format.toUpperCase()}</td>
                <td>{r.period_days}d</td>
                <td><span className="badge">{r.status}</span></td>
                <td>{new Date(r.created_at).toLocaleString()}</td>
                <td className="row">
                  {r.status === 'completed' && (
                    <button type="button" className="secondary" onClick={() => handleDownload(r.report_id)}>
                      Download
                    </button>
                  )}
                  {canSchedule && (
                    <button type="button" className="danger" onClick={() => handleDeleteReport(r.report_id)}>
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {canSchedule && (
        <>
          <h4>Scheduled Reports</h4>
          <form onSubmit={handleCreateSchedule} className="row" style={{ marginBottom: 10 }}>
            <input placeholder="Weekly SLA Report" value={schedName} onChange={(e) => setSchedName(e.target.value)} required />
            <input placeholder="Cron (e.g. 0 8 * * 1)" value={schedCron} onChange={(e) => setSchedCron(e.target.value)} required />
            <input placeholder="IANA TZ (Australia/Sydney)" value={schedTz} onChange={(e) => setSchedTz(e.target.value)} required />
            <select value={schedFormat} onChange={(e) => setSchedFormat(e.target.value as 'csv' | 'xlsx')}>
              <option value="xlsx">XLSX</option>
              <option value="csv">CSV</option>
            </select>
            <button type="submit">Create Schedule</button>
          </form>
          {schedules.map((s) => (
            <div key={s.schedule_id} className="row between" style={{ fontSize: 13, marginBottom: 6 }}>
              <span>
                <strong>{s.name}</strong> ({s.format}, <code>{s.cron_expr}</code> {s.timezone}) —{' '}
                {s.enabled ? `Next: ${new Date(s.next_run_at).toLocaleString()}` : `PAUSED (${s.last_error})`}
              </span>
              <button type="button" className="danger" onClick={() => handleDeleteSchedule(s.schedule_id, s.name)}>
                Delete
              </button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
