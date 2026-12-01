import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { apiFetch } from '../api/client';

interface PublicStatusResponse {
  workspace: { name: string; slug: string };
  services: Array<{ serviceId: string; name: string; description: string | null; status: string }>;
  incidents: Array<{
    incidentId: string;
    title: string;
    publicSummary: string | null;
    severity: string;
    status: string;
    createdAt: string;
    resolvedAt: string | null;
    updates: Array<{ event_type: string; message: string; created_at: string }>;
  }>;
  maintenanceWindows: Array<{
    windowId: string;
    title: string;
    description: string | null;
    startsAt: string;
    endsAt: string;
  }>;
}

export function PublicStatusPage() {
  const { slug } = useParams();
  const [data, setData] = useState<PublicStatusResponse | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!slug) return;
    setLoading(true);
    setError('');
    apiFetch<PublicStatusResponse>(`/api/public/status/${encodeURIComponent(slug)}`)
      .then((res) => setData(res))
      .catch((err) => setError((err as Error).message))
      .finally(() => setLoading(false));
  }, [slug]);

  return (
    <div className="container">
      <div className="row between" style={{ marginBottom: 16 }}>
        <h1 style={{ margin: 0 }}>{data?.workspace.name || slug} — Status</h1>
        <Link to="/">Workspace Console</Link>
      </div>

      {loading && <div className="card">Loading public status...</div>}
      {error && <div className="banner error-banner">Status page unavailable: {error}</div>}

      {data && (
        <>
          <div className="card">
            <h3>Services</h3>
            {data.services.length === 0 ? (
              <p style={{ color: 'var(--muted)' }}>No public services published.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Service</th>
                    <th>Description</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {data.services.map((s) => (
                    <tr key={s.serviceId}>
                      <td>{s.name}</td>
                      <td style={{ color: 'var(--muted)' }}>{s.description || '-'}</td>
                      <td><span className="badge">{s.status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="card">
            <h3>Incidents</h3>
            {data.incidents.length === 0 ? (
              <p style={{ color: 'var(--muted)' }}>No public incidents reported.</p>
            ) : (
              data.incidents.map((inc) => (
                <div key={inc.incidentId} style={{ marginBottom: 14, paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
                  <div className="row between">
                    <strong>{inc.title}</strong>
                    <span className="badge">{inc.severity} · {inc.status}</span>
                  </div>
                  {inc.publicSummary && <p style={{ margin: '6px 0' }}>{inc.publicSummary}</p>}
                  <ul>
                    {inc.updates.map((u, idx) => (
                      <li key={idx} style={{ fontSize: 13 }}>
                        <strong>[{u.event_type}]</strong> {u.message} ({new Date(u.created_at).toLocaleString()})
                      </li>
                    ))}
                  </ul>
                </div>
              ))
            )}
          </div>

          <div className="card">
            <h3>Maintenance Windows</h3>
            {data.maintenanceWindows.length === 0 ? (
              <p style={{ color: 'var(--muted)' }}>No scheduled maintenance windows.</p>
            ) : (
              <ul>
                {data.maintenanceWindows.map((mw) => (
                  <li key={mw.windowId}>
                    <strong>{mw.title}</strong>: {new Date(mw.startsAt).toLocaleString()} → {new Date(mw.endsAt).toLocaleString()}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}
