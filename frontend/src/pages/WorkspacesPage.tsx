import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { ConfirmModal } from '../components/Skeleton';
import type { Invitation, Member, Workspace } from '../types';
import { slugify } from '../utils/format';

interface WorkspacesPageProps {
  workspaces: Workspace[];
  activeWs: Workspace | null;
  onSelectWorkspace: (wsId: string) => void;
  newWsName: string;
  setNewWsName: (v: string) => void;
  newWsSlug: string;
  setNewWsSlug: (v: string) => void;
  onCreateWorkspace: (e: React.FormEvent) => void;
  members: Member[];
  invitations: Invitation[];
  inviteEmail: string;
  setInviteEmail: (v: string) => void;
  inviteRole: 'responder' | 'viewer' | 'admin';
  setInviteRole: (v: 'responder' | 'viewer' | 'admin') => void;
  onInvite: (e: React.FormEvent) => void;
  onRoleChange: (userId: string, role: string) => void;
  onTransferOwnership: (newOwnerId: string) => void;
  onRemoveMember: (userId: string, email: string) => void;
  onCancelInvite: (invitationId: string, email: string) => void;
}

export function WorkspacesPage({
  workspaces,
  activeWs,
  onSelectWorkspace,
  newWsName,
  setNewWsName,
  newWsSlug,
  setNewWsSlug,
  onCreateWorkspace,
  members,
  invitations,
  inviteEmail,
  setInviteEmail,
  inviteRole,
  setInviteRole,
  onInvite,
  onRoleChange,
  onTransferOwnership,
  onRemoveMember,
  onCancelInvite,
}: WorkspacesPageProps) {
  const [slugEdited, setSlugEdited] = useState(false);
  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => void;
  } | null>(null);
  const slugDuplicate = Boolean(newWsSlug) && workspaces.some((w) => w.slug === newWsSlug);

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Workspaces &amp; Team</h1>
          <p className="page-subtitle">Manage isolated workspaces, role-based access control, and team invitations.</p>
        </div>
      </div>

      <div className="two-col-grid">
        <div className="card">
          <div className="card-header">
            <h3>Your Workspaces ({workspaces.length})</h3>
          </div>
          {workspaces.length === 0 ? (
            <p className="muted-text">You do not belong to any workspace yet. Create one to get started.</p>
          ) : (
            <div className="workspace-list">
              {workspaces.map((ws) => {
                const isActive = activeWs?.workspace_id === ws.workspace_id;
                return (
                  <div
                    key={ws.workspace_id}
                    className={`workspace-item ${isActive ? 'workspace-item-active' : ''}`}
                    onClick={() => onSelectWorkspace(ws.workspace_id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => e.key === 'Enter' && onSelectWorkspace(ws.workspace_id)}
                  >
                    <div>
                      <div className="workspace-item-name">{ws.name}</div>
                      <div className="workspace-item-meta">
                        Slug: <code>{ws.slug}</code> &middot; ID: <code>{ws.workspace_id.slice(0, 8)}...</code>
                      </div>
                    </div>
                    <div className="row" style={{ gap: 8 }}>
                      <span className="badge">{ws.role}</span>
                      {ws.status_page_enabled && (
                        <Link
                          to={`/status/${ws.slug}`}
                          onClick={(e) => e.stopPropagation()}
                          className="view-all-link"
                        >
                          Status Page
                        </Link>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3>Create New Workspace</h3>
          </div>
          <form onSubmit={onCreateWorkspace} className="stack-form">
            <div className="form-field">
              <label htmlFor="ws-name">Workspace Name</label>
              <input
                id="ws-name"
                placeholder="e.g. Core Platform Ops"
                value={newWsName}
                onChange={(e) => {
                  const val = e.target.value;
                  setNewWsName(val);
                  if (!slugEdited) setNewWsSlug(slugify(val));
                }}
                required
              />
            </div>
            <div className="form-field">
              <label htmlFor="ws-slug">URL Slug</label>
              <input
                id="ws-slug"
                placeholder="e.g. core-ops"
                value={newWsSlug}
                onChange={(e) => {
                  setSlugEdited(true);
                  setNewWsSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'));
                }}
                required
              />
              {slugDuplicate && (
                <span className="helper-text" style={{ color: '#dc2626' }}>
                  You already have a workspace with slug &ldquo;{newWsSlug}&rdquo;.
                </span>
              )}
            </div>
            <button type="submit" className="btn-primary">
              Create Workspace
            </button>
          </form>
        </div>
      </div>

      {activeWs && (
        <>
          <div className="card">
            <div className="card-header">
              <h3>Team Members — {activeWs.name}</h3>
              <span className="badge">{activeWs.role}</span>
            </div>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th>Role</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map((m) => (
                    <tr key={m.user_id}>
                      <td>{m.display_name || '—'}</td>
                      <td>{m.email}</td>
                      <td>
                        <span className="badge">{m.role}</span>
                      </td>
                      <td>
                        <div className="row">
                          {(activeWs.role === 'owner' || activeWs.role === 'admin') && m.role !== 'owner' && (
                            <select value={m.role} onChange={(e) => onRoleChange(m.user_id, e.target.value)}>
                              <option value="viewer">viewer</option>
                              <option value="responder">responder</option>
                              {activeWs.role === 'owner' && <option value="admin">admin</option>}
                            </select>
                          )}
                          {activeWs.role === 'owner' && m.role !== 'owner' && (
                            <button
                              type="button"
                              className="secondary"
                              onClick={() =>
                                setConfirmState({
                                  title: 'Transfer Workspace Ownership',
                                  message: `Transfer ownership of "${activeWs.name}" to ${m.email}? You will become an admin.`,
                                  confirmLabel: 'Transfer Ownership',
                                  danger: false,
                                  onConfirm: () => {
                                    setConfirmState(null);
                                    onTransferOwnership(m.user_id);
                                  },
                                })
                              }
                            >
                              Transfer Ownership
                            </button>
                          )}
                          {(activeWs.role === 'owner' || activeWs.role === 'admin') && m.role !== 'owner' && (
                            <button
                              type="button"
                              className="danger"
                              onClick={() =>
                                setConfirmState({
                                  title: 'Remove Team Member',
                                  message: `Remove "${m.email}" from workspace "${activeWs.name}"? Their Cognito account stays intact.`,
                                  confirmLabel: 'Remove Member',
                                  onConfirm: () => {
                                    setConfirmState(null);
                                    onRemoveMember(m.user_id, m.email);
                                  },
                                })
                              }
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {(activeWs.role === 'owner' || activeWs.role === 'admin') && (
            <div className="card">
              <div className="card-header">
                <h3>Invite Team Member</h3>
              </div>
              <form onSubmit={onInvite} className="row" style={{ marginBottom: invitations.length > 0 ? 16 : 0 }}>
                <input
                  type="email"
                  placeholder="teammate@example.com"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  style={{ minWidth: 240 }}
                  required
                />
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as 'responder' | 'viewer' | 'admin')}
                >
                  <option value="responder">responder</option>
                  <option value="viewer">viewer</option>
                  {activeWs.role === 'owner' && <option value="admin">admin</option>}
                </select>
                <button type="submit" className="btn-primary">
                  Send Invite
                </button>
              </form>

              {invitations.length > 0 && (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Email</th>
                        <th>Role</th>
                        <th>Status</th>
                        <th>Expires</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {invitations.map((inv) => (
                        <tr key={inv.invitation_id}>
                          <td>{inv.email}</td>
                          <td>{inv.role}</td>
                          <td>
                            <span className="badge">{inv.status}</span>
                          </td>
                          <td>{new Date(inv.expires_at).toLocaleDateString()}</td>
                          <td>
                            {inv.status === 'pending' && (
                              <button
                                type="button"
                                className="danger"
                                onClick={() => onCancelInvite(inv.invitation_id, inv.email)}
                              >
                                Cancel
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </>
      )}
      <ConfirmModal
        open={Boolean(confirmState)}
        title={confirmState?.title || ''}
        message={confirmState?.message || ''}
        confirmLabel={confirmState?.confirmLabel || 'Confirm'}
        danger={confirmState?.danger}
        onConfirm={() => confirmState?.onConfirm()}
        onCancel={() => setConfirmState(null)}
      />
    </div>
  );
}
