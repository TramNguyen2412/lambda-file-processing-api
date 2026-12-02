import React, { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import type { ReportMetricsSummary } from '../types';
import { buildCronExpression, describeSchedule, formatDateTime } from '../utils/format';
import { ConfirmModal, TableSkeleton } from './Skeleton';

interface ReportRun {
  report_id: string;
  format: 'csv' | 'xlsx';
  period_days: number;
  status: 'pending' | 'running' | 'completed' | 'failed';
  created_at: string;
  completed_at: string | null;
}

interface ReportSchedule {
  schedule_id: string;
  name: string;
  format: 'csv' | 'xlsx';
  cron_expr: string;
  timezone: string;
  enabled: boolean;
  next_run_at: string;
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
  const queryClient = useQueryClient();

  const [periodDays, setPeriodDays] = useState(7);
  const [format, setFormat] = useState<'csv' | 'xlsx'>('csv');

  const [schedName, setSchedName] = useState('');
  const [schedFreq, setSchedFreq] = useState<'daily' | 'weekly' | 'monthly'>('weekly');
  const [schedWeekday, setSchedWeekday] = useState(1);
  const [schedMonthDay, setSchedMonthDay] = useState(1);
  const [schedTime, setSchedTime] = useState('08:00');
  const [schedTz, setSchedTz] = useState('Asia/Ho_Chi_Minh');
  const [schedFormat, setSchedFormat] = useState<'csv' | 'xlsx'>('xlsx');

  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null>(null);

  const timezones = useMemo(() => {
    try {
      const intlAny = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
      if (typeof intlAny.supportedValuesOf === 'function') {
        return intlAny.supportedValuesOf('timeZone');
      }
    } catch {
      // fallback below
    }
    return ['UTC', 'Asia/Ho_Chi_Minh', 'Australia/Sydney', 'America/New_York', 'Europe/London'];
  }, []);

  const metricsQ = useQuery({
    queryKey: ['report-metrics', workspaceId, periodDays],
    queryFn: async () => {
      const res = await apiFetch<{ metrics: ReportMetricsSummary }>(
        `/api/workspaces/${workspaceId}/reports/metrics?periodDays=${periodDays}`,
        { token, onColdResume },
      );
      return res.metrics;
    },
    enabled: Boolean(workspaceId && token),
  });

  const reportsQ = useQuery({
    queryKey: ['reports', workspaceId],
    queryFn: async () => {
      const res = await apiFetch<{ reports: ReportRun[] }>(`/api/workspaces/${workspaceId}/reports`, {
        token,
        onColdResume,
      });
      return res.reports;
    },
    enabled: Boolean(workspaceId && token),
  });

  const schedulesQ = useQuery({
    queryKey: ['report-schedules', workspaceId],
    queryFn: async () => {
      const res = await apiFetch<{ schedules: ReportSchedule[] }>(`/api/workspaces/${workspaceId}/report-schedules`, {
        token,
        onColdResume,
      });
      return res.schedules;
    },
    enabled: Boolean(workspaceId && token),
  });

  const metrics = metricsQ.data || null;
  const reports = reportsQ.data || [];
  const schedules = schedulesQ.data || [];
  const generatedCron = buildCronExpression(schedFreq, schedWeekday, schedMonthDay, schedTime);
  const humanSummary = describeSchedule(schedFreq, schedWeekday, schedMonthDay, schedTime);

  async function handleGenerate(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/reports`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({ format, periodDays }),
      });
      setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ['reports', workspaceId] });
      }, 2000);
      await queryClient.invalidateQueries({ queryKey: ['reports', workspaceId] });
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleDownload(reportId: string) {
    onError('');
    try {
      const res = await apiFetch<{ downloadUrl: string }>(
        `/api/workspaces/${workspaceId}/reports/${reportId}/download`,
        { token, onColdResume },
      );
      window.open(res.downloadUrl, '_blank', 'noopener');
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
          cronExpr: generatedCron,
          timezone: schedTz,
        }),
      });
      setSchedName('');
      await queryClient.invalidateQueries({ queryKey: ['report-schedules', workspaceId] });
    } catch (err) {
      onError((err as Error).message);
    }
  }

  return (
    <div className="card">
      <div className="row between" style={{ marginBottom: 12 }}>
        <h3 style={{ margin: 0 }}>Service Reliability Metrics &amp; Reports</h3>
        <div className="row">
          <select value={periodDays} onChange={(e) => setPeriodDays(Number(e.target.value))}>
            <option value={1}>Last 24 hours</option>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
          </select>
        </div>
      </div>

      {metricsQ.isLoading ? (
        <TableSkeleton rows={2} />
      ) : (
        metrics && (
          <div className="row" style={{ marginBottom: 16 }}>
            <div className="badge">Uptime: {metrics.uptimePct === null ? 'N/A' : `${metrics.uptimePct}%`}</div>
            <div className="badge">Avg Latency: {metrics.avgResponseMs === null ? 'N/A' : `${metrics.avgResponseMs} ms`}</div>
            <div className="badge">P95 Latency: {metrics.p95ResponseMs === null ? 'N/A' : `${metrics.p95ResponseMs} ms`}</div>
            <div className="badge">Downtime: {metrics.downtimeMinutes} min</div>
            <div className="badge">MTTA: {metrics.mttaMinutes === null ? 'N/A' : `${metrics.mttaMinutes} min`}</div>
            <div className="badge">MTTR: {metrics.mttrMinutes === null ? 'N/A' : `${metrics.mttrMinutes} min`}</div>
          </div>
        )
      )}

      {canExport && (
        <form onSubmit={handleGenerate} className="row" style={{ marginBottom: 16 }}>
          <select value={format} onChange={(e) => setFormat(e.target.value as 'csv' | 'xlsx')}>
            <option value="csv">CSV</option>
            <option value="xlsx">Excel (XLSX)</option>
          </select>
          <button type="submit">Generate Report ({periodDays === 1 ? '24h' : `${periodDays}d`})</button>
        </form>
      )}

      {reportsQ.isLoading ? (
        <TableSkeleton rows={3} />
      ) : (
        reports.length > 0 && (
          <table style={{ marginBottom: 16 }}>
            <thead>
              <tr>
                <th>Format</th>
                <th>Period</th>
                <th>Status</th>
                <th>Created</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {reports.map((r) => (
                <tr key={r.report_id}>
                  <td>{r.format.toUpperCase()}</td>
                  <td>{r.period_days}d</td>
                  <td><span className="badge">{r.status}</span></td>
                  <td>{formatDateTime(r.created_at)}</td>
                  <td>
                    <div className="row">
                      {r.status === 'completed' && (
                        <button type="button" className="secondary" onClick={() => handleDownload(r.report_id)}>
                          Download
                        </button>
                      )}
                      {canSchedule && (
                        <button
                          type="button"
                          className="danger"
                          onClick={() =>
                            setConfirmState({
                              title: 'Delete Report',
                              message: 'Delete this report record and its generated file from S3?',
                              confirmLabel: 'Delete Report',
                              onConfirm: async () => {
                                setConfirmState(null);
                                await apiFetch(`/api/workspaces/${workspaceId}/reports/${r.report_id}`, {
                                  method: 'DELETE',
                                  token,
                                  onColdResume,
                                });
                                queryClient.invalidateQueries({ queryKey: ['reports', workspaceId] });
                              },
                            })
                          }
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      )}

      {canSchedule && (
        <>
          <h4>Scheduled Reports</h4>
          <form onSubmit={handleCreateSchedule} className="row" style={{ marginBottom: 8, alignItems: 'flex-end' }}>
            <div className="form-field">
              <label>Schedule Name</label>
              <input placeholder="Weekly Reliability Report" value={schedName} onChange={(e) => setSchedName(e.target.value)} required />
            </div>
            <div className="form-field">
              <label>Frequency</label>
              <select value={schedFreq} onChange={(e) => setSchedFreq(e.target.value as 'daily' | 'weekly' | 'monthly')}>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </select>
            </div>
            {schedFreq === 'weekly' && (
              <div className="form-field">
                <label>Day of Week</label>
                <select value={schedWeekday} onChange={(e) => setSchedWeekday(Number(e.target.value))}>
                  <option value={1}>Monday</option>
                  <option value={2}>Tuesday</option>
                  <option value={3}>Wednesday</option>
                  <option value={4}>Thursday</option>
                  <option value={5}>Friday</option>
                  <option value={6}>Saturday</option>
                  <option value={0}>Sunday</option>
                </select>
              </div>
            )}
            {schedFreq === 'monthly' && (
              <div className="form-field">
                <label>Day of Month</label>
                <input type="number" min={1} max={28} value={schedMonthDay} onChange={(e) => setSchedMonthDay(Number(e.target.value))} style={{ width: 80 }} />
              </div>
            )}
            <div className="form-field">
              <label>Time</label>
              <input type="time" value={schedTime} onChange={(e) => setSchedTime(e.target.value)} required />
            </div>
            <div className="form-field">
              <label>Timezone</label>
              <select value={schedTz} onChange={(e) => setSchedTz(e.target.value)} style={{ maxWidth: 200 }}>
                {timezones.map((tz) => (
                  <option key={tz} value={tz}>{tz}</option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label>Format</label>
              <select value={schedFormat} onChange={(e) => setSchedFormat(e.target.value as 'csv' | 'xlsx')}>
                <option value="xlsx">XLSX</option>
                <option value="csv">CSV</option>
              </select>
            </div>
            <button type="submit">Create Schedule</button>
          </form>
          <div className="helper-text" style={{ marginBottom: 12 }}>
            Schedule preview: <strong>{humanSummary}</strong> ({schedTz}) &bull; cron: <code>{generatedCron}</code>
          </div>
          {schedules.map((s) => (
            <div key={s.schedule_id} className="row between" style={{ fontSize: 13, marginBottom: 6 }}>
              <span>
                <strong>{s.name}</strong> ({s.format.toUpperCase()}, <code>{s.cron_expr}</code> {s.timezone}) —{' '}
                {s.enabled ? `Next: ${formatDateTime(s.next_run_at)}` : `PAUSED (${s.last_error})`}
              </span>
              <button
                type="button"
                className="danger"
                onClick={() =>
                  setConfirmState({
                    title: 'Delete Scheduled Report',
                    message: `Delete scheduled report "${s.name}"?`,
                    confirmLabel: 'Delete',
                    onConfirm: async () => {
                      setConfirmState(null);
                      await apiFetch(`/api/workspaces/${workspaceId}/report-schedules/${s.schedule_id}`, {
                        method: 'DELETE',
                        token,
                        onColdResume,
                      });
                      queryClient.invalidateQueries({ queryKey: ['report-schedules', workspaceId] });
                    },
                  })
                }
              >
                Delete
              </button>
            </div>
          ))}
        </>
      )}

      <ConfirmModal
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        message={confirmState?.message || ''}
        confirmLabel={confirmState?.confirmLabel || 'Delete'}
        onConfirm={() => confirmState?.onConfirm()}
        onCancel={() => setConfirmState(null)}
      />
    </div>
  );
}
