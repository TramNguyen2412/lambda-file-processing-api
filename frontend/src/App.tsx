import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { NavLink, Route, Routes, useNavigate, useSearchParams } from 'react-router-dom';
import { apiFetch } from './api/client';
import { confirmSignUp, isCognitoConfigured, refreshSessionToken, signIn, signOut, signUp } from './auth/cognito';
import { Sparkline } from './components/DashboardCharts';
import { ToastContainer, getNotifVisual, type ToastItem } from './components/Toast';
import { formatRelativeTime } from './utils/format';
import {
  IconBell,
  IconDashboard,
  IconIncidents,
  IconMenu,
  IconMonitors,
  IconReports,
  IconSearch,
  IconSettings,
  IconWorkspaces,
  ShmShieldLogo,
} from './components/Icons';
import { IncidentPanel } from './components/IncidentPanel';
import { MonitoringPanel } from './components/MonitoringPanel';
import { NotificationCenter } from './components/NotificationCenter';
import { ReportsPanel } from './components/ReportsPanel';
import { AuthPage } from './pages/AuthPage';
import { DashboardPage } from './pages/DashboardPage';
import { PublicStatusPage } from './pages/PublicStatusPage';
import { SettingsPage } from './pages/SettingsPage';
import { WorkspacesPage } from './pages/WorkspacesPage';
import type {
  CheckResultSummary,
  IncidentSummary,
  Invitation,
  Member,
  MonitorSummary,
  NotificationSummary,
  ReportMetricsSummary,
  Workspace,
} from './types';

