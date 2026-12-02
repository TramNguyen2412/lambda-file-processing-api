import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import type { NotificationSummary } from '../types';
import { formatDateTime, formatRelativeTime } from '../utils/format';
import { TableSkeleton } from './Skeleton';
import { getNotifVisual } from './Toast';

const WS_BASE_URL = (
  import.meta.env.VITE_WS_URL || 'wss://xxwle5tem9.execute-api.ap-southeast-2.amazonaws.com/dev'
).replace(/\/$/, '');

export function NotificationCenter({
  workspaceId,
  token,
  onColdResume,
  onOpenNotification,
}: {
  workspaceId: string;
  token: string;
  onColdResume: (v: boolean) => void;
  onOpenNotification?: (n: NotificationSummary) => void;
}) {
  const queryClient = useQueryClient();
  const [wsConnected, setWsConnected] = useState(false);
  const [page, setPage] = useState(1);
  const wsRef = useRef<WebSocket | null>(null);
  const pageSize = 10;

  const notifQ = useQuery({
    queryKey: ['notifications'],
    queryFn: async () => {
      const res = await apiFetch<{ notifications: NotificationSummary[] }>('/api/notifications', { token, onColdResume });
      return res.notifications;
    },
    enabled: Boolean(token),
  });

  const prefsQ = useQuery({
    queryKey: ['notif-prefs', workspaceId],
    queryFn: async () => {
      const res = await apiFetch<{ preferences: { ws_enabled: boolean; email_enabled: boolean; push_enabled: boolean } }>(
        `/api/workspaces/${workspaceId}/notification-preferences`,
        { token, onColdResume },
      );
      return res.preferences;
    },
    enabled: Boolean(workspaceId && token),
  });

  const markReadMut = useMutation({
    mutationFn: async (id: string) => {
      await apiFetch(`/api/notifications/${id}/read`, { method: 'POST', token, onColdResume });
      return id;
    },
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: ['notifications'] });
      const prev = queryClient.getQueryData<NotificationSummary[]>(['notifications']);
      const now = new Date().toISOString();
      queryClient.setQueryData<NotificationSummary[]>(['notifications'], (old) =>
        (old || []).map((n) => (n.notification_id === id ? { ...n, read_at: now } : n)),
      );
      return { prev };
    },
    onError: (_err, _id, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['notifications'], ctx.prev);
    },
  });

  const markAllReadMut = useMutation({
    mutationFn: async () => {
      await apiFetch('/api/notifications/read-all', { method: 'POST', token, onColdResume });
    },
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: ['notifications'] });
      const prev = queryClient.getQueryData<NotificationSummary[]>(['notifications']);
      const now = new Date().toISOString();
      queryClient.setQueryData<NotificationSummary[]>(['notifications'], (old) =>
        (old || []).map((n) => (n.read_at ? n : { ...n, read_at: now })),
      );
      return { prev };
    },
    onError: (_err, _v, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['notifications'], ctx.prev);
    },
  });

  useEffect(() => {
    if (!WS_BASE_URL || !token) return;
    let closed = false;
    apiFetch<{ ticketId: string }>('/api/ws/ticket', { method: 'POST', token, onColdResume })
      .then(({ ticketId }) => {
        if (closed) return;
        const ws = new WebSocket(`${WS_BASE_URL}?ticket=${encodeURIComponent(ticketId)}`);
        wsRef.current = ws;
        ws.onopen = () => setWsConnected(true);
        ws.onmessage = () => {
          queryClient.invalidateQueries({ queryKey: ['notifications'] });
        };
        ws.onclose = () => setWsConnected(false);
      })
      .catch(() => setWsConnected(false));

    return () => {
      closed = true;
      wsRef.current?.close();
    };
  }, [token]);

  const prefs = prefsQ.data || { ws_enabled: true, email_enabled: true, push_enabled: true };

  async function togglePref(key: keyof typeof prefs) {
    const next = { ...prefs, [key]: !prefs[key] };
    queryClient.setQueryData(['notif-prefs', workspaceId], next);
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

  const notifications = notifQ.data || [];
  const unreadCount = notifications.filter((n) => !n.read_at).length;
  const totalPages = Math.max(1, Math.ceil(notifications.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedNotifs = notifications.slice((safePage - 1) * pageSize, safePage * pageSize);

  return (
    <div className="card">
      <div className="row between" style={{ marginBottom: 10 }}>
        <h3 style={{ margin: 0 }}>
          Notification Center <span className="badge">{unreadCount} unread</span>
        </h3>
        <div className="row" style={{ fontSize: 13 }}>
          <button type="button" className="secondary" disabled={unreadCount === 0} onClick={() => markAllReadMut.mutate()}>
            Mark All Read
          </button>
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
      {notifQ.isLoading ? (
        <TableSkeleton rows={5} />
      ) : notifications.length === 0 ? (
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
            {pagedNotifs.map((n) => {
              const visual = getNotifVisual(n.type, n.title);
              return (
                <tr
                  key={n.notification_id}
                  className="notif-row-clickable"
                  style={{ opacity: n.read_at ? 0.65 : 1 }}
                  onClick={() => {
                    if (!n.read_at) markReadMut.mutate(n.notification_id);
                    onOpenNotification?.(n);
                  }}
                >
                  <td>
                    <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
                      {!n.read_at && <span className="unread-dot" aria-label="Unread" />}
                      <span className={`notif-tag notif-tag-${visual.tone}`}>{visual.label}</span>
                      <span style={{ fontWeight: n.read_at ? 500 : 700 }}>{n.title}</span>
                    </div>
                  </td>
                  <td>{n.body}</td>
                  <td title={formatDateTime(n.created_at)}>{formatRelativeTime(n.created_at)}</td>
                  <td>
                    {!n.read_at && (
                      <button
                        type="button"
                        className="secondary btn-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          markReadMut.mutate(n.notification_id);
                        }}
                      >
                        Mark Read
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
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
  );
}
