import React, { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../api/client';

interface NotificationItem {
  notification_id: string;
  type: string;
  title: string;
  body: string;
  read_at: string | null;
  created_at: string;
}

const WS_BASE_URL = (
  import.meta.env.VITE_WS_URL || 'wss://xxwle5tem9.execute-api.ap-southeast-2.amazonaws.com/dev'
).replace(/\/$/, '');

export function NotificationCenter({
  workspaceId,
  token,
  onColdResume,
}: {
  workspaceId: string;
  token: string;
  onColdResume: (v: boolean) => void;
}) {
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [prefs, setPrefs] = useState({ ws_enabled: true, email_enabled: true, push_enabled: true });
  const wsRef = useRef<WebSocket | null>(null);

  async function fetchNotifications() {
    const res = await apiFetch<{ notifications: NotificationItem[] }>('/api/notifications', { token, onColdResume });
    setNotifications(res.notifications);
  }

  async function fetchPrefs() {
    if (!workspaceId) return;
    const res = await apiFetch<{ preferences: typeof prefs }>(`/api/workspaces/${workspaceId}/notification-preferences`, {
      token,
      onColdResume,
    });
    setPrefs(res.preferences);
  }

  async function connectWebSocket() {
    if (!WS_BASE_URL || !token) return;
    try {
      const { ticketId } = await apiFetch<{ ticketId: string }>('/api/ws/ticket', {
        method: 'POST',
        token,
        onColdResume,
      });
      const ws = new WebSocket(`${WS_BASE_URL}?ticket=${encodeURIComponent(ticketId)}`);
      wsRef.current = ws;
      ws.onopen = () => {
        setWsConnected(true);
        // Catch-up via REST on reconnect
        fetchNotifications().catch(() => {});
      };
      ws.onmessage = (ev) => {
        try {
          const item = JSON.parse(ev.data) as NotificationItem;
          setNotifications((prev) => [
            { ...item, read_at: null, created_at: new Date().toISOString() },
            ...prev.filter((p) => p.notification_id !== item.notification_id),
          ]);
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = () => setWsConnected(false);
    } catch {
      setWsConnected(false);
    }
  }

  useEffect(() => {
    fetchNotifications().catch(() => {});
    connectWebSocket();
    return () => {
      wsRef.current?.close();
    };
  }, [token]);

  useEffect(() => {
    fetchPrefs().catch(() => {});
  }, [workspaceId]);

  async function markRead(id: string) {
    await apiFetch(`/api/notifications/${id}/read`, { method: 'POST', token, onColdResume });
    setNotifications((prev) => prev.map((n) => (n.notification_id === id ? { ...n, read_at: new Date().toISOString() } : n)));
  }

  async function togglePref(key: keyof typeof prefs) {
    const next = { ...prefs, [key]: !prefs[key] };
    setPrefs(next);
    await apiFetch(`/api/workspaces/${workspaceId}/notification-preferences`, {
      method: 'PUT',
      token,
      onColdResume,
      body: JSON.stringify({
        wsEnabled: next.ws_enabled,
        emailEnabled: next.email_enabled,
        pushEnabled: next.push_enabled,
      }),
    });
  }

  const unreadCount = notifications.filter((n) => !n.read_at).length;

  return (
    <div className="card">
      <div className="row between" style={{ marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>
          Notification Center <span className="badge">{unreadCount} unread</span>
        </h3>
        <div className="row" style={{ fontSize: 13 }}>
          <span className="badge">WS: {wsConnected ? 'Live' : WS_BASE_URL ? 'Disconnected' : 'Local'}</span>
          <label className="row" style={{ gap: 4 }}>
            <input type="checkbox" checked={prefs.ws_enabled} onChange={() => togglePref('ws_enabled')} /> WS
          </label>
          <label className="row" style={{ gap: 4 }}>
            <input type="checkbox" checked={prefs.email_enabled} onChange={() => togglePref('email_enabled')} /> Email
          </label>
          <label className="row" style={{ gap: 4 }}>
            <input type="checkbox" checked={prefs.push_enabled} onChange={() => togglePref('push_enabled')} /> Push
          </label>
        </div>
      </div>
      {notifications.length === 0 ? (
        <span style={{ color: 'var(--muted)', fontSize: 13 }}>No notifications yet.</span>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Title</th>
              <th>Message</th>
              <th>Time</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {notifications.slice(0, 10).map((n) => (
              <tr key={n.notification_id} style={{ opacity: n.read_at ? 0.6 : 1 }}>
                <td>{n.title}</td>
                <td>{n.body}</td>
                <td>{new Date(n.created_at).toLocaleString()}</td>
                <td>
                  {!n.read_at && (
                    <button type="button" className="secondary" onClick={() => markRead(n.notification_id)}>
                      Mark Read
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
