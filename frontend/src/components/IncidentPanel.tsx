import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

interface IncidentItem {
  incident_id: string;
  title: string;
  description?: string | null;
  severity: 'sev1' | 'sev2' | 'sev3' | 'sev4';
  status: 'investigating' | 'identified' | 'monitoring' | 'resolved';
  source: 'auto' | 'manual';
  service_name: string | null;
  acknowledged_at: string | null;
  escalated: boolean;
  is_public: boolean;
  created_at: string;
}

interface IncidentEvent {
  event_id: string;
  event_type: string;
  message: string;
  is_public: boolean;
  created_at: string;
}

interface IncidentComment {
  comment_id: string;
  author_email: string;
  author_name: string;
  body: string;
  created_at: string;
}

interface EscalationPolicy {
  policy_id: string;
  name: string;
  unacked_after_minutes: number;
  escalate_to_role: string;
}

interface ServiceItem {
  service_id: string;
  name: string;
}

const PAGE_SIZE = 8;

export function IncidentPanel({
  workspaceId,
  role,
  token,
  members,
  onColdResume,
  onError,
}: {
  workspaceId: string;
  role: 'owner' | 'admin' | 'responder' | 'viewer';
  token: string;
  members: Array<{ user_id: string; email: string; display_name: string }>;
  onColdResume: (v: boolean) => void;
  onError: (msg: string) => void;
}) {
  const canRespond = role === 'owner' || role === 'admin' || role === 'responder';
  const canAdmin = role === 'owner' || role === 'admin';

  const [incidents, setIncidents] = useState<IncidentItem[]>([]);
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [policies, setPolicies] = useState<EscalationPolicy[]>([]);
  const [statusFilter, setStatusFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [page, setPage] = useState(1);

  const [newTitle, setNewTitle] = useState('');
  const [newSeverity, setNewSeverity] = useState<'sev1' | 'sev2' | 'sev3' | 'sev4'>('sev3');
  const [newServiceId, setNewServiceId] = useState('');
  const [newDescription, setNewDescription] = useState('');

  const [selected, setSelected] = useState<IncidentItem | null>(null);
  const [events, setEvents] = useState<IncidentEvent[]>([]);
  const [comments, setComments] = useState<IncidentComment[]>([]);
  const [commentBody, setCommentBody] = useState('');
  const [assigneeId, setAssigneeId] = useState('');
  const [publicMsg, setPublicMsg] = useState('');

  const [epName, setEpName] = useState('');
  const [epMinutes, setEpMinutes] = useState(15);

  async function loadList() {
    const qs = new URLSearchParams();
    if (statusFilter) qs.set('status', statusFilter);
    if (severityFilter) qs.set('severity', severityFilter);
    const [incRes, epRes, svcRes] = await Promise.all([
      apiFetch<{ incidents: IncidentItem[] }>(`/api/workspaces/${workspaceId}/incidents?${qs.toString()}`, { token, onColdResume }),
      apiFetch<{ escalationPolicies: EscalationPolicy[] }>(`/api/workspaces/${workspaceId}/escalation-policies`, { token, onColdResume }),
      apiFetch<{ services: ServiceItem[] }>(`/api/workspaces/${workspaceId}/services`, { token, onColdResume }).catch(() => ({ services: [] })),
    ]);
    setIncidents(incRes.incidents);
    setPolicies(epRes.escalationPolicies);
    setServices(svcRes.services || []);
  }

  async function loadDetail(inc: IncidentItem) {
    setSelected(inc);
    const res = await apiFetch<{
      incident: IncidentItem;
      events: IncidentEvent[];
      comments: IncidentComment[];
    }>(`/api/workspaces/${workspaceId}/incidents/${inc.incident_id}`, { token, onColdResume });
    setSelected(res.incident);
    setEvents(res.events);
    setComments(res.comments);
  }

  useEffect(() => {
    setSelected(null);
    setPage(1);
    loadList().catch((e) => onError((e as Error).message));
  }, [workspaceId, statusFilter, severityFilter]);

  useEffect(() => {
    if (!selected) return;
    const timer = setInterval(() => {
      loadDetail(selected).catch(() => {});
    }, 10_000);
    return () => clearInterval(timer);
  }, [selected?.incident_id, workspaceId]);

  async function handleCreateIncident(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/incidents`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({
          title: newTitle,
          severity: newSeverity,
          ...(newServiceId ? { serviceId: newServiceId } : {}),
          ...(newDescription.trim() ? { description: newDescription.trim() } : {}),
        }),
      });
      setNewTitle('');
      setNewDescription('');
      setPage(1);
      await loadList();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleAck(inc: IncidentItem) {
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/incidents/${inc.incident_id}/acknowledge`, {
        method: 'POST',
        token,
        onColdResume,
      });
      await loadList();
      if (selected?.incident_id === inc.incident_id) await loadDetail(inc);
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleStatusChange(inc: IncidentItem, status: string) {
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/incidents/${inc.incident_id}/status`, {
        method: 'PATCH',
        token,
        onColdResume,
        body: JSON.stringify({ status }),
      });
      await loadList();
      if (selected?.incident_id === inc.incident_id) await loadDetail(inc);
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleAssign(e: React.FormEvent) {
    e.preventDefault();
    if (!selected || !assigneeId) return;
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/incidents/${selected.incident_id}/assign`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({ userId: assigneeId }),
      });
      await loadDetail(selected);
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleComment(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/incidents/${selected.incident_id}/comments`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({ body: commentBody }),
      });
      setCommentBody('');
      await loadDetail(selected);
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handlePublicUpdate(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/incidents/${selected.incident_id}/public-update`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({ message: publicMsg, isPublic: true }),
      });
      setPublicMsg('');
      await loadDetail(selected);
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleCreatePolicy(e: React.FormEvent) {
    e.preventDefault();
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/escalation-policies`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({ name: epName, unackedAfterMinutes: epMinutes, escalateToRole: 'admin' }),
      });
      setEpName('');
      await loadList();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleDeletePolicy(policyId: string, name: string) {
    if (!window.confirm(`Delete escalation policy "${name}"?`)) return;
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/escalation-policies/${policyId}`, {
        method: 'DELETE',
        token,
        onColdResume,
      });
      await loadList();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  if (selected) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div className="card">
          <div className="row between" style={{ marginBottom: 12 }}>
            <div>
              <button type="button" className="secondary" onClick={() => setSelected(null)} style={{ marginBottom: 8 }}>
                ← Back to Incidents
              </button>
              <h3 style={{ margin: 0 }}>{selected.title}</h3>
              <div className="row" style={{ marginTop: 8 }}>
                <span className="badge">{selected.severity}</span>
                <span className="badge">{selected.status}</span>
                {selected.service_name && <span className="badge">Service: {selected.service_name}</span>}
                <span className="badge">{selected.acknowledged_at ? 'Acknowledged' : 'Unacknowledged'}</span>
              </div>
              {selected.description && (
                <p style={{ margin: '10px 0 0', color: 'var(--muted)', fontSize: 13.5 }}>{selected.description}</p>
              )}
            </div>
            {canRespond && selected.status !== 'resolved' && (
              <div className="row">
                {!selected.acknowledged_at && (
                  <button type="button" onClick={() => handleAck(selected)}>Acknowledge</button>
                )}
                <button
                  type="button"
                  style={{ background: '#059669', borderColor: '#059669' }}
                  onClick={() => handleStatusChange(selected, 'resolved')}
                >
                  Resolve
                </button>
              </div>
            )}
          </div>

          {canRespond && selected.status !== 'resolved' && (
            <div className="row" style={{ paddingTop: 12, borderTop: '1px solid var(--border)' }}>
              <select value={selected.status} onChange={(e) => handleStatusChange(selected, e.target.value)}>
                <option value="investigating">investigating</option>
                <option value="identified">identified</option>
                <option value="monitoring">monitoring</option>
                <option value="resolved">resolved</option>
              </select>
              <form onSubmit={handleAssign} className="row">
                <select value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} required>
                  <option value="">Assign responder...</option>
                  {members.map((m) => (
                    <option key={m.user_id} value={m.user_id}>{m.display_name} ({m.email})</option>
                  ))}
                </select>
                <button type="submit" className="secondary">Assign</button>
              </form>
            </div>
          )}
        </div>

        <div className="card">
          <h4 style={{ marginTop: 0 }}>Timeline &amp; Public Status Updates</h4>
          <ul style={{ marginBottom: 14 }}>
            {events.map((ev) => (
              <li key={ev.event_id} style={{ fontSize: 13.5, marginBottom: 6 }}>
                <strong>[{ev.event_type}]</strong> {ev.message}{' '}
                <span style={{ color: 'var(--muted)' }}>({new Date(ev.created_at).toLocaleString()})</span>
              </li>
            ))}
          </ul>
          {canRespond && (
            <form onSubmit={handlePublicUpdate} className="row">
              <input
                placeholder="Post public status update..."
                value={publicMsg}
                onChange={(e) => setPublicMsg(e.target.value)}
                style={{ minWidth: 280, flex: 1 }}
                required
              />
              <button type="submit" className="secondary">Post Public Update</button>
            </form>
          )}
        </div>

        <div className="card">
          <h4 style={{ marginTop: 0 }}>Internal Comments ({comments.length})</h4>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 320, overflowY: 'auto', marginBottom: 14 }}>
            {comments.length === 0 ? (
              <span style={{ color: 'var(--muted)', fontSize: 13 }}>No comments yet.</span>
            ) : (
              comments.map((c) => (
                <div
                  key={c.comment_id}
                  style={{
                    padding: '10px 12px',
                    borderRadius: 10,
                    background: '#f8fafc',
                    border: '1px solid var(--border)',
                  }}
                >
                  <div className="row between" style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>
                    <strong style={{ color: 'var(--text)' }}>{c.author_email}</strong>
                    <span>{new Date(c.created_at).toLocaleString()}</span>
                  </div>
                  <div style={{ fontSize: 13.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{c.body}</div>
                </div>
              ))
            )}
          </div>
          {canRespond && (
            <form onSubmit={handleComment} className="row">
              <input
                placeholder="Add comment (e.g. @alice@example.com please check)"
                value={commentBody}
                onChange={(e) => setCommentBody(e.target.value)}
                style={{ minWidth: 280, flex: 1 }}
                required
              />
              <button type="submit">Comment</button>
            </form>
          )}
        </div>
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(incidents.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedIncidents = incidents.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  return (
    <>
      <div className="card">
        <div className="row between" style={{ marginBottom: 12 }}>
          <h3 style={{ margin: 0 }}>Incidents ({incidents.length})</h3>
          <div className="row">
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">All statuses</option>
              <option value="investigating">investigating</option>
              <option value="identified">identified</option>
              <option value="monitoring">monitoring</option>
              <option value="resolved">resolved</option>
            </select>
            <select value={severityFilter} onChange={(e) => setSeverityFilter(e.target.value)}>
              <option value="">All severities</option>
              <option value="sev1">sev1</option>
              <option value="sev2">sev2</option>
              <option value="sev3">sev3</option>
              <option value="sev4">sev4</option>
            </select>
          </div>
        </div>

        {canRespond && (
          <form onSubmit={handleCreateIncident} className="row" style={{ marginBottom: 14 }}>
            <input
              placeholder="Manual incident title"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              style={{ minWidth: 220 }}
              required
            />
            <select value={newServiceId} onChange={(e) => setNewServiceId(e.target.value)}>
              <option value="">Service (optional)</option>
              {services.map((s) => (
                <option key={s.service_id} value={s.service_id}>{s.name}</option>
              ))}
            </select>
            <select value={newSeverity} onChange={(e) => setNewSeverity(e.target.value as IncidentItem['severity'])}>
              <option value="sev1">sev1</option>
              <option value="sev2">sev2</option>
              <option value="sev3">sev3</option>
              <option value="sev4">sev4</option>
            </select>
            <input
              placeholder="Description / details (optional)"
              value={newDescription}
              onChange={(e) => setNewDescription(e.target.value)}
              style={{ minWidth: 200, flex: 1 }}
            />
            <button type="submit">Declare Incident</button>
          </form>
        )}

        <table>
          <thead>
            <tr>
              <th>Title</th>
              <th>Service</th>
              <th>Severity</th>
              <th>Status</th>
              <th>Source</th>
              <th>Ack</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {pagedIncidents.map((inc) => (
              <tr key={inc.incident_id}>
                <td>{inc.title}</td>
                <td>{inc.service_name || '—'}</td>
                <td><span className="badge">{inc.severity}</span></td>
                <td><span className="badge">{inc.status}</span></td>
                <td>{inc.source}{inc.escalated ? ' (escalated)' : ''}</td>
                <td>{inc.acknowledged_at ? 'Yes' : 'No'}</td>
                <td className="row">
                  <button type="button" className="secondary" onClick={() => loadDetail(inc)}>Timeline</button>
                  {canRespond && !inc.acknowledged_at && inc.status !== 'resolved' && (
                    <button type="button" onClick={() => handleAck(inc)}>Ack</button>
                  )}
                  {canRespond && inc.status !== 'resolved' && (
                    <button
                      type="button"
                      style={{ background: '#059669', borderColor: '#059669' }}
                      onClick={() => handleStatusChange(inc, 'resolved')}
                    >
                      Resolve
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {totalPages > 1 && (
          <div className="row between" style={{ marginTop: 12 }}>
            <span style={{ fontSize: 13, color: 'var(--muted)' }}>
              Page {safePage} of {totalPages}
            </span>
            <div className="row">
              <button type="button" className="secondary" disabled={safePage <= 1} onClick={() => setPage((p) => p - 1)}>
                Previous
              </button>
              <button type="button" className="secondary" disabled={safePage >= totalPages} onClick={() => setPage((p) => p + 1)}>
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>Escalation Policies</h3>
        <p style={{ fontSize: 13, color: 'var(--muted)', marginTop: 0 }}>
          Auto-escalates unacknowledged incidents to admins/owners after the configured minutes.
        </p>
        {canAdmin && (
          <form onSubmit={handleCreatePolicy} className="row" style={{ marginBottom: 12 }}>
            <input placeholder="Policy name" value={epName} onChange={(e) => setEpName(e.target.value)} required />
            <input type="number" min={5} max={1440} value={epMinutes} onChange={(e) => setEpMinutes(Number(e.target.value))} />
            <button type="submit">Add Policy</button>
          </form>
        )}
        <div className="row">
          {policies.map((p) => (
            <span key={p.policy_id} className="badge" style={{ gap: 8 }}>
              <span>{p.name}: {p.unacked_after_minutes}m → {p.escalate_to_role}</span>
              {canAdmin && (
                <button
                  type="button"
                  className="link-btn"
                  style={{ color: '#dc2626', padding: 0, fontSize: 12 }}
                  onClick={() => handleDeletePolicy(p.policy_id, p.name)}
                >
                  Delete
                </button>
              )}
            </span>
          ))}
        </div>
      </div>
    </>
  );
}
