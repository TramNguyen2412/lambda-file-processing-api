import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

interface ServiceItem {
  service_id: string;
  name: string;
  description: string | null;
  is_public: boolean;
}

interface MonitorItem {
  monitor_id: string;
  service_id: string;
  service_name: string;
  name: string;
  url: string;
  http_method: string;
  interval_seconds: number;
  timeout_ms: number;
  monitor_status: 'active' | 'paused';
  health_state: 'unknown' | 'up' | 'degraded' | 'down' | 'maintenance';
  last_checked_at: string | null;
}

interface CheckResultItem {
  check_id: number;
  status: string;
  http_status: number | null;
  response_ms: number | null;
  failure_reason: string | null;
  checked_at: string;
}

interface MaintenanceWindowItem {
  window_id: string;
  service_id: string | null;
  title: string;
  starts_at: string;
  ends_at: string;
  suppress_alerts: boolean;
  is_public: boolean;
}

export function MonitoringPanel({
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
  const canManage = role === 'owner' || role === 'admin';
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [monitors, setMonitors] = useState<MonitorItem[]>([]);
  const [windows, setWindows] = useState<MaintenanceWindowItem[]>([]);
  const [selectedMonitor, setSelectedMonitor] = useState<MonitorItem | null>(null);
  const [checks, setChecks] = useState<CheckResultItem[]>([]);

  // Forms
  const [svcName, setSvcName] = useState('');
  const [svcPublic, setSvcPublic] = useState(false);

  const [monServiceId, setMonServiceId] = useState('');
  const [monName, setMonName] = useState('');
  const [monUrl, setMonUrl] = useState('https://');
  const [monInterval, setMonInterval] = useState(60);

  const [mwTitle, setMwTitle] = useState('');
  const [mwServiceId, setMwServiceId] = useState('');
  const [mwStart, setMwStart] = useState('');
  const [mwEnd, setMwEnd] = useState('');

  async function loadAll() {
    const [sRes, mRes, wRes] = await Promise.all([
      apiFetch<{ services: ServiceItem[] }>(`/api/workspaces/${workspaceId}/services`, { token, onColdResume }),
      apiFetch<{ monitors: MonitorItem[] }>(`/api/workspaces/${workspaceId}/monitors`, { token, onColdResume }),
      apiFetch<{ maintenanceWindows: MaintenanceWindowItem[] }>(`/api/workspaces/${workspaceId}/maintenance-windows`, { token, onColdResume }),
    ]);
    setServices(sRes.services);
    setMonitors(mRes.monitors);
    setWindows(wRes.maintenanceWindows);
    if (sRes.services.length > 0 && !monServiceId) {
      setMonServiceId(sRes.services[0].service_id);
    }
  }

  useEffect(() => {
    setSelectedMonitor(null);
    setChecks([]);
    loadAll().catch((e) => onError((e as Error).message));
  }, [workspaceId]);

  async function loadChecks(monitor: MonitorItem) {
    setSelectedMonitor(monitor);
    const res = await apiFetch<{ checks: CheckResultItem[] }>(
      `/api/workspaces/${workspaceId}/monitors/${monitor.monitor_id}/checks`,
      { token, onColdResume },
    );
    setChecks(res.checks);
  }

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
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }


  async function handleCreateMonitor(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/monitors`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({
          serviceId: monServiceId,
          name: monName,
          url: monUrl,
          intervalSeconds: monInterval,
        }),
      });
      setMonName('');
      setMonUrl('https://');
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }


  async function handleToggleMonitor(m: MonitorItem) {
    onError('');
    const action = m.monitor_status === 'active' ? 'pause' : 'resume';
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/monitors/${m.monitor_id}/${action}`, {
        method: 'POST',
        token,
        onColdResume,
      });
      await loadAll();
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
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }


  async function handleDeleteService(s: ServiceItem) {
    if (!window.confirm(`Delete service "${s.name}"? This also removes its monitors and check history (existing incidents are preserved).`)) {
      return;
    }
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/services/${s.service_id}`, {
        method: 'DELETE',
        token,
        onColdResume,
      });
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleDeleteMonitor(m: MonitorItem) {
    if (!window.confirm(`Delete monitor "${m.name}"? Use Pause to temporarily stop checks and keep history; Delete permanently removes its check history.`)) {
      return;
    }
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/monitors/${m.monitor_id}`, {
        method: 'DELETE',
        token,
        onColdResume,
      });
      if (selectedMonitor?.monitor_id === m.monitor_id) setSelectedMonitor(null);
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleDeleteWindow(w: MaintenanceWindowItem) {
    if (!window.confirm(`Delete maintenance window "${w.title}"?`)) return;
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/maintenance-windows/${w.window_id}`, {
        method: 'DELETE',
        token,
        onColdResume,
      });
      await loadAll();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  const maxLatency = Math.max(100, ...checks.map((c) => c.response_ms || 0));

  return (
    <>
      <div className="card">
        <h3>Services</h3>
        {canManage && (
          <form onSubmit={handleCreateService} className="row" style={{ marginBottom: 12 }}>
            <input placeholder="Service name (e.g. Payments API)" value={svcName} onChange={(e) => setSvcName(e.target.value)} required />
            <label className="row" style={{ gap: 6, fontSize: 13 }}>
              <input type="checkbox" checked={svcPublic} onChange={(e) => setSvcPublic(e.target.checked)} />
              Public on Status Page
            </label>
            <button type="submit">Add Service</button>
          </form>
        )}
        <div className="row">
          {services.length === 0 ? (
            <span style={{ color: 'var(--muted)', fontSize: 14 }}>No services yet.</span>
          ) : (
            services.map((s) => (
              <span key={s.service_id} className="badge" style={{ gap: 8 }}>
                <span>{s.name} {s.is_public ? '(public)' : '(private)'}</span>
                {canManage && (
                  <button
                    type="button"
                    className="link-btn"
                    style={{ color: '#dc2626', padding: 0, fontSize: 12 }}
                    onClick={() => handleDeleteService(s)}
                  >
                    Delete
                  </button>
                )}
              </span>
            ))
          )}
        </div>
      </div>

      <div className="card">
        <h3>HTTP/HTTPS Monitors</h3>
        {canManage && services.length > 0 && (
          <form onSubmit={handleCreateMonitor} className="row" style={{ marginBottom: 12 }}>
            <select value={monServiceId} onChange={(e) => setMonServiceId(e.target.value)} required>
              {services.map((s) => (
                <option key={s.service_id} value={s.service_id}>{s.name}</option>
              ))}
            </select>
            <input placeholder="Monitor name" value={monName} onChange={(e) => setMonName(e.target.value)} required />
            <input placeholder="https://api.example.com/health" value={monUrl} onChange={(e) => setMonUrl(e.target.value)} style={{ minWidth: 240 }} required />
            <select value={monInterval} onChange={(e) => setMonInterval(Number(e.target.value))}>
              <option value={60}>1 min</option>
              <option value={180}>3 min</option>
              <option value={300}>5 min</option>
              <option value={600}>10 min</option>
              <option value={900}>15 min</option>
            </select>
            <button type="submit">Add Monitor</button>
          </form>
        )}
        <table>
          <thead>
            <tr>
              <th>Monitor</th>
              <th>Service</th>
              <th>Target URL</th>
              <th>Health</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {monitors.map((m) => (
              <tr key={m.monitor_id}>
                <td>{m.name}</td>
                <td>{m.service_name}</td>
                <td style={{ fontSize: 12, color: 'var(--muted)' }}>{m.url}</td>
                <td><span className="badge">{m.health_state}</span></td>
                <td>{m.monitor_status}</td>
                <td className="row">
                  <button type="button" className="secondary" onClick={() => loadChecks(m)}>
                    History
                  </button>
                  {canManage && (
                    <>
                      <button type="button" className="secondary" onClick={() => handleToggleMonitor(m)}>
                        {m.monitor_status === 'active' ? 'Pause' : 'Resume'}
                      </button>
                      <button type="button" className="danger" onClick={() => handleDeleteMonitor(m)}>
                        Delete
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selectedMonitor && (
        <div className="card">
          <div className="row between">
            <h3>Check History &amp; Latency: {selectedMonitor.name}</h3>
            <button type="button" className="secondary" onClick={() => setSelectedMonitor(null)}>Close</button>
          </div>
          {checks.length > 0 && (
            <svg width="100%" height="90" viewBox="0 0 600 90" style={{ background: '#0f172a', borderRadius: 6, marginBottom: 12 }}>
              {[...checks].reverse().slice(-30).map((c, idx, arr) => {
                const barW = Math.max(8, Math.floor(580 / Math.max(arr.length, 1)) - 2);
                const h = Math.max(4, Math.round(((c.response_ms || 0) / maxLatency) * 70));
                const color = c.status === 'success' ? '#22c55e' : c.status === 'in_maintenance' ? '#f59e0b' : '#ef4444';
                return <rect key={c.check_id} x={10 + idx * (barW + 2)} y={80 - h} width={barW} height={h} fill={color} rx={2} />;
              })}
            </svg>
          )}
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
              {checks.map((c) => (
                <tr key={c.check_id}>
                  <td>{new Date(c.checked_at).toLocaleString()}</td>
                  <td><span className="badge">{c.status}</span></td>
                  <td>{c.http_status ?? '-'}</td>
                  <td>{c.response_ms != null ? `${c.response_ms} ms` : '-'}</td>
                  <td style={{ color: 'var(--muted)', fontSize: 12 }}>{c.failure_reason || '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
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
                <td>{new Date(w.starts_at).toLocaleString()} → {new Date(w.ends_at).toLocaleString()}</td>
                <td>{w.suppress_alerts ? 'Yes' : 'No'}</td>
                {canManage && (
                  <td>
                    <button type="button" className="danger" onClick={() => handleDeleteWindow(w)}>
                      Delete
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
