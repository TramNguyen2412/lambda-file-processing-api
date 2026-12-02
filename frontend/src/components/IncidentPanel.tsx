import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { apiFetch } from '../api/client';
import type { IncidentSummary } from '../types';
import { formatDateTime, formatRelativeTime } from '../utils/format';
import { ConfirmModal, TableSkeleton } from './Skeleton';

interface IncidentItem extends IncidentSummary {
  description?: string | null;
}

interface IncidentEvent {
  event_id: string;
  event_type: string;
  message: string;
  actor_email?: string | null;
  actor_name?: string | null;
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

const EVENT_COLORS: Record<string, string> = {
  CREATED: '#ef4444',
  ACKNOWLEDGED: '#2563eb',
  ASSIGNED: '#8b5cf6',
  ESCALATED: '#f59e0b',
  RESOLVED: '#10b981',
  PUBLIC_UPDATE: '#0ea5e9',
};

export function IncidentPanel({
  workspaceId,
  role,
  token,
  members,
  onColdResume,
  onError,
  onNotFound,
}: {
  workspaceId: string;
  role: 'owner' | 'admin' | 'responder' | 'viewer';
  token: string;
  members: Array<{ user_id: string; email: string; display_name: string }>;
  onColdResume: (v: boolean) => void;
  onError: (msg: string) => void;
  onNotFound?: (msg: string) => void;
}) {
  const canRespond = role === 'owner' || role === 'admin' || role === 'responder';
  const canAdmin = role === 'owner' || role === 'admin';
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const [statusFilter, setStatusFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [page, setPage] = useState(1);

  const [showDeclareModal, setShowDeclareModal] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newSeverity, setNewSeverity] = useState<'sev1' | 'sev2' | 'sev3' | 'sev4'>('sev3');
  const [newServiceId, setNewServiceId] = useState('');
  const [newDescription, setNewDescription] = useState('');

  const [selected, setSelected] = useState<IncidentItem | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [assigneeId, setAssigneeId] = useState('');
  const [publicMsg, setPublicMsg] = useState('');

  const [epName, setEpName] = useState('');
  const [epMinutes, setEpMinutes] = useState(15);
  const [epRole, setEpRole] = useState<'admin' | 'owner'>('admin');

  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => void;
  } | null>(null);

