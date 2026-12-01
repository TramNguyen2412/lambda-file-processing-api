import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api/client';

interface IncidentItem {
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
  const [policies, setPolicies] = useState<EscalationPolicy[]>([]);
  const [statusFilter, setStatusFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');

  const [newTitle, setNewTitle] = useState('');
  const [newSeverity, setNewSeverity] = useState<'sev1' | 'sev2' | 'sev3' | 'sev4'>('sev3');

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
    const [incRes, epRes] = await Promise.all([
      apiFetch<{ incidents: IncidentItem[] }>(`/api/workspaces/${workspaceId}/incidents?${qs.toString()}`, { token, onColdResume }),
      apiFetch<{ escalationPolicies: EscalationPolicy[] }>(`/api/workspaces/${workspaceId}/escalation-policies`, { token, onColdResume }),
    ]);
    setIncidents(incRes.incidents);
    setPolicies(epRes.escalationPolicies);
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
    loadList().catch((e) => onError((e as Error).message));
  }, [workspaceId, statusFilter, severityFilter]);

  async function handleCreateIncident(e: React.FormEvent) {
    e.preventDefault();
    onError('');
    try {
      await apiFetch(`/api/workspaces/${workspaceId}/incidents`, {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({ title: newTitle, severity: newSeverity }),
      });
      setNewTitle('');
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
      await loadDetail(inc);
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

  return (
    <>
      <div className="card">
        <div className="row between" style={{ marginBottom: 12 }}>
          <h3 style={{ margin: 0 }}>Incidents</h3>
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
          <form onSubmit={handleCreateIncident} className="row" style={{ marginBottom: 12 }}>
            <input placeholder="Manual incident title" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} style={{ minWidth: 260 }} required />
            <select value={newSeverity} onChange={(e) => setNewSeverity(e.target.value as IncidentItem['severity'])}>
              <option value="sev1">sev1</option>
              <option value="sev2">sev2</option>
              <option value="sev3">sev3</option>
              <option value="sev4">sev4</option>
            </select>
            <button type="submit">Declare Incident</button>
          </form>
        )}

        <table>
          <thead>
            <tr>
              <th>Title</th>
              <th>Severity</th>
              <th>Status</th>
              <th>Source</th>
              <th>Ack</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {incidents.map((inc) => (
              <tr key={inc.incident_id}>
                <td>{inc.title}</td>
                <td><span className="badge">{inc.severity}</span></td>
                <td><span className="badge">{inc.status}</span></td>
                <td>{inc.source}{inc.escalated ? ' (escalated)' : ''}</td>
                <td>{inc.acknowledged_at ? 'Yes' : 'No'}</td>
                <td className="row">
                  <button type="button" className="secondary" onClick={() => loadDetail(inc)}>Timeline</button>
                  {canRespond && !inc.acknowledged_at && inc.status !== 'resolved' && (
                    <button type="button" onClick={() => handleAck(inc)}>Ack</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selected && (
        <div className="card">
          <div className="row between">
            <h3>{selected.title} ({selected.status})</h3>
            <button type="button" className="secondary" onClick={() => setSelected(null)}>Close</button>
          </div>
          {canRespond && selected.status !== 'resolved' && (
            <div className="row" style={{ marginBottom: 12 }}>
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

          <h4>Timeline</h4>
          <ul>
            {events.map((ev) => (
              <li key={ev.event_id} style={{ fontSize: 13, marginBottom: 4 }}>
                <strong>[{ev.event_type}]</strong> {ev.message} <span style={{ color: 'var(--muted)' }}>({new Date(ev.created_at).toLocaleString()})</span>
              </li>
            ))}
          </ul>

          {canRespond && (
            <form onSubmit={handlePublicUpdate} className="row" style={{ marginBottom: 12 }}>
              <input placeholder="Post public status update..." value={publicMsg} onChange={(e) => setPublicMsg(e.target.value)} style={{ minWidth: 280 }} required />
              <button type="submit" className="secondary">Post Public Update</button>
            </form>
          )}

          <h4>Internal Comments (supports @email mentions)</h4>
          <ul>
            {comments.map((c) => (
              <li key={c.comment_id} style={{ fontSize: 13, marginBottom: 4 }}>
                <strong>{c.author_email}:</strong> {c.body}
              </li>
            ))}
          </ul>
          {canRespond && (
            <form onSubmit={handleComment} className="row">
              <input placeholder="Add comment (e.g. @alice@example.com please check)" value={commentBody} onChange={(e) => setCommentBody(e.target.value)} style={{ minWidth: 300 }} required />
              <button type="submit">Comment</button>
            </form>
          )}
        </div>
      )}

      <div className="card">
        <h3>Escalation Policies</h3>
        {canAdmin && (
          <form onSubmit={handleCreatePolicy} className="row" style={{ marginBottom: 12 }}>
            <input placeholder="Policy name" value={epName} onChange={(e) => setEpName(e.target.value)} required />
            <input type="number" min={5} max={1440} value={epMinutes} onChange={(e) => setEpMinutes(Number(e.target.value))} />
            <button type="submit">Add Policy</button>
          </form>
        )}
        <div className="row">
          {policies.map((p) => (
            <span key={p.policy_id} className="badge">
              {p.name}: {p.unacked_after_minutes}m → {p.escalate_to_role}
            </span>
          ))}
        </div>
      </div>
    </>
  );
}
