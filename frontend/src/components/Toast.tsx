import React, { useEffect, useRef, useState } from 'react';
import type { NotificationSummary } from '../types';

export interface ToastItem {
  id: string;
  type: string;
  title: string;
  body: string;
  tone: 'danger' | 'warning' | 'success' | 'info';
  notification?: NotificationSummary;
}

export function getNotifVisual(type: string, title = ''): { label: string; tone: ToastItem['tone'] } {
  const upper = type.toUpperCase();
  if (upper === 'INCIDENT_RESOLVED') return { label: 'RESOLVED', tone: 'success' };
  if (upper === 'INCIDENT_ESCALATED') return { label: 'ESCALATED', tone: 'danger' };
  if (upper === 'INCIDENT_CREATED') return { label: 'INCIDENT', tone: 'danger' };
  if (upper === 'INCIDENT_ASSIGNED') return { label: 'ASSIGNED', tone: 'warning' };
  if (upper === 'INCIDENT_MENTIONED') return { label: 'MENTION', tone: 'warning' };
  if (upper === 'MONITOR_STATUS_CHANGED') {
    const isUp = title.toLowerCase().includes('up');
    return { label: 'MONITOR', tone: isUp ? 'success' : 'warning' };
  }
  if (upper === 'REPORT_GENERATED') return { label: 'REPORT', tone: 'info' };
  if (upper === 'ERROR') return { label: 'ERROR', tone: 'danger' };
  return { label: 'INFO', tone: 'info' };
}

function SingleToast({
  toast,
  onDismiss,
  onClick,
}: {
  toast: ToastItem;
  onDismiss: (id: string) => void;
  onClick?: (toast: ToastItem) => void;
}) {
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef(8000);
  const startedAtRef = useRef<number>(Date.now());

  useEffect(() => {
    if (paused) return;
    startedAtRef.current = Date.now();
    const timer = window.setTimeout(() => onDismiss(toast.id), remainingRef.current);
    return () => {
      window.clearTimeout(timer);
      remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    };
  }, [paused, toast.id, onDismiss]);

  return (
    <div
      className={`toast-card toast-${toast.tone} ${onClick ? 'toast-clickable' : ''}`}
      role="status"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onClick={() => {
        if (onClick) {
          onClick(toast);
          onDismiss(toast.id);
        }
      }}
    >
      <span className={`notif-tag notif-tag-${toast.tone}`}>
        {getNotifVisual(toast.type, toast.title).label}
      </span>
      <div className="toast-content">
        <div className="toast-title">{toast.title}</div>
        <div className="toast-body">{toast.body}</div>
      </div>
      <button
        type="button"
        className="toast-close"
        aria-label="Close notification"
        onClick={(e) => {
          e.stopPropagation();
          onDismiss(toast.id);
        }}
      >
        ×
      </button>
    </div>
  );
}

export function ToastContainer({
  toasts,
  onDismiss,
  onSelect,
}: {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
  onSelect: (toast: ToastItem) => void;
}) {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack" aria-live="polite" aria-atomic="false">
      {toasts.map((t) => (
        <SingleToast key={t.id} toast={t} onDismiss={onDismiss} onClick={t.notification ? onSelect : undefined} />
      ))}
    </div>
  );
}
