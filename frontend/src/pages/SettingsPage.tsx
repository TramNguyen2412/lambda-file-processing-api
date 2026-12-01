import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiFetch } from '../api/client';
import type { Workspace } from '../types';

interface SettingsPageProps {
  activeWs: Workspace | null;
  token: string;
  userEmail: string;
  onColdResume: (v: boolean) => void;
  onError: (msg: string) => void;
  onWorkspaceUpdated: () => Promise<void>;
}

export function SettingsPage({
  activeWs,
  token,
  userEmail,
  onColdResume,
  onError,
  onWorkspaceUpdated,
}: SettingsPageProps) {
  const [statusPageEnabled, setStatusPageEnabled] = useState(false);
  const [savingStatus, setSavingStatus] = useState(false);
  const [statusSavedMsg, setStatusSavedMsg] = useState('');

  const [prefs, setPrefs] = useState({ ws_enabled: true, email_enabled: true, push_enabled: true });
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [prefsMsg, setPrefsMsg] = useState('');

  const [confirmDelete, setConfirmDelete] = useState('');
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!activeWs) return;
    setStatusPageEnabled(Boolean(activeWs.status_page_enabled));
    setStatusSavedMsg('');
    setPrefsMsg('');
    setConfirmDelete('');

    apiFetch<{ preferences: { ws_enabled: boolean; email_enabled: boolean; push_enabled: boolean } }>(
      `/api/workspaces/${activeWs.workspace_id}/notification-preferences`,
      { token, onColdResume },
    )
      .then((res) => setPrefs(res.preferences))
      .catch(() => {});
  }, [activeWs?.workspace_id, activeWs?.status_page_enabled]);

  async function handleSaveStatusPage(nextEnabled: boolean) {
    if (!activeWs) return;
    setSavingStatus(true);
    setStatusSavedMsg('');
    onError('');
    try {
      await apiFetch(`/api/workspaces/${activeWs.workspace_id}/status-page`, {
        method: 'PATCH',
        token,
        onColdResume,
        body: JSON.stringify({ statusPageEnabled: nextEnabled, publicStatusEnabled: nextEnabled }),
      });
      setStatusPageEnabled(nextEnabled);
      setStatusSavedMsg(nextEnabled ? 'Public status page enabled.' : 'Public status page disabled.');
      await onWorkspaceUpdated();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingStatus(false);
    }
  }

  async function handleSavePrefs(next: typeof prefs) {
    if (!activeWs) return;
    setSavingPrefs(true);
    setPrefsMsg('');
    onError('');
    try {
      await apiFetch(`/api/workspaces/${activeWs.workspace_id}/notification-preferences`, {
        method: 'PUT',
        token,
        onColdResume,
        body: JSON.stringify({
          wsEnabled: next.ws_enabled,
          emailEnabled: next.email_enabled,
          pushEnabled: next.push_enabled,
        }),
      });
      setPrefs(next);
      setPrefsMsg('Notification preferences saved.');
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSavingPrefs(false);
    }
  }

  async function handleDeleteWorkspace(e: React.FormEvent) {
    e.preventDefault();
    if (!activeWs || confirmDelete !== activeWs.slug) return;
    setDeleting(true);
    onError('');
    try {
      await apiFetch(`/api/workspaces/${activeWs.workspace_id}`, {
        method: 'DELETE',
        token,
        onColdResume,
      });
      setConfirmDelete('');
      await onWorkspaceUpdated();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="page-subtitle">Configure workspace status pages, notification channels, and account details.</p>
        </div>
      </div>

      <div className="two-col-grid">
        <div className="card">
          <div className="card-header">
            <h3>Account Profile</h3>
          </div>
          <div className="stack-kv">
            <div>
              <span className="muted-text">Signed-in Email</span>
              <div><strong>{userEmail || '—'}</strong></div>
            </div>
            <div>
              <span className="muted-text">Active Workspace</span>
              <div><strong>{activeWs ? `${activeWs.name} (${activeWs.role})` : 'None selected'}</strong></div>
            </div>
            {activeWs && (
              <div>
                <span className="muted-text">Workspace ID (for Android Responder)</span>
                <div><code>{activeWs.workspace_id}</code></div>
              </div>
            )}
          </div>
        </div>

        {activeWs && (
          <div className="card">
            <div className="card-header">
              <h3>Public Status Page</h3>
              {statusPageEnabled && (
                <Link to={`/status/${activeWs.slug}`} className="view-all-link">
                  Open /status/{activeWs.slug} &rarr;
                </Link>
              )}
            </div>
            <p className="muted-text">
              Publish service uptime, active incidents, and maintenance windows at <code>/status/{activeWs.slug}</code>.
            </p>
            <div className="row" style={{ marginTop: 12 }}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={statusPageEnabled}
                  disabled={savingStatus || (activeWs.role !== 'owner' && activeWs.role !== 'admin')}
                  onChange={(e) => handleSaveStatusPage(e.target.checked)}
                />
                <span>Enable public status page</span>
              </label>
            </div>
            {statusSavedMsg && <p className="ok-text">{statusSavedMsg}</p>}
          </div>
        )}
      </div>

      {activeWs && (
        <div className="card">
          <div className="card-header">
            <h3>Notification Channel Preferences ({activeWs.name})</h3>
          </div>
          <div className="row" style={{ gap: 24 }}>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={prefs.ws_enabled}
                disabled={savingPrefs}
                onChange={(e) => handleSavePrefs({ ...prefs, ws_enabled: e.target.checked })}
              />
              <span>WebSocket Realtime Alerts</span>
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={prefs.email_enabled}
                disabled={savingPrefs}
                onChange={(e) => handleSavePrefs({ ...prefs, email_enabled: e.target.checked })}
              />
              <span>Email Notifications (SES)</span>
            </label>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={prefs.push_enabled}
                disabled={savingPrefs}
                onChange={(e) => handleSavePrefs({ ...prefs, push_enabled: e.target.checked })}
              />
              <span>Mobile Push Notifications (FCM)</span>
            </label>
          </div>
          {prefsMsg && <p className="ok-text">{prefsMsg}</p>}
        </div>
      )}

      {activeWs && activeWs.role === 'owner' && (
        <div className="card danger-card">
          <div className="card-header">
            <h3>Danger Zone — Delete Workspace</h3>
          </div>
          <p className="muted-text">
            Permanently deletes workspace <strong>{activeWs.name}</strong> and its monitors, incidents, and reports. Type{' '}
            <code>{activeWs.slug}</code> to confirm.
          </p>
          <form onSubmit={handleDeleteWorkspace} className="row" style={{ marginTop: 12 }}>
            <input
              placeholder={activeWs.slug}
              value={confirmDelete}
              onChange={(e) => setConfirmDelete(e.target.value)}
            />
            <button type="submit" className="danger" disabled={deleting || confirmDelete !== activeWs.slug}>
              {deleting ? 'Deleting...' : 'Delete Workspace'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