function AcceptInvitePage({ token, onColdResume }: { token: string | null; onColdResume: (v: boolean) => void }) {
  const [searchParams] = useSearchParams();
  const [inviteToken, setInviteToken] = useState(searchParams.get('token') || '');
  const [statusMsg, setStatusMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');

  async function handleAccept(e: React.FormEvent) {
    e.preventDefault();
    setErrMsg('');
    setStatusMsg('');
    try {
      const res = await apiFetch<{ accepted: boolean; workspaceId: string; role: string }>('/api/invitations/accept', {
        method: 'POST',
        token,
        onColdResume,
        body: JSON.stringify({ token: inviteToken }),
      });
      setStatusMsg(`Joined workspace ${res.workspaceId} as ${res.role}.`);
    } catch (err) {
      setErrMsg((err as Error).message);
    }
  }

  return (
    <div className="card">
      <div className="card-header">
        <h3>Accept Workspace Invitation</h3>
      </div>
      {!token && <p className="banner">Please sign in first with the invited email address to accept.</p>}
      <form onSubmit={handleAccept} className="row">
        <input
          placeholder="Invitation token"
          value={inviteToken}
          onChange={(e) => setInviteToken(e.target.value)}
          style={{ minWidth: 320 }}
          required
        />
        <button type="submit" disabled={!token}>
          Accept Invitation
        </button>
      </form>
      {statusMsg && <p className="ok-text">{statusMsg}</p>}
      {errMsg && <div className="banner error-banner" style={{ marginTop: 12 }}>{errMsg}</div>}
    </div>
  );
}

export default function App() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [jwt, setJwt] = useState<string | null>(() => localStorage.getItem('shm_jwt'));
  const [userEmail, setUserEmail] = useState<string>(() => localStorage.getItem('shm_email') || '');
  const [authMode, setAuthMode] = useState<'login' | 'signup' | 'confirm'>('login');
  const [emailInput, setEmailInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [codeInput, setCodeInput] = useState('');
  const [authLoading, setAuthLoading] = useState(false);

  const [coldResuming, setColdResuming] = useState(false);
  const [error, setError] = useState('');
  const [infoMsg, setInfoMsg] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWsId, setActiveWsId] = useState<string>('');
  const [newWsName, setNewWsName] = useState('');
  const [newWsSlug, setNewWsSlug] = useState('');
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<'responder' | 'viewer' | 'admin'>('responder');

  const [monitors, setMonitors] = useState<MonitorSummary[]>([]);
  const [incidents, setIncidents] = useState<IncidentSummary[]>([]);
  const [checks, setChecks] = useState<CheckResultSummary[]>([]);
  const [metrics, setMetrics] = useState<ReportMetricsSummary | null>(null);
  const [notifications, setNotifications] = useState<NotificationSummary[]>([]);
  const [overviewDays, setOverviewDays] = useState<number>(7);
  const [dashLoading, setDashLoading] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [bellOpen, setBellOpen] = useState(false);
  const seenWsEventIdsRef = useRef<Set<string>>(new Set());
  const bellRef = useRef<HTMLDivElement | null>(null);

  const pushToast = useCallback((toast: ToastItem) => {
    setToasts((prev) => [toast, ...prev.filter((t) => t.id !== toast.id)].slice(0, 3));
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const notifPrefsQ = useQuery({
    queryKey: ['notif-prefs', activeWsId],
    queryFn: async () => {
      const res = await apiFetch<{ preferences: { ws_enabled: boolean; email_enabled: boolean; push_enabled: boolean } }>(
        `/api/workspaces/${activeWsId}/notification-preferences`,
        { token: jwt },
      );
      return res.preferences;
    },
    enabled: Boolean(jwt && activeWsId),
  });

  useEffect(() => {
    if (!bellOpen) return;
    function handleOutside(e: MouseEvent) {
      if (bellRef.current && !bellRef.current.contains(e.target as Node)) {
        setBellOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [bellOpen]);

  const handleOpenNotification = useCallback(
    (n: NotificationSummary) => {
      setBellOpen(false);
      if (!n.read_at && jwt) {
        const now = new Date().toISOString();
        setNotifications((prev) => prev.map((x) => (x.notification_id === n.notification_id ? { ...x, read_at: now } : x)));
        queryClient.setQueryData<NotificationSummary[]>(['notifications'], (old) =>
          (old || []).map((x) => (x.notification_id === n.notification_id ? { ...x, read_at: now } : x)),
        );
        apiFetch(`/api/notifications/${n.notification_id}/read`, { method: 'POST', token: jwt }).catch(() => {});
      }
      const targetWs = n.workspace_id || (n.metadata?.workspaceId as string | undefined);
      if (targetWs && targetWs !== activeWsId && workspaces.some((w) => w.workspace_id === targetWs)) {
        setActiveWsId(targetWs);
      }
      const upper = (n.type || '').toUpperCase();
      if (
        upper === 'INCIDENT_CREATED' ||
        upper === 'INCIDENT_ASSIGNED' ||
        upper === 'INCIDENT_MENTIONED' ||
        upper === 'INCIDENT_ESCALATED' ||
        upper === 'INCIDENT_RESOLVED'
      ) {
        const incId = n.metadata?.incidentId;
        navigate(incId ? `/incidents?incidentId=${encodeURIComponent(String(incId))}` : '/incidents');
        return;
      }
      if (upper === 'MONITOR_STATUS_CHANGED') {
        const monId = n.metadata?.monitorId;
        navigate(monId ? `/monitors?monitorId=${encodeURIComponent(String(monId))}` : '/monitors');
        return;
      }
      if (upper === 'REPORT_GENERATED') {
        navigate('/reports');
        return;
      }
      navigate('/notifications');
    },
    [jwt, activeWsId, workspaces, queryClient, navigate],
  );

  const activeWs = workspaces.find((w) => w.workspace_id === activeWsId) || null;
  const openIncidentCount = incidents.filter((i) => i.status !== 'resolved').length;
  const unreadNotifCount = notifications.filter((n) => !n.read_at).length;

  async function loadWorkspaces(tokenToUse = jwt) {
    if (!tokenToUse) return;
    const res = await apiFetch<{ workspaces: Workspace[] }>('/api/workspaces', {
      token: tokenToUse,
      onColdResume: setColdResuming,
    });
    setWorkspaces(res.workspaces);
    if (res.workspaces.length === 0) {
      setActiveWsId('');
    } else if (!activeWsId || !res.workspaces.some((w) => w.workspace_id === activeWsId)) {
      setActiveWsId(res.workspaces[0].workspace_id);
    }
  }

  async function loadWorkspaceDetails(wsId: string, role?: string) {
    if (!jwt || !wsId) return;
    const [mRes, iRes] = await Promise.all([
      apiFetch<{ members: Member[] }>(`/api/workspaces/${wsId}/members`, { token: jwt, onColdResume: setColdResuming }),
      role === 'owner' || role === 'admin'
        ? apiFetch<{ invitations: Invitation[] }>(`/api/workspaces/${wsId}/invitations`, {
            token: jwt,
            onColdResume: setColdResuming,
          })
        : Promise.resolve({ invitations: [] as Invitation[] }),
    ]);
    setMembers(mRes.members);
    setInvitations(iRes.invitations);
  }

  function prefetchWorkspaceTabs(wsId: string) {
    if (!jwt || !wsId) return;
    queryClient.prefetchQuery({
      queryKey: ['services', wsId],
      queryFn: async () => (await apiFetch<{ services: unknown[] }>(`/api/workspaces/${wsId}/services`, { token: jwt })).services,
    });
    queryClient.prefetchQuery({
      queryKey: ['monitors', wsId],
      queryFn: async () => (await apiFetch<{ monitors: MonitorSummary[] }>(`/api/workspaces/${wsId}/monitors`, { token: jwt })).monitors,
    });
    queryClient.prefetchQuery({
      queryKey: ['incidents', wsId, '', ''],
      queryFn: async () => (await apiFetch<{ incidents: IncidentSummary[] }>(`/api/workspaces/${wsId}/incidents?`, { token: jwt })).incidents,
    });
    queryClient.prefetchQuery({
      queryKey: ['reports', wsId],
      queryFn: async () => (await apiFetch<{ reports: unknown[] }>(`/api/workspaces/${wsId}/reports`, { token: jwt })).reports,
    });
  }

  async function loadDashboardTelemetry(wsId: string, days: number) {
    if (!jwt || !wsId) return;
    setDashLoading(true);
    try {
      const [monRes, incRes, metRes, notifRes] = await Promise.all([
        apiFetch<{ monitors: MonitorSummary[] }>(`/api/workspaces/${wsId}/monitors`, { token: jwt, onColdResume: setColdResuming }),
        apiFetch<{ incidents: IncidentSummary[] }>(`/api/workspaces/${wsId}/incidents`, { token: jwt, onColdResume: setColdResuming }),
        apiFetch<{ metrics: ReportMetricsSummary }>(`/api/workspaces/${wsId}/reports/metrics?periodDays=${days}`, {
          token: jwt,
          onColdResume: setColdResuming,
        }),
        apiFetch<{ notifications: NotificationSummary[] }>('/api/notifications', { token: jwt, onColdResume: setColdResuming }),
      ]);
      setMonitors(monRes.monitors || []);
      setIncidents(incRes.incidents || []);
      setMetrics(metRes.metrics || null);
      setNotifications(notifRes.notifications || []);
      queryClient.setQueryData(['monitors', wsId], monRes.monitors || []);
      queryClient.setQueryData(['incidents', wsId, '', ''], incRes.incidents || []);
      queryClient.setQueryData(['notifications'], notifRes.notifications || []);

      const firstMonitor = (monRes.monitors || [])[0];
      if (firstMonitor) {
        const chkRes = await apiFetch<{ checks: CheckResultSummary[] }>(
          `/api/workspaces/${wsId}/monitors/${firstMonitor.monitor_id}/checks`,
          { token: jwt, onColdResume: setColdResuming },
        );
        setChecks(chkRes.checks || []);
      } else {
        setChecks([]);
      }
    } finally {
      setDashLoading(false);
    }
  }

  useEffect(() => {
    if (!jwt) return;
    loadWorkspaces(jwt).catch(async (e) => {
      const msg = (e as Error).message || '';
      if (msg.includes('401')) {
        const refreshed = await refreshSessionToken();
        if (refreshed && refreshed !== jwt) {
          localStorage.setItem('shm_jwt', refreshed);
          setJwt(refreshed);
          return;
        }
        localStorage.removeItem('shm_jwt');
        setJwt(null);
        setError('Session expired. Please sign in again.');
        return;
      }
      setError(msg);
    });
  }, [jwt]);

  useEffect(() => {
    if (activeWs) {
      loadWorkspaceDetails(activeWs.workspace_id, activeWs.role).catch((e) => setError((e as Error).message));
      loadDashboardTelemetry(activeWs.workspace_id, overviewDays).catch((e) => setError((e as Error).message));
      prefetchWorkspaceTabs(activeWs.workspace_id);
    } else {
      setMembers([]);
      setInvitations([]);
      setMonitors([]);
      setIncidents([]);
      setChecks([]);
      setMetrics(null);
    }
  }, [activeWsId, overviewDays]);

  useEffect(() => {
    if (!jwt) return;
    const wsBase = (
      import.meta.env.VITE_WS_URL || 'wss://xxwle5tem9.execute-api.ap-southeast-2.amazonaws.com/dev'
    ).replace(/\/$/, '');
    let ws: WebSocket | null = null;
    let closed = false;

    apiFetch<{ ticketId: string }>('/api/ws/ticket', { method: 'POST', token: jwt })
      .then(({ ticketId }) => {
        if (closed) return;
        ws = new WebSocket(`${wsBase}?ticket=${encodeURIComponent(ticketId)}`);
        ws.onmessage = (ev) => {
          try {
            const raw = JSON.parse(ev.data) as Record<string, unknown>;
            const notifId = (raw.notification_id || raw.notificationId) as string | undefined;
            if (!notifId) return;
            const wsId = (raw.workspace_id || raw.workspaceId) as string | undefined;
            const item: NotificationSummary = {
              notification_id: notifId,
              workspace_id: wsId,
              type: String(raw.type || ''),
              title: String(raw.title || ''),
              body: String(raw.body || ''),
              metadata: (raw.metadata as NotificationSummary['metadata']) || null,
              read_at: (raw.read_at as string | null) ?? null,
              created_at: (raw.created_at as string) || new Date().toISOString(),
            };
            const dedupKey = String((item.metadata?.eventId as string | undefined) || item.notification_id);
            const isNewEvent = !seenWsEventIdsRef.current.has(dedupKey);
            seenWsEventIdsRef.current.add(dedupKey);

            setNotifications((prev) =>
              prev.some((n) => n.notification_id === item.notification_id) ? prev : [item, ...prev],
            );
            queryClient.invalidateQueries({ queryKey: ['notifications'] });

            const targetWsId = wsId || activeWsId;
            const cachedPrefs = targetWsId
              ? queryClient.getQueryData<{ ws_enabled: boolean }>(['notif-prefs', targetWsId])
              : notifPrefsQ.data;
            const wsAllowed = cachedPrefs ? cachedPrefs.ws_enabled : notifPrefsQ.data?.ws_enabled ?? true;
            if (isNewEvent && wsAllowed) {
              const visual = getNotifVisual(item.type, item.title);
              pushToast({
                id: dedupKey,
                type: item.type,
                title: item.title,
                body: item.body,
                tone: visual.tone,
                notification: item,
              });
            }

            if (activeWsId) {
              queryClient.invalidateQueries({ queryKey: ['incidents', activeWsId] });
              queryClient.invalidateQueries({ queryKey: ['monitors', activeWsId] });
              queryClient.invalidateQueries({ queryKey: ['report-metrics', activeWsId] });
              loadDashboardTelemetry(activeWsId, overviewDays).catch(() => {});
            }
          } catch {
            // ignore malformed ws frame
          }
        };
      })
      .catch(() => {});

    return () => {
      closed = true;
      ws?.close();
    };
  }, [jwt, activeWsId]);

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setInfoMsg('');
    setAuthLoading(true);
    try {
      if (authMode === 'signup') {
        await signUp(emailInput.trim().toLowerCase(), passwordInput, nameInput.trim());
        setAuthMode('confirm');
        setInfoMsg('Verification code sent to your email.');
      } else if (authMode === 'confirm') {
        await confirmSignUp(emailInput.trim().toLowerCase(), codeInput.trim());
        setAuthMode('login');
        setInfoMsg('Account confirmed. You can now sign in.');
      } else {
        const token = await signIn(emailInput.trim().toLowerCase(), passwordInput);
        localStorage.setItem('shm_jwt', token);
        localStorage.setItem('shm_email', emailInput.trim().toLowerCase());
        setUserEmail(emailInput.trim().toLowerCase());
        setJwt(token);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setAuthLoading(false);
    }
  }

  function handleLogout() {
    signOut(userEmail);
    localStorage.removeItem('shm_jwt');
    localStorage.removeItem('shm_email');
    setJwt(null);
    setWorkspaces([]);
    setActiveWsId('');
    setError('');
    setInfoMsg('');
  }

  async function handleCreateWorkspace(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    try {
      const res = await apiFetch<{ workspace: Workspace }>('/api/workspaces', {
        method: 'POST',
        token: jwt,
        onColdResume: setColdResuming,
        body: JSON.stringify({ name: newWsName, slug: newWsSlug }),
      });
      setNewWsName('');
      setNewWsSlug('');
      setWorkspaces((prev) => [...prev, res.workspace]);
      setActiveWsId(res.workspace.workspace_id);
      setInfoMsg(`Workspace "${res.workspace.name}" created.`);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!activeWs) return;
    setError('');
    try {
      await apiFetch(`/api/workspaces/${activeWs.workspace_id}/invite`, {
        method: 'POST',
        token: jwt,
        onColdResume: setColdResuming,
        body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
      });
      setInviteEmail('');
      setInfoMsg('Invitation sent.');
      await loadWorkspaceDetails(activeWs.workspace_id, activeWs.role);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleRoleChange(userId: string, role: string) {
    if (!activeWs) return;
    setError('');
    try {
      await apiFetch(`/api/workspaces/${activeWs.workspace_id}/members/${userId}`, {
        method: 'PATCH',
        token: jwt,
        onColdResume: setColdResuming,
        body: JSON.stringify({ role }),
      });
      await loadWorkspaceDetails(activeWs.workspace_id, activeWs.role);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleRemoveMember(userId: string, email: string) {
    if (!activeWs) return;
    if (!window.confirm(`Remove member "${email}" from workspace "${activeWs.name}"? Their Cognito account will remain intact.`)) {
      return;
    }
    setError('');
    try {
      await apiFetch(`/api/workspaces/${activeWs.workspace_id}/members/${userId}`, {
        method: 'DELETE',
        token: jwt,
        onColdResume: setColdResuming,
      });
      setInfoMsg(`Removed ${email} from workspace.`);
      await loadWorkspaceDetails(activeWs.workspace_id, activeWs.role);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleCancelInvite(invitationId: string, email: string) {
    if (!activeWs) return;
    if (!window.confirm(`Cancel pending invitation for "${email}"?`)) return;
    setError('');
    try {
      await apiFetch(`/api/workspaces/${activeWs.workspace_id}/invitations/${invitationId}`, {
        method: 'DELETE',
        token: jwt,
        onColdResume: setColdResuming,
      });
      setInfoMsg(`Cancelled invitation for ${email}.`);
      await loadWorkspaceDetails(activeWs.workspace_id, activeWs.role);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function handleTransferOwnership(newOwnerId: string) {
    if (!activeWs) return;
    setError('');
    try {
      await apiFetch(`/api/workspaces/${activeWs.workspace_id}/transfer-ownership`, {
        method: 'POST',
        token: jwt,
        onColdResume: setColdResuming,
        body: JSON.stringify({ newOwnerId }),
      });
      await loadWorkspaces(jwt);
      await loadWorkspaceDetails(activeWs.workspace_id, 'admin');
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const initials = (userEmail || 'U').slice(0, 2).toUpperCase();
  const hasDownMonitors = monitors.some((m) => m.health_state === 'down');
  const systemHealthy = openIncidentCount === 0 && !hasDownMonitors;

  return (
    <Routes>
      <Route path="/status/:slug" element={<PublicStatusPage />} />
      <Route
        path="*"
        element={
          !jwt ? (
            <AuthPage
              authMode={authMode}
              setAuthMode={setAuthMode}
              emailInput={emailInput}
              setEmailInput={setEmailInput}
              passwordInput={passwordInput}
              setPasswordInput={setPasswordInput}
              nameInput={nameInput}
              setNameInput={setNameInput}
              codeInput={codeInput}
              setCodeInput={setCodeInput}
              isCognitoConfigured={isCognitoConfigured}
              loading={authLoading}
              error={error}
              infoMsg={infoMsg}
              onSubmit={handleAuthSubmit}
            />
          ) : (
            <div className="app-layout">
              <div
                className={`sidebar-backdrop ${sidebarOpen ? 'open' : ''}`}
                onClick={() => setSidebarOpen(false)}
              />
              <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
                <div className="sidebar-brand">
                  <ShmShieldLogo size={30} />
                  <div>
                    <div className="sidebar-brand-title">SHM</div>
                    <div className="sidebar-brand-sub">Service Health &amp; Incident</div>
                  </div>
                </div>

                <nav className="sidebar-nav" aria-label="Main navigation">
                  <NavLink to="/" end className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`} onClick={() => setSidebarOpen(false)}>
                    <IconDashboard />
                    <span>Dashboard</span>
                  </NavLink>
                  <NavLink to="/workspaces" className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`} onClick={() => setSidebarOpen(false)}>
                    <IconWorkspaces />
                    <span>Workspaces</span>
                  </NavLink>
                  <NavLink to="/monitors" className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`} onMouseEnter={() => activeWsId && prefetchWorkspaceTabs(activeWsId)} onClick={() => setSidebarOpen(false)}>
                    <IconMonitors />
                    <span>Monitors</span>
                  </NavLink>
                  <NavLink to="/incidents" className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`} onMouseEnter={() => activeWsId && prefetchWorkspaceTabs(activeWsId)} onClick={() => setSidebarOpen(false)}>
                    <IconIncidents />
                    <span>Incidents</span>
                    {openIncidentCount > 0 && <span className="nav-badge">{openIncidentCount}</span>}
                  </NavLink>
                  <NavLink to="/reports" className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`} onMouseEnter={() => activeWsId && prefetchWorkspaceTabs(activeWsId)} onClick={() => setSidebarOpen(false)}>
                    <IconReports />
                    <span>Reports</span>
                  </NavLink>
                  <NavLink to="/notifications" className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`} onClick={() => setSidebarOpen(false)}>
                    <IconBell />
                    <span>Notifications</span>
                    {unreadNotifCount > 0 && <span className="nav-badge nav-badge-blue">{unreadNotifCount}</span>}
                  </NavLink>
                  <NavLink to="/settings" className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`} onClick={() => setSidebarOpen(false)}>
                    <IconSettings />
                    <span>Settings</span>
                  </NavLink>
                </nav>

                <div className="sidebar-status-card">
                  <div className="sidebar-status-row">
                    <span className="status-dot" style={{ background: systemHealthy ? '#22c55e' : '#f59e0b' }} />
                    <span>System Status</span>
                  </div>
                  <div className="sidebar-status-sub">
                    {systemHealthy
                      ? 'All systems operational'
                      : `${openIncidentCount} open incident(s)`}
                  </div>
                  <Sparkline
                    id="sidebar-health"
                    values={checks.length >= 2 ? checks.slice(0, 8).map((c) => c.response_ms ?? 50) : [20, 28, 22, 30, 24]}
                    color={systemHealthy ? '#22c55e' : '#f59e0b'}
                    height={26}
                  />
                </div>
              </aside>

              <div className="main-area">
                <header className="topbar">
                  <div className="topbar-left">
                    <button
                      type="button"
                      className="mobile-menu-btn"
                      onClick={() => setSidebarOpen(true)}
                      aria-label="Open navigation"
                    >
                      <IconMenu />
                    </button>
                    <div className="search-box">
                      <IconSearch />
                      <input
                        type="search"
                        placeholder="Search monitors, incidents..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="topbar-right">
                    <select
                      aria-label="Active workspace"
                      className="ws-select"
                      value={activeWsId}
                      onChange={(e) => setActiveWsId(e.target.value)}
                    >
                      {workspaces.length === 0 && <option value="">No workspace</option>}
                      {workspaces.map((w) => (
                        <option key={w.workspace_id} value={w.workspace_id}>
                          {w.name} ({w.role})
                        </option>
                      ))}
                    </select>

                    <div className="bell-wrapper" ref={bellRef}>
                      <button
                        type="button"
                        className="icon-bell-btn"
                        onClick={() => setBellOpen((v) => !v)}
                        aria-label="Notifications"
                        aria-expanded={bellOpen}
                      >
                        <IconBell size={17} />
                        {unreadNotifCount > 0 && <span className="bell-count">{unreadNotifCount}</span>}
                      </button>
                      {bellOpen && (
                        <div className="bell-dropdown" role="menu">
                          <div className="row between" style={{ padding: '6px 8px 8px', borderBottom: '1px solid var(--border)', marginBottom: 4 }}>
                            <strong style={{ fontSize: 13 }}>Notifications ({unreadNotifCount} unread)</strong>
                            <button
                              type="button"
                              className="link-btn"
                              style={{ fontSize: 12, padding: 0 }}
                              onClick={() => {
                                setBellOpen(false);
                                navigate('/notifications');
                              }}
                            >
                              View all
                            </button>
                          </div>
                          {notifications.length === 0 ? (
                            <div style={{ padding: 12, fontSize: 13, color: 'var(--muted)' }}>No notifications yet.</div>
                          ) : (
                            notifications.slice(0, 6).map((n) => {
                              const visual = getNotifVisual(n.type, n.title);
                              return (
                                <div
                                  key={n.notification_id}
                                  className="bell-dropdown-item"
                                  style={{ opacity: n.read_at ? 0.65 : 1 }}
                                  onClick={() => handleOpenNotification(n)}
                                >
                                  <span className={`notif-tag notif-tag-${visual.tone}`}>{visual.label}</span>
                                  <div style={{ flex: 1, minWidth: 0 }}>
                                    <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
                                      {!n.read_at && <span className="unread-dot" />}
                                      <span style={{ fontSize: 12.5, fontWeight: n.read_at ? 500 : 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {n.title}
                                      </span>
                                    </div>
                                    <div className="helper-text" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {n.body}
                                    </div>
                                    <div className="helper-text">{formatRelativeTime(n.created_at)}</div>
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>

                    <div className="user-pill">
                      <span className="user-avatar">{initials}</span>
                      <span className="user-email">{userEmail || 'Account'}</span>
                    </div>

                    <button type="button" className="secondary" onClick={handleLogout}>
                      Sign out
                    </button>
                  </div>
                </header>

                <main className="main-content">
                  {coldResuming && (
                    <div className="banner">
                      Database is waking from auto-pause (Aurora Serverless v2). Retrying automatically...
                    </div>
                  )}
                  {error && <div className="banner error-banner">{error}</div>}
                  {infoMsg && <div className="banner success-banner">{infoMsg}</div>}

                  <Routes>
                    <Route
                      path="/"
                      element={
                        <DashboardPage
                          workspaces={workspaces}
                          activeWs={activeWs}
                          monitors={monitors}
                          incidents={incidents}
                          checks={checks}
                          metrics={metrics}
                          days={overviewDays}
                          onDaysChange={setOverviewDays}
                          loading={dashLoading}
                          searchQuery={searchQuery}
                        />
                      }
                    />
                    <Route
                      path="/workspaces"
                      element={
                        <WorkspacesPage
                          workspaces={workspaces}
                          activeWs={activeWs}
                          onSelectWorkspace={setActiveWsId}
                          newWsName={newWsName}
                          setNewWsName={setNewWsName}
                          newWsSlug={newWsSlug}
                          setNewWsSlug={setNewWsSlug}
                          onCreateWorkspace={handleCreateWorkspace}
                          members={members}
                          invitations={invitations}
                          inviteEmail={inviteEmail}
                          setInviteEmail={setInviteEmail}
                          inviteRole={inviteRole}
                          setInviteRole={setInviteRole}
                          onInvite={handleInvite}
                          onRoleChange={handleRoleChange}
                          onTransferOwnership={handleTransferOwnership}
                          onRemoveMember={handleRemoveMember}
                          onCancelInvite={handleCancelInvite}
                        />
                      }
                    />
                    <Route
                      path="/monitors"
                      element={
                        activeWs ? (
                          <MonitoringPanel
                            workspaceId={activeWs.workspace_id}
                            role={activeWs.role}
                            token={jwt}
                            onColdResume={setColdResuming}
                            onError={setError}
                            onNotFound={(msg) =>
                              pushToast({ id: crypto.randomUUID(), type: 'ERROR', title: 'Monitor', body: msg, tone: 'danger' })
                            }
                          />
                        ) : (
                          <div className="card">Select or create a workspace to manage monitors.</div>
                        )
                      }
                    />
                    <Route
                      path="/incidents"
                      element={
                        activeWs ? (
                          <IncidentPanel
                            workspaceId={activeWs.workspace_id}
                            role={activeWs.role}
                            token={jwt}
                            members={members}
                            onColdResume={setColdResuming}
                            onError={setError}
                            onNotFound={(msg) =>
                              pushToast({ id: crypto.randomUUID(), type: 'ERROR', title: 'Incident', body: msg, tone: 'danger' })
                            }
                          />
                        ) : (
                          <div className="card">Select or create a workspace to manage incidents.</div>
                        )
                      }
                    />
                    <Route
                      path="/reports"
                      element={
                        activeWs ? (
                          <ReportsPanel
                            workspaceId={activeWs.workspace_id}
                            role={activeWs.role}
                            token={jwt}
                            onColdResume={setColdResuming}
                            onError={setError}
                          />
                        ) : (
                          <div className="card">Select or create a workspace to view reports.</div>
                        )
                      }
                    />
                    <Route
                      path="/notifications"
                      element={
                        activeWs ? (
                          <NotificationCenter
                            workspaceId={activeWs.workspace_id}
                            token={jwt}
                            onColdResume={setColdResuming}
                            onOpenNotification={handleOpenNotification}
                          />
                        ) : (
                          <div className="card">Select or create a workspace to view notifications.</div>
                        )
                      }
                    />
                    <Route
                      path="/settings"
                      element={
                        <SettingsPage
                          activeWs={activeWs}
                          token={jwt}
                          userEmail={userEmail}
                          onColdResume={setColdResuming}
                          onError={setError}
                          onWorkspaceUpdated={() => loadWorkspaces(jwt)}
                        />
                      }
                    />
                    <Route path="/accept-invite" element={<AcceptInvitePage token={jwt} onColdResume={setColdResuming} />} />
                  </Routes>
                <ToastContainer
                  toasts={toasts}
                  onDismiss={dismissToast}
                  onSelect={(t) => {
                    if (t.notification) handleOpenNotification(t.notification);
                  }}
                />
                </main>
              </div>
            </div>
          )
        }
      />
    </Routes>
  );
}
