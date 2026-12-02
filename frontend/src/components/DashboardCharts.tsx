import React from 'react';
import type { CheckResultSummary, MonitorSummary } from '../types';

export function Sparkline({
  values,
  color,
  height = 36,
  id,
}: {
  values: number[];
  color: string;
  height?: number;
  id: string;
}) {
  const pts = values.length >= 2 ? values : [0, 0];
  const max = Math.max(...pts, 1);
  const min = Math.min(...pts, 0);
  const span = max - min || 1;
  const w = 140;
  const h = height;

  const coords = pts.map((v, idx) => {
    const x = (idx / (pts.length - 1)) * w;
    const y = h - 4 - ((v - min) / span) * (h - 10);
    return { x, y };
  });

  const linePath = coords.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L${w},${h} L0,${h} Z`;

  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="kpi-sparkline" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={`grad-${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#grad-${id})`} />
      <path d={linePath} fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function SystemOverviewChart({ checks }: { checks: CheckResultSummary[] }) {
  if (checks.length === 0) {
    return (
      <div className="chart-empty">
        <p style={{ margin: 0, fontWeight: 600, color: 'var(--text)' }}>No check telemetry yet</p>
        <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--muted)' }}>
          Create an active monitor to start collecting live uptime and response-time samples.
        </p>
      </div>
    );
  }

  const ordered = [...checks]
    .sort((a, b) => new Date(a.checked_at).getTime() - new Date(b.checked_at).getTime())
    .slice(-24);

  const width = 560;
  const height = 190;
  const padL = 42;
  const padR = 46;
  const padT = 14;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxMs = Math.max(...ordered.map((c) => c.response_ms ?? 0), 100);

  const uptimeCoords = ordered.map((c, idx) => {
    const x = padL + (ordered.length === 1 ? plotW / 2 : (idx / (ordered.length - 1)) * plotW);
    const upVal = c.status === 'ok' || c.status === 'up' || c.status === 'success' ? 100 : 0;
    const y = padT + plotH - (upVal / 100) * plotH;
    return { x, y, upVal };
  });

  const latencyCoords = ordered.map((c, idx) => {
    const x = padL + (ordered.length === 1 ? plotW / 2 : (idx / (ordered.length - 1)) * plotW);
    const ms = c.response_ms ?? 0;
    const y = padT + plotH - (ms / maxMs) * plotH;
    return { x, y, ms };
  });

  const uptimePath = uptimeCoords.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const uptimeArea = `${uptimePath} L${uptimeCoords[uptimeCoords.length - 1].x.toFixed(1)},${padT + plotH} L${uptimeCoords[0].x.toFixed(1)},${padT + plotH} Z`;
  const latencyPath = latencyCoords.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  const firstTime = new Date(ordered[0].checked_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const midTime = new Date(ordered[Math.floor(ordered.length / 2)].checked_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const lastTime = new Date(ordered[ordered.length - 1].checked_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    <div className="overview-chart-wrap">
      <svg viewBox={`0 0 ${width} ${height}`} className="overview-svg" role="img" aria-label="System uptime and response time chart">
        <defs>
          <linearGradient id="uptimeFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#2563eb" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#2563eb" stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {[0, 25, 50, 75, 100].map((pct) => {
          const y = padT + plotH - (pct / 100) * plotH;
          const msTick = Math.round((pct / 100) * maxMs);
          return (
            <g key={pct}>
              <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="#e2e8f0" strokeDasharray="3 3" />
              <text x={padL - 8} y={y + 4} textAnchor="end" fontSize="10" fill="#64748b">
                {pct}%
              </text>
              <text x={width - padR + 6} y={y + 4} textAnchor="start" fontSize="10" fill="#059669">
                {msTick} ms
              </text>
            </g>
          );
        })}

        <path d={uptimeArea} fill="url(#uptimeFill)" />
        <path d={uptimePath} fill="none" stroke="#2563eb" strokeWidth="2.2" strokeLinecap="round" />
        <path d={latencyPath} fill="none" stroke="#10b981" strokeWidth="2" strokeLinecap="round" />

        {uptimeCoords.map((p, i) => (
          <circle key={`u-${i}`} cx={p.x} cy={p.y} r="2.6" fill="#2563eb" />
        ))}
        {latencyCoords.map((p, i) => (
          <circle key={`l-${i}`} cx={p.x} cy={p.y} r="2.3" fill="#10b981" />
        ))}

        <text x={padL} y={height - 6} fontSize="10" fill="#64748b">
          {firstTime}
        </text>
        <text x={padL + plotW / 2} y={height - 6} textAnchor="middle" fontSize="10" fill="#64748b">
          {midTime}
        </text>
        <text x={width - padR} y={height - 6} textAnchor="end" fontSize="10" fill="#64748b">
          {lastTime}
        </text>
      </svg>
    </div>
  );
}

export function MonitorsDonutChart({ monitors }: { monitors: MonitorSummary[] }) {
  const total = monitors.length;
  const healthy = monitors.filter((m) => m.health_state === 'up').length;
  const warning = monitors.filter((m) => m.health_state === 'degraded' || m.health_state === 'maintenance').length;
  const down = monitors.filter((m) => m.health_state === 'down' || m.health_state === 'unknown').length;

  const r = 42;
  const c = 2 * Math.PI * r;
  const healthyLen = total > 0 ? (healthy / total) * c : 0;
  const warningLen = total > 0 ? (warning / total) * c : 0;
  const downLen = total > 0 ? (down / total) * c : 0;

  return (
    <div className="donut-row">
      <div className="donut-wrap">
        <svg width="116" height="116" viewBox="0 0 116 116">
          <circle cx="58" cy="58" r={r} fill="none" stroke="#e2e8f0" strokeWidth="14" />
          {total > 0 && (
            <>
              <circle
                cx="58"
                cy="58"
                r={r}
                fill="none"
                stroke="#10b981"
                strokeWidth="14"
                strokeDasharray={`${healthyLen} ${c}`}
                transform="rotate(-90 58 58)"
              />
              <circle
                cx="58"
                cy="58"
                r={r}
                fill="none"
                stroke="#f59e0b"
                strokeWidth="14"
                strokeDasharray={`${warningLen} ${c}`}
                strokeDashoffset={-healthyLen}
                transform="rotate(-90 58 58)"
              />
              <circle
                cx="58"
                cy="58"
                r={r}
                fill="none"
                stroke="#64748b"
                strokeWidth="14"
                strokeDasharray={`${downLen} ${c}`}
                strokeDashoffset={-(healthyLen + warningLen)}
                transform="rotate(-90 58 58)"
              />
            </>
          )}
        </svg>
        <div className="donut-center">
          <span className="donut-total">{total}</span>
          <span className="donut-sub">Total</span>
        </div>
      </div>

      <div className="donut-legend">
        <div className="legend-item">
          <span className="legend-dot" style={{ background: '#10b981' }} />
          <span className="legend-label">Healthy</span>
          <strong>
            {healthy} ({total > 0 ? Math.round((healthy / total) * 100) : 0}%)
          </strong>
        </div>
        <div className="legend-item">
          <span className="legend-dot" style={{ background: '#f59e0b' }} />
          <span className="legend-label">Warning</span>
          <strong>
            {warning} ({total > 0 ? Math.round((warning / total) * 100) : 0}%)
          </strong>
        </div>
        <div className="legend-item">
          <span className="legend-dot" style={{ background: '#64748b' }} />
          <span className="legend-label">Down / Pending</span>
          <strong>
            {down} ({total > 0 ? Math.round((down / total) * 100) : 0}%)
          </strong>
        </div>
      </div>
    </div>
  );
}