  const incidentsQ = useQuery({
    queryKey: ['incidents', workspaceId, statusFilter, severityFilter],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (statusFilter) qs.set('status', statusFilter);
      if (severityFilter) qs.set('severity', severityFilter);
      const res = await apiFetch<{ incidents: IncidentItem[] }>(
        `/api/workspaces/${workspaceId}/incidents?${qs.toString()}`,
        { token, onColdResume },
      );
      return res.incidents;
    },
    enabled: Boolean(workspaceId && token),
  });

  const policiesQ = useQuery({
    queryKey: ['escalation-policies', workspaceId],
    queryFn: async () => {
      const res = await apiFetch<{ escalationPolicies: EscalationPolicy[] }>(
        `/api/workspaces/${workspaceId}/escalation-policies`,
        { token, onColdResume },
      );
      return res.escalationPolicies;
    },
    enabled: Boolean(workspaceId && token),
  });

  const servicesQ = useQuery({
    queryKey: ['services', workspaceId],
    queryFn: async () => {
      const res = await apiFetch<{ services: ServiceItem[] }>(`/api/workspaces/${workspaceId}/services`, {
        token,
        onColdResume,
      });
      return res.services;
    },
    enabled: Boolean(workspaceId && token),
  });

  const detailQ = useQuery({
    queryKey: ['incident-detail', workspaceId, selected?.incident_id],
    queryFn: async () => {
      return apiFetch<{ incident: IncidentItem; events: IncidentEvent[]; comments: IncidentComment[] }>(
        `/api/workspaces/${workspaceId}/incidents/${selected!.incident_id}`,
        { token, onColdResume },
      );
    },
    enabled: Boolean(workspaceId && token && selected),
    refetchInterval: selected ? 10_000 : false,
  });

  useEffect(() => {
    const targetId = searchParams.get('incidentId');
    if (!targetId || !workspaceId || !token) return;
    let cancelled = false;
    const local = (incidentsQ.data || []).find((i) => i.incident_id === targetId);
    if (local) {
      setSelected(local);
      const next = new URLSearchParams(searchParams);
      next.delete('incidentId');
      setSearchParams(next, { replace: true });
      return;
    }
    if (incidentsQ.isLoading) return;
    apiFetch<{ incident: IncidentItem }>(`/api/workspaces/${workspaceId}/incidents/${targetId}`, { token, onColdResume })
      .then((res) => {
        if (cancelled) return;
        if (res.incident) setSelected(res.incident);
        else onNotFound?.('Không còn tồn tại');
      })
      .catch(() => {
        if (!cancelled) onNotFound?.('Không còn tồn tại');
      })
      .finally(() => {
        if (cancelled) return;
        const next = new URLSearchParams(searchParams);
        next.delete('incidentId');
        setSearchParams(next, { replace: true });
      });
    return () => {
      cancelled = true;
    };
  }, [searchParams, workspaceId, token, incidentsQ.isLoading, incidentsQ.data]);

  useEffect(() => {
    setSelected(null);
    setPage(1);
  }, [workspaceId, statusFilter, severityFilter]);

  const ackMut = useMutation({
    mutationFn: async (inc: IncidentItem) => {
      await apiFetch(`/api/workspaces/${workspaceId}/incidents/${inc.incident_id}/acknowledge`, {
        method: 'POST',
        token,
        onColdResume,
      });
    },
    onMutate: async (inc) => {
      await queryClient.cancelQueries({ queryKey: ['incidents', workspaceId] });
      const now = new Date().toISOString();
      queryClient.setQueriesData<IncidentItem[]>({ queryKey: ['incidents', workspaceId] }, (old) =>
        (old || []).map((x) => (x.incident_id === inc.incident_id ? { ...x, acknowledged_at: now } : x)),
      );
      if (selected?.incident_id === inc.incident_id) setSelected({ ...selected, acknowledged_at: now });
    },
    onError: (err) => onError((err as Error).message),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['incidents', workspaceId] });
      if (selected) queryClient.invalidateQueries({ queryKey: ['incident-detail', workspaceId, selected.incident_id] });
    },
  });

  const statusMut = useMutation({
    mutationFn: async ({ inc, status }: { inc: IncidentItem; status: IncidentItem['status'] }) => {
      await apiFetch(`/api/workspaces/${workspaceId}/incidents/${inc.incident_id}/status`, {
        method: 'PATCH',
        token,
        onColdResume,
        body: JSON.stringify({ status }),
      });
    },
    onMutate: async ({ inc, status }) => {
      await queryClient.cancelQueries({ queryKey: ['incidents', workspaceId] });
      queryClient.setQueriesData<IncidentItem[]>({ queryKey: ['incidents', workspaceId] }, (old) =>
        (old || []).map((x) => (x.incident_id === inc.incident_id ? { ...x, status } : x)),
      );
      if (selected?.incident_id === inc.incident_id) setSelected({ ...selected, status });
    },
    onError: (err) => onError((err as Error).message),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['incidents', workspaceId] });
      if (selected) queryClient.invalidateQueries({ queryKey: ['incident-detail', workspaceId, selected.incident_id] });
    },
  });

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
      setShowDeclareModal(false);
      setPage(1);
      await queryClient.invalidateQueries({ queryKey: ['incidents', workspaceId] });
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
      await queryClient.invalidateQueries({ queryKey: ['incident-detail', workspaceId, selected.incident_id] });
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
      await queryClient.invalidateQueries({ queryKey: ['incident-detail', workspaceId, selected.incident_id] });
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
      await queryClient.invalidateQueries({ queryKey: ['incident-detail', workspaceId, selected.incident_id] });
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
        body: JSON.stringify({ name: epName, unackedAfterMinutes: epMinutes, escalateToRole: epRole }),
      });
      setEpName('');
      await queryClient.invalidateQueries({ queryKey: ['escalation-policies', workspaceId] });
    } catch (err) {
      onError((err as Error).message);
    }
  }

  const incidents = incidentsQ.data || [];
  const policies = policiesQ.data || [];
  const services = servicesQ.data || [];
  const openIncidents = incidents.filter((i) => i.status !== 'resolved');

  if (selected) {
    const activeInc = detailQ.data?.incident || selected;
    const events = detailQ.data?.events || [];
    const comments = detailQ.data?.comments || [];

    return (
      <div className="page-stack">
        <div className="card">
          <div className="row between" style={{ marginBottom: 12 }}>
            <div>
              <button type="button" className="secondary" onClick={() => setSelected(null)} style={{ marginBottom: 8 }}>
                ← Back to Incidents
              </button>
              <h3 style={{ margin: 0 }}>{activeInc.title}</h3>
              <div className="row" style={{ marginTop: 8 }}>
                <span className="badge">{activeInc.severity}</span>
                <span className="badge">{activeInc.status}</span>
                {activeInc.service_name && <span className="badge">Service: {activeInc.service_name}</span>}
                <span className="badge">{activeInc.acknowledged_at ? 'Acknowledged' : 'Unacknowledged'}</span>
              </div>
              {activeInc.description && (
                <p style={{ margin: '10px 0 0', color: 'var(--muted)', fontSize: 13.5 }}>{activeInc.description}</p>
              )}
            </div>
            {canRespond && activeInc.status !== 'resolved' && (
              <div className="row">
                {!activeInc.acknowledged_at && (
                  <button type="button" onClick={() => ackMut.mutate(activeInc)}>Acknowledge</button>
                )}
                <button
                  type="button"
                  style={{ background: '#059669', borderColor: '#059669' }}
                  onClick={() => statusMut.mutate({ inc: activeInc, status: 'resolved' })}
                >
                  Resolve
                </button>
              </div>
            )}
          </div>

          {canRespond && activeInc.status !== 'resolved' && (
            <div className="row" style={{ paddingTop: 12, borderTop: '1px solid var(--border)' }}>
              <select
                value={activeInc.status}
                onChange={(e) => statusMut.mutate({ inc: activeInc, status: e.target.value as IncidentItem['status'] })}
              >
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
          {detailQ.isLoading ? (
            <TableSkeleton rows={3} />
          ) : (
            <div className="timeline-vertical">
              {events.map((ev) => (
                <div key={ev.event_id} className="timeline-node">
                  <span className="timeline-dot" style={{ background: EVENT_COLORS[ev.event_type] || '#2563eb' }} />
                  <div style={{ fontSize: 13.5 }}>
                    <strong>[{ev.event_type}]</strong> {ev.message}
                  </div>
                  <div className="helper-text">
                    {ev.actor_name || ev.actor_email || 'System'} &bull; {formatRelativeTime(ev.created_at)} ({formatDateTime(ev.created_at)})
                  </div>
                </div>
              ))}
            </div>
          )}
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
                    <span>{formatDateTime(c.created_at)}</span>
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
            {canRespond && openIncidents.length > 0 && (
              <button
                type="button"
                className="secondary"
                onClick={() =>
                  setConfirmState({
                    title: 'Bulk Resolve Open Incidents',
                    message: `Resolve all ${openIncidents.length} open incident(s) in this workspace? Resolved incidents cannot be reopened.`,
                    confirmLabel: `Resolve All (${openIncidents.length})`,
                    danger: false,
                    onConfirm: async () => {
                      setConfirmState(null);
                      try {
                        await Promise.all(
                          openIncidents.map((inc) =>
                            apiFetch(`/api/workspaces/${workspaceId}/incidents/${inc.incident_id}/status`, {
                              method: 'PATCH',
                              token,
                              onColdResume,
                              body: JSON.stringify({ status: 'resolved', message: 'Bulk resolved by responder' }),
                            }),
                          ),
                        );
                        queryClient.invalidateQueries({ queryKey: ['incidents', workspaceId] });
                      } catch (err) {
                        onError((err as Error).message);
                      }
                    },
                  })
                }
              >
                Resolve All Open ({openIncidents.length})
              </button>
            )}
            {canRespond && (
              <button type="button" onClick={() => setShowDeclareModal(true)}>
                Declare Incident
              </button>
            )}
          </div>
        </div>

        {incidentsQ.isLoading ? (
          <TableSkeleton rows={5} />
        ) : incidents.length === 0 ? (
          <span style={{ color: 'var(--muted)', fontSize: 14 }}>No incidents match your filter.</span>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Service</th>
                  <th>Severity</th>
                  <th>Status</th>
                  <th>Source</th>
                  <th>Ack</th>
                  <th>Created</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {pagedIncidents.map((inc) => (
                  <tr key={inc.incident_id}>
                    <td>{inc.title}</td>
                    <td>{inc.service_name || 'Workspace-wide'}</td>
                    <td><span className="badge">{inc.severity}</span></td>
                    <td><span className="badge">{inc.status}</span></td>
                    <td>{inc.source}{inc.escalated ? ' (escalated)' : ''}</td>
                    <td>{inc.acknowledged_at ? 'Yes' : 'No'}</td>
                    <td>{formatDateTime(inc.created_at)}</td>
                    <td>
                      <div className="table-actions">
                        <button type="button" className="secondary btn-xs" onClick={() => setSelected(inc)}>Timeline</button>
                        {canRespond && !inc.acknowledged_at && inc.status !== 'resolved' && (
                          <button type="button" className="btn-xs" onClick={() => ackMut.mutate(inc)}>Ack</button>
                        )}
                        {canRespond && inc.status !== 'resolved' && (
                          <button
                            type="button"
                            className="btn-xs"
                            style={{ background: '#059669', borderColor: '#059669' }}
                            onClick={() => statusMut.mutate({ inc, status: 'resolved' })}
                          >
                            Resolve
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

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
          Auto-escalates unacknowledged incidents to admins or owners after the configured minutes (checked every 5 minutes).
        </p>
        {canAdmin && (
          <form onSubmit={handleCreatePolicy} className="row" style={{ marginBottom: 12, alignItems: 'flex-end' }}>
            <div className="form-field">
              <label>Policy Name</label>
              <input placeholder="e.g. Critical On-Call" value={epName} onChange={(e) => setEpName(e.target.value)} required />
            </div>
            <div className="form-field">
              <label>Unacked After (minutes)</label>
              <input type="number" min={5} max={1440} value={epMinutes} onChange={(e) => setEpMinutes(Number(e.target.value))} style={{ width: 120 }} />
            </div>
            <div className="form-field">
              <label>Escalate To</label>
              <select value={epRole} onChange={(e) => setEpRole(e.target.value as 'admin' | 'owner')}>
                <option value="admin">Admins &amp; Owners</option>
                <option value="owner">Owner Only</option>
              </select>
            </div>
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
                  onClick={() =>
                    setConfirmState({
                      title: 'Delete Escalation Policy',
                      message: `Delete escalation policy "${p.name}"?`,
                      confirmLabel: 'Delete Policy',
                      onConfirm: async () => {
                        setConfirmState(null);
                        await apiFetch(`/api/workspaces/${workspaceId}/escalation-policies/${p.policy_id}`, {
                          method: 'DELETE',
                          token,
                          onColdResume,
                        });
                        queryClient.invalidateQueries({ queryKey: ['escalation-policies', workspaceId] });
                      },
                    })
                  }
                >
                  Delete
                </button>
              )}
            </span>
          ))}
        </div>
      </div>

      {showDeclareModal && (
        <div className="modal-backdrop" onClick={() => setShowDeclareModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ marginTop: 0 }}>Declare Manual Incident</h3>
            <form onSubmit={handleCreateIncident} className="stack-form">
              <div className="form-field">
                <label>Incident Title</label>
                <input
                  placeholder="e.g. Payment gateway timeout spike"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  required
                />
              </div>
              <div className="form-field">
                <label>Affected Service</label>
                <select value={newServiceId} onChange={(e) => setNewServiceId(e.target.value)}>
                  <option value="">Workspace-wide (all services)</option>
                  {services.map((s) => (
                    <option key={s.service_id} value={s.service_id}>{s.name}</option>
                  ))}
                </select>
              </div>
              <div className="form-field">
                <label>Severity</label>
                <select value={newSeverity} onChange={(e) => setNewSeverity(e.target.value as IncidentItem['severity'])}>
                  <option value="sev1">SEV1 — Critical outage</option>
                  <option value="sev2">SEV2 — Major degradation</option>
                  <option value="sev3">SEV3 — Minor impact</option>
                  <option value="sev4">SEV4 — Informational</option>
                </select>
              </div>
              <div className="form-field">
                <label>Initial Description / Context</label>
                <input
                  placeholder="Describe symptoms or customer impact..."
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                />
              </div>
              <div className="row" style={{ justifyContent: 'flex-end', marginTop: 8 }}>
                <button type="button" className="secondary" onClick={() => setShowDeclareModal(false)}>Cancel</button>
                <button type="submit">Declare Incident</button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmModal
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        message={confirmState?.message || ''}
        confirmLabel={confirmState?.confirmLabel || 'Confirm'}
        danger={confirmState?.danger ?? true}
        onConfirm={() => confirmState?.onConfirm()}
        onCancel={() => setConfirmState(null)}
      />
    </>
  );
}
