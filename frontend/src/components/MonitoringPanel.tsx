import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { apiFetch } from '../api/client';
import type { CheckResultSummary, IncidentSummary, MonitorSummary } from '../types';
import { formatDateTime, isValidHttpUrl, suggestMonitorName } from '../utils/format';
import { ConfirmModal, TableSkeleton } from './Skeleton';

interface ServiceItem {
  service_id: string;
  name: string;
  is_public: boolean;
}

interface MaintenanceWindowItem {
  window_id: string;
  title: string;
  starts_at: string;
  ends_at: string;
  suppress_alerts: boolean;
}

export function MonitoringPanel({
  workspaceId,
  role,
  token,
  onColdResume,
  onError,
  onNotFound,
}: {
  workspaceId: string;
  role: 'owner' | 'admin' | 'responder' | 'viewer';
  token: string;
  onColdResume: (v: boolean) => void;
  onError: (msg: string) => void;
  onNotFound?: (msg: string) => void;
}) {
  const canManage = role === 'owner' || role === 'admin';
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const [svcName, setSvcName] = useState('');
  const [svcPublic, setSvcPublic] = useState(false);

  const [monServiceId, setMonServiceId] = useState('');
  const [monName, setMonName] = useState('');
  const [monNameTouched, setMonNameTouched] = useState(false);
  const [monUrl, setMonUrl] = useState('https://');
  const [monInterval, setMonInterval] = useState(60);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [monMethod, setMonMethod] = useState<'GET' | 'HEAD' | 'POST'>('GET');
  const [monExpectedCodes, setMonExpectedCodes] = useState('200');
  const [monTimeoutMs, setMonTimeoutMs] = useState(5000);
  const [monFailThresh, setMonFailThresh] = useState(3);
  const [monRecThresh, setMonRecThresh] = useState(2);

  const [detailMonitor, setDetailMonitor] = useState<MonitorSummary | null>(null);
  const [historyMonitor, setHistoryMonitor] = useState<MonitorSummary | null>(null);
  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null>(null);

  const [mwTitle, setMwTitle] = useState('');
  const [mwServiceId, setMwServiceId] = useState('');
  const [mwStart, setMwStart] = useState('');
  const [mwEnd, setMwEnd] = useState('');

  const servicesQ = useQuery({
    queryKey: ['services', workspaceId],
    queryFn: async () => {
      const res = await apiFetch<{ services: ServiceItem[] }>(`/api/workspaces/${workspaceId}/services`, {
        token,
        onColdResume,
      });
      if (!monServiceId && res.services[0]) setMonServiceId(res.services[0].service_id);
      return res.services;
    },
    enabled: Boolean(workspaceId && token),
  });

  const monitorsQ = useQuery({
    queryKey: ['monitors', workspaceId],
    queryFn: async () => {
      const res = await apiFetch<{ monitors: MonitorSummary[] }>(`/api/workspaces/${workspaceId}/monitors`, {
        token,
        onColdResume,
      });
      return res.monitors;
    },
    enabled: Boolean(workspaceId && token),
  });

  const windowsQ = useQuery({
    queryKey: ['maintenance-windows', workspaceId],
    queryFn: async () => {
      const res = await apiFetch<{ maintenanceWindows: MaintenanceWindowItem[] }>(
        `/api/workspaces/${workspaceId}/maintenance-windows`,
        { token, onColdResume },
      );
      return res.maintenanceWindows;
    },
    enabled: Boolean(workspaceId && token),
  });

  const incidentsQ = useQuery({
    queryKey: ['incidents', workspaceId],
    queryFn: async () => {
      const res = await apiFetch<{ incidents: IncidentSummary[] }>(`/api/workspaces/${workspaceId}/incidents`, {
        token,
        onColdResume,
      });
      return res.incidents;
    },
    enabled: Boolean(workspaceId && token),
  });

  useEffect(() => {
    const targetId = searchParams.get('monitorId');
    if (!targetId || monitorsQ.isLoading || !monitorsQ.data) return;
    const found = monitorsQ.data.find((m) => m.monitor_id === targetId);
    if (found) {
      setDetailMonitor(found);
    } else {
      onNotFound?.('Không còn tồn tại');
    }
    const next = new URLSearchParams(searchParams);
    next.delete('monitorId');
    setSearchParams(next, { replace: true });
  }, [searchParams, monitorsQ.isLoading, monitorsQ.data]);

  const activeCheckTarget = detailMonitor || historyMonitor;
  const checksQ = useQuery({
    queryKey: ['monitor-checks', workspaceId, activeCheckTarget?.monitor_id],
    queryFn: async () => {
      const res = await apiFetch<{ checks: CheckResultSummary[] }>(
        `/api/workspaces/${workspaceId}/monitors/${activeCheckTarget!.monitor_id}/checks`,
        { token, onColdResume },
      );
      return res.checks;
    },
    enabled: Boolean(workspaceId && token && activeCheckTarget),
  });

  const toggleMonitorMut = useMutation({
    mutationFn: async (m: MonitorSummary) => {
      const nextStatus = m.monitor_status === 'active' ? 'paused' : 'active';
      await apiFetch(`/api/workspaces/${workspaceId}/monitors/${m.monitor_id}`, {
        method: 'PATCH',
        token,
        onColdResume,
        body: JSON.stringify({ monitorStatus: nextStatus }),
      });
      return { monitorId: m.monitor_id, nextStatus };
    },
    onMutate: async (m) => {
      const nextStatus: 'active' | 'paused' = m.monitor_status === 'active' ? 'paused' : 'active';
      await queryClient.cancelQueries({ queryKey: ['monitors', workspaceId] });
      const prev = queryClient.getQueryData<MonitorSummary[]>(['monitors', workspaceId]);
      queryClient.setQueryData<MonitorSummary[]>(['monitors', workspaceId], (old) =>
        (old || []).map((x) => (x.monitor_id === m.monitor_id ? { ...x, monitor_status: nextStatus } : x)),
      );
      if (detailMonitor?.monitor_id === m.monitor_id) {
        setDetailMonitor({ ...detailMonitor, monitor_status: nextStatus });
      }
      return { prev };
    },
    onError: (err, _m, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['monitors', workspaceId], ctx.prev);
      onError((err as Error).message);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['monitors', workspaceId] });
    },
  });

  const services = servicesQ.data || [];
  const monitors = monitorsQ.data || [];
  const windows = windowsQ.data || [];
  const checks = checksQ.data || [];
  const urlValid = monUrl === 'https://' || isValidHttpUrl(monUrl);

  async function handleCreateService(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/services`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({ name: svcName, isPublic: svcPublic }),
      });
      setSvcName('');
      await queryClient.invalidateQueries({ queryKey: ['services', workspaceId] });
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleToggleServicePublic(s: ServiceItem) {
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/services/${s.service_id}`, {
        method: 'PATCH',
        token,
        onColdResume,
        body: JSON.stringify({ isPublic: !s.is_public }),
      });
      await queryClient.invalidateQueries({ queryKey: ['services', workspaceId] });
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleCreateMonitor(e: React.FormEvent) {
    e.preventDefault();
    if (!isValidHttpUrl(monUrl)) {
      onError('Please enter a valid http:// or https:// URL.');
      return;
    }
    onError('');
    const codes = monExpectedCodes
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n >= 100 && n <= 599);
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/monitors`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({
          serviceId: monServiceId || services[0]?.service_id,
          name: monName,
          url: monUrl,
          intervalSeconds: monInterval,
          httpMethod: monMethod,
          expectedStatusCodes: codes.length > 0 ? codes : [200],
          timeoutMs: monTimeoutMs,
          failureThreshold: monFailThresh,
          recoveryThreshold: monRecThresh,
        }),
      });
      setMonName('');
      setMonNameTouched(false);
      setMonUrl('https://');
      await queryClient.invalidateQueries({ queryKey: ['monitors', workspaceId] });
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleCreateWindow(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/maintenance-windows`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({
          title: mwTitle,
          serviceId: mwServiceId || null,
          startsAt: new Date(mwStart).toISOString(),
          endsAt: new Date(mwEnd).toISOString(),
          suppressAlerts: true,
          isPublic: true,
        }),
      });
      setMwTitle('');
      await queryClient.invalidateQueries({ queryKey: ['maintenance-windows', workspaceId] });
    } catch (err) {
      onError((err as Error).message);
    }
  }

  function renderChecksChart() {
    const maxLatency = Math.max(100, ...checks.map((c) => c.response_ms || 0));
    return (
      <>
        {checksQ.isLoading ? (
          <TableSkeleton rows={4} />
        ) : checks.length === 0 ? (
          <span style={{ color: 'var(--muted)', fontSize: 13 }}>No check results recorded yet.</span>
        ) : (
          <>
            <svg width="100%" height="90" viewBox="0 0 600 90" style={{ background: '#0f172a', borderRadius: 8, marginBottom: 12 }}>
              {[...checks].reverse().slice(-30).map((c, idx, arr) => {
                const barW = Math.max(8, Math.floor(580 / Math.max(arr.length, 1)) - 2);
                const x = 10 + idx * (barW + 2);
                const h = Math.max(8, Math.round(((c.response_ms || 40) / maxLatency) * 70));
                const color = c.status === 'success' ? '#22c55e' : c.status === 'in_maintenance' ? '#94a3b8' : '#ef4444';
                return <rect key={c.check_id} x={x} y={82 - h} width={barW} height={h} fill={color} rx={2} />;
              })}
            </svg>
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Status</th>
                  <th>HTTP</th>
                  <th>Latency</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {checks.slice(0, 15).map((c) => (
                  <tr key={c.check_id}>
                    <td>{formatDateTime(c.checked_at)}</td>
                    <td><span className="badge">{c.status}</span></td>
                    <td>{c.http_status ?? '—'}</td>
                    <td>{c.response_ms != null ? `${c.response_ms} ms` : '—'}</td>
                    <td style={{ color: 'var(--muted)', fontSize: 12 }}>{c.failure_reason || 'OK'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </>
    );
  }

  if (detailMonitor) {
    const relatedIncidents = (incidentsQ.data || []).filter(
      (inc) => inc.service_name === detailMonitor.service_name || inc.title.includes(detailMonitor.name),
    );
    const msList = checks.map((c) => c.response_ms).filter((v): v is number => v != null).sort((a, b) => a - b);
    const avgMs = msList.length ? Math.round(msList.reduce((a, b) => a + b, 0) / msList.length) : null;
    const p95Ms = msList.length ? msList[Math.min(msList.length - 1, Math.floor(msList.length * 0.95))] : null;
    const ok24h = checks.filter((c) => c.status === 'success').length;
    const eff24h = checks.filter((c) => c.status !== 'in_maintenance').length;
    const uptimeCalc = detailMonitor.uptime_24h ?? (eff24h > 0 ? Math.round((ok24h / eff24h) * 1000) / 10 : null);

    return (
      <div className="page-stack">
        <div className="card">
          <div className="row between">
            <div>
              <button type="button" className="secondary" onClick={() => setDetailMonitor(null)} style={{ marginBottom: 8 }}>
                ← Back to Monitors
              </button>
              <h3 style={{ margin: 0 }}>{detailMonitor.name}</h3>
              <div className="helper-text" style={{ marginTop: 4 }}>{detailMonitor.url}</div>
              <div className="row" style={{ marginTop: 8 }}>
                <span className="badge">{detailMonitor.health_state}</span>
                <span className="badge">{detailMonitor.monitor_status}</span>
                <span className="badge">Service: {detailMonitor.service_name}</span>
              </div>
            </div>
            {canManage && (
              <button type="button" className="secondary" onClick={() => toggleMonitorMut.mutate(detailMonitor)}>
                {detailMonitor.monitor_status === 'active' ? 'Pause Monitor' : 'Resume Monitor'}
              </button>
            )}
          </div>
        </div>

        <div className="two-col-grid">
          <div className="card">
            <h4 style={{ marginTop: 0 }}>Configuration</h4>
            <div className="stack-form" style={{ fontSize: 13.5 }}>
              <div><strong>Method:</strong> {detailMonitor.http_method}</div>
              <div><strong>Expected HTTP:</strong> {(detailMonitor.expected_status_codes || [200]).join(', ')}</div>
              <div><strong>Interval:</strong> {detailMonitor.interval_seconds}s</div>
              <div><strong>Timeout:</strong> {detailMonitor.timeout_ms} ms</div>
              <div><strong>Thresholds:</strong> Fail {detailMonitor.failure_threshold ?? 3} / Recover {detailMonitor.recovery_threshold ?? 2}</div>
            </div>
          </div>

          <div className="card">
            <h4 style={{ marginTop: 0 }}>Reliability &amp; Latency</h4>
            <div className="stack-form" style={{ fontSize: 13.5 }}>
              <div><strong>Uptime (24h):</strong> {uptimeCalc != null ? `${uptimeCalc}%` : '—'}</div>
              <div><strong>Avg Latency:</strong> {avgMs != null ? `${avgMs} ms` : '—'}</div>
              <div><strong>P95 Latency:</strong> {p95Ms != null ? `${p95Ms} ms` : '—'}</div>
              <div><strong>Last Checked:</strong> {formatDateTime(detailMonitor.last_checked_at)}</div>
            </div>
          </div>
        </div>

        <div className="card">
          <h4 style={{ marginTop: 0 }}>Check History &amp; Latency</h4>
          {renderChecksChart()}
        </div>

        <div className="card">
          <h4 style={{ marginTop: 0 }}>Related Incidents ({relatedIncidents.length})</h4>
          {relatedIncidents.length === 0 ? (
            <span style={{ color: 'var(--muted)', fontSize: 13 }}>No related incidents for this monitor/service.</span>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Severity</th>
                  <th>Status</th>
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {relatedIncidents.map((inc) => (
                  <tr key={inc.incident_id}>
                    <td>{inc.title}</td>
                    <td><span className="badge">{inc.severity}</span></td>
                    <td><span className="badge">{inc.status}</span></td>
                    <td>{formatDateTime(inc.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="card">
        <h3>Services</h3>
        {canManage && (
          <form onSubmit={handleCreateService} className="row" style={{ marginBottom: 14 }}>
            <input placeholder="Service name (e.g. Payments API)" value={svcName} onChange={(e) => setSvcName(e.target.value)} required />
            <label className="row" style={{ gap: 6, fontSize: 13 }}>
              <input type="checkbox" checked={svcPublic} onChange={(e) => setSvcPublic(e.target.checked)} />
              Public on Status Page
            </label>
            <button type="submit">Add Service</button>
          </form>
        )}
        {servicesQ.isLoading ? (
          <TableSkeleton rows={2} />
        ) : services.length === 0 ? (
          <span style={{ color: 'var(--muted)', fontSize: 14 }}>No services yet.</span>
        ) : (
          <div className="service-cards-grid">
            {services.map((s) => (
              <div key={s.service_id} className="service-card">
                <div className="row between">
                  <strong>{s.name}</strong>
                  <span className="badge">{s.is_public ? 'Public' : 'Private'}</span>
                </div>
                {canManage && (
                  <div className="row between" style={{ marginTop: 4 }}>
                    <label className="row" style={{ gap: 6, fontSize: 12.5 }}>
                      <input type="checkbox" checked={s.is_public} onChange={() => handleToggleServicePublic(s)} />
                      Public status
                    </label>
                    <button
                      type="button"
                      className="link-btn"
                      style={{ color: '#dc2626', padding: 0, fontSize: 12 }}
                      onClick={() =>
                        setConfirmState({
                          title: 'Delete Service',
                          message: `Delete service "${s.name}"? This also removes its monitors and check history (existing incidents remain).`,
                          confirmLabel: 'Delete Service',
                          onConfirm: async () => {
                            setConfirmState(null);
                            await apiFetch(`/api/workspaces/${workspaceId}/services/${s.service_id}`, {
                              method: 'DELETE',
                              token,
                              onColdResume,
                            });
                            queryClient.invalidateQueries({ queryKey: ['services', workspaceId] });
                            queryClient.invalidateQueries({ queryKey: ['monitors', workspaceId] });
                          },
                        })
                      }
                    >
                      Delete
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <h3>HTTP/HTTPS Monitors</h3>
        {canManage && (
          <form onSubmit={handleCreateMonitor} style={{ marginBottom: 14 }}>
            <div className="row" style={{ marginBottom: 8 }}>
              <select value={monServiceId || services[0]?.service_id || ''} onChange={(e) => setMonServiceId(e.target.value)} required>
                <option value="">Select service...</option>
                {services.map((s) => (
                  <option key={s.service_id} value={s.service_id}>{s.name}</option>
                ))}
              </select>
              <input
                placeholder="https://api.example.com/health"
                value={monUrl}
                onChange={(e) => {
                  const val = e.target.value;
                  setMonUrl(val);
                  if (!monNameTouched) {
                    const suggested = suggestMonitorName(val);
                    if (suggested) setMonName(suggested);
                  }
                }}
                style={{ minWidth: 240, flex: 1 }}
                required
              />
              <input
                placeholder="Monitor name"
                value={monName}
                onChange={(e) => {
                  setMonNameTouched(true);
                  setMonName(e.target.value);
                }}
                required
              />
              <select value={monInterval} onChange={(e) => setMonInterval(Number(e.target.value))}>
                <option value={60}>60s (1 min)</option>
                <option value={180}>180s (3 min)</option>
                <option value={300}>300s (5 min)</option>
                <option value={600}>600s (10 min)</option>
                <option value={900}>900s (15 min)</option>
              </select>
              <button type="submit" disabled={!urlValid}>Add Monitor</button>
              <button type="button" className="secondary" onClick={() => setShowAdvanced((v) => !v)}>
                {showAdvanced ? 'Hide Advanced' : 'Advanced settings'}
              </button>
            </div>
            {!urlValid && (
              <div className="helper-text" style={{ color: '#dc2626', marginBottom: 8 }}>
                Enter a valid http:// or https:// URL (SSRF-protected).
              </div>
            )}
            {showAdvanced && (
              <div className="row" style={{ padding: 12, background: '#f8fafc', borderRadius: 10, border: '1px solid var(--border)', gap: 12 }}>
                <div className="form-field">
                  <label>Method</label>
                  <select value={monMethod} onChange={(e) => setMonMethod(e.target.value as 'GET' | 'HEAD' | 'POST')}>
                    <option value="GET">GET</option>
                    <option value="HEAD">HEAD</option>
                    <option value="POST">POST</option>
                  </select>
                </div>
                <div className="form-field">
                  <label>Expected Status Codes</label>
                  <input value={monExpectedCodes} onChange={(e) => setMonExpectedCodes(e.target.value)} placeholder="200,204" style={{ width: 110 }} />
                </div>
                <div className="form-field">
                  <label>Timeout (ms)</label>
                  <input type="number" min={1000} max={15000} value={monTimeoutMs} onChange={(e) => setMonTimeoutMs(Number(e.target.value))} style={{ width: 100 }} />
                </div>
                <div className="form-field">
                  <label>Failure Threshold</label>
                  <input type="number" min={1} max={10} value={monFailThresh} onChange={(e) => setMonFailThresh(Number(e.target.value))} style={{ width: 90 }} />
                </div>
                <div className="form-field">
                  <label>Recovery Threshold</label>
                  <input type="number" min={1} max={10} value={monRecThresh} onChange={(e) => setMonRecThresh(Number(e.target.value))} style={{ width: 90 }} />
                </div>
              </div>
            )}
          </form>
        )}

        {monitorsQ.isLoading ? (
          <TableSkeleton rows={4} />
        ) : monitors.length === 0 ? (
          <span style={{ color: 'var(--muted)', fontSize: 14 }}>No monitors configured yet.</span>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Monitor</th>
                  <th>Service</th>
                  <th>Health</th>
                  <th>Status</th>
                  <th>Last Checked</th>
                  <th>Latency</th>
                  <th>Uptime 24h</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {monitors.map((m) => (
                  <tr key={m.monitor_id}>
                    <td>
                      <button type="button" className="link-btn" style={{ padding: 0 }} onClick={() => setDetailMonitor(m)}>
                        {m.name}
                      </button>
                      <div className="helper-text">{m.url}</div>
                    </td>
                    <td>{m.service_name}</td>
                    <td><span className="badge">{m.health_state}</span></td>
                    <td>{m.monitor_status}</td>
                    <td>{formatDateTime(m.last_checked_at)}</td>
                    <td>{m.last_response_ms != null ? `${m.last_response_ms} ms` : '—'}</td>
                    <td>{m.uptime_24h != null ? `${m.uptime_24h}%` : '—'}</td>
                    <td>
                      <div className="table-actions">
                        <button type="button" className="secondary btn-xs" onClick={() => setHistoryMonitor(m)}>
                          History
                        </button>
                        {canManage && (
                          <>
                            <button type="button" className="secondary btn-xs" onClick={() => toggleMonitorMut.mutate(m)}>
                              {m.monitor_status === 'active' ? 'Pause' : 'Resume'}
                            </button>
                            <button
                              type="button"
                              className="danger btn-xs"
                              onClick={() =>
                                setConfirmState({
                                  title: 'Delete Monitor',
                                  message: `Delete monitor "${m.name}"? Use Pause to stop checks while keeping history; Delete removes its check history permanently.`,
                                  confirmLabel: 'Delete Monitor',
                                  onConfirm: async () => {
                                    setConfirmState(null);
                                    await apiFetch(`/api/workspaces/${workspaceId}/monitors/${m.monitor_id}`, {
                                      method: 'DELETE',
                                      token,
                                      onColdResume,
                                    });
                                    if (historyMonitor?.monitor_id === m.monitor_id) setHistoryMonitor(null);
                                    queryClient.invalidateQueries({ queryKey: ['monitors', workspaceId] });
                                  },
                                })
                              }
                            >
                              Delete
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {historyMonitor && (
        <div className="card">
          <div className="row between" style={{ marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>Check History &amp; Latency: {historyMonitor.name}</h3>
            <button type="button" className="secondary" onClick={() => setHistoryMonitor(null)}>Close</button>
          </div>
          {renderChecksChart()}
        </div>
      )}

      <div className="card">
        <h3>Maintenance Windows</h3>
        {canManage && (
          <form onSubmit={handleCreateWindow} className="row" style={{ marginBottom: 12 }}>
            <input placeholder="Maintenance title" value={mwTitle} onChange={(e) => setMwTitle(e.target.value)} required />
            <select value={mwServiceId} onChange={(e) => setMwServiceId(e.target.value)}>
              <option value="">All Workspace Services</option>
              {services.map((s) => (
                <option key={s.service_id} value={s.service_id}>{s.name}</option>
              ))}
            </select>
            <input type="datetime-local" value={mwStart} onChange={(e) => setMwStart(e.target.value)} required />
            <input type="datetime-local" value={mwEnd} onChange={(e) => setMwEnd(e.target.value)} required />
            <button type="submit">Schedule Maintenance</button>
          </form>
        )}
        <table>
          <thead>
            <tr>
              <th>Title</th>
              <th>Window</th>
              <th>Suppress Alerts</th>
              {canManage && <th>Action</th>}
            </tr>
          </thead>
          <tbody>
            {windows.map((w) => (
              <tr key={w.window_id}>
                <td>{w.title}</td>
                <td>{formatDateTime(w.starts_at)} → {formatDateTime(w.ends_at)}</td>
                <td>{w.suppress_alerts ? 'Yes' : 'No'}</td>
                {canManage && (
                  <td>
                    <button
                      type="button"
                      className="danger"
                      onClick={() =>
                        setConfirmState({
                          title: 'Delete Maintenance Window',
                          message: `Delete maintenance window "${w.title}"?`,
                          confirmLabel: 'Delete',
                          onConfirm: async () => {
                            setConfirmState(null);
                            await apiFetch(`/api/workspaces/${workspaceId}/maintenance-windows/${w.window_id}`, {
                              method: 'DELETE',
                              token,
                              onColdResume,
                            });
                            queryClient.invalidateQueries({ queryKey: ['maintenance-windows', workspaceId] });
                          },
                        })
                      }
                    >
                      Delete
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ConfirmModal
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        message={confirmState?.message || ''}
        confirmLabel={confirmState?.confirmLabel || 'Delete'}
        onConfirm={() => confirmState?.onConfirm()}
        onCancel={() => setConfirmState(null)}
      />
    </>
  );
}
