import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import type { DbLike } from './pgHelper';

export const MAX_REPORT_ROWS = 50_000;
export const MAX_REPORT_BYTES = 25 * 1024 * 1024; // 25 MB

export interface IncidentInterval {
  createdAt: string | Date;
  acknowledgedAt: string | Date | null;
  resolvedAt: string | Date | null;
}

export interface ReliabilityMetrics {
  workspaceId: string;
  serviceId: string | null;
  periodDays: number;
  periodStart: string;
  periodEnd: string;
  effectiveChecks: number;
  failedChecks: number;
  uptimePct: number | null;
  avgResponseMs: number | null;
  p95ResponseMs: number | null;
  incidentCount: number;
  downtimeMinutes: number;
  mttaMinutes: number | null;
  mttrMinutes: number | null;
}

export interface ReportCheckRow {
  checked_at: string | Date;
  monitor_name: string;
  status: string;
  http_status: number | null;
  response_ms: number | null;
  failure_reason: string | null;
}

function toIsoString(val: string | Date): string {
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

export function mergeIncidentDowntimeMinutes(
  intervals: Array<{ createdAt: string | Date; resolvedAt: string | Date | null }>,
  periodStart: Date,
  periodEnd: Date,
): number {
  const startMs = periodStart.getTime();
  const endMs = periodEnd.getTime();
  if (endMs <= startMs) return 0;

  const clipped: Array<[number, number]> = [];
  for (const inc of intervals) {
    const s = Math.max(new Date(inc.createdAt).getTime(), startMs);
    const e = Math.min(inc.resolvedAt ? new Date(inc.resolvedAt).getTime() : endMs, endMs);
    if (e > s) clipped.push([s, e]);
  }
  if (clipped.length === 0) return 0;

  clipped.sort((a, b) => a[0] - b[0]);
  let totalMs = 0;
  let [curS, curE] = clipped[0];
  for (let i = 1; i < clipped.length; i++) {
    const [nextS, nextE] = clipped[i];
    if (nextS <= curE) {
      curE = Math.max(curE, nextE);
    } else {
      totalMs += curE - curS;
      curS = nextS;
      curE = nextE;
    }
  }
  totalMs += curE - curS;
  return Math.round((totalMs / 60_000) * 100) / 100;
}

export async function computeReliabilityMetrics(
  db: DbLike,
  params: { workspaceId: string; serviceId?: string | null; periodDays: number; now?: Date },
): Promise<ReliabilityMetrics> {
  const periodEnd = params.now || new Date();
  const periodStart = new Date(periodEnd.getTime() - params.periodDays * 86_400_000);
  const startIso = periodStart.toISOString();
  const endIso = periodEnd.toISOString();
  const serviceId = params.serviceId || null;

  const checkAgg = await db.query<{
    effective_checks: string;
    failed_checks: string;
    avg_ms: number | null;
    p95_ms: number | null;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE h.status != 'in_maintenance')::text AS effective_checks,
       COUNT(*) FILTER (WHERE h.status IN ('failure', 'timeout'))::text AS failed_checks,
       AVG(h.response_ms) FILTER (WHERE h.response_ms IS NOT NULL) AS avg_ms,
       PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY h.response_ms)
         FILTER (WHERE h.response_ms IS NOT NULL) AS p95_ms
     FROM health_check_results h
     JOIN monitors m ON m.monitor_id = h.monitor_id AND m.workspace_id = h.workspace_id
     WHERE h.workspace_id = $1
       AND ($2::uuid IS NULL OR m.service_id = $2)
       AND h.checked_at >= $3
       AND h.checked_at <= $4`,
    [params.workspaceId, serviceId, startIso, endIso],
  );
  const agg = checkAgg.rows[0];
  const effectiveChecks = Number(agg?.effective_checks || '0');
  const failedChecks = Number(agg?.failed_checks || '0');
  const uptimePct = effectiveChecks > 0 ? Math.round(((effectiveChecks - failedChecks) / effectiveChecks) * 10000) / 100 : null;

  const incRes = await db.query<{
    created_at: string;
    acknowledged_at: string | null;
    resolved_at: string | null;
  }>(
    `SELECT created_at, acknowledged_at, resolved_at
     FROM incidents
     WHERE workspace_id = $1
       AND ($2::uuid IS NULL OR service_id = $2)
       AND created_at <= $4
       AND (resolved_at IS NULL OR resolved_at >= $3)`,
    [params.workspaceId, serviceId, startIso, endIso],
  );

  const downtimeMinutes = mergeIncidentDowntimeMinutes(
    incRes.rows.map((r) => ({ createdAt: r.created_at, resolvedAt: r.resolved_at })),
    periodStart,
    periodEnd,
  );

  const ackDurations = incRes.rows
    .filter((r) => r.acknowledged_at !== null)
    .map((r) => (new Date(r.acknowledged_at!).getTime() - new Date(r.created_at).getTime()) / 60_000)
    .filter((m) => m >= 0);

  const resolveDurations = incRes.rows
    .filter((r) => r.resolved_at !== null)
    .map((r) => (new Date(r.resolved_at!).getTime() - new Date(r.created_at).getTime()) / 60_000)
    .filter((m) => m >= 0);

  const avg = (arr: number[]) =>
    arr.length > 0 ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null;

  return {
    workspaceId: params.workspaceId,
    serviceId,
    periodDays: params.periodDays,
    periodStart: startIso,
    periodEnd: endIso,
    effectiveChecks,
    failedChecks,
    uptimePct,
    avgResponseMs: agg?.avg_ms != null ? Math.round(agg.avg_ms) : null,
    p95ResponseMs: agg?.p95_ms != null ? Math.round(agg.p95_ms) : null,
    incidentCount: incRes.rows.length,
    downtimeMinutes,
    mttaMinutes: avg(ackDurations),
    mttrMinutes: avg(resolveDurations),
  };
}

function fmt(val: number | null, suffix = ''): string {
  return val === null ? 'N/A' : `${val}${suffix}`;
}

function csvCell(v: unknown): string {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function writeReliabilityReportToTmp(params: {
  reportId: string;
  format: 'csv' | 'xlsx';
  metrics: ReliabilityMetrics;
  checkRows: ReportCheckRow[];
  tmpDir?: string;
}): Promise<{ filePath: string; fileSizeBytes: number }> {
  const dir = params.tmpDir || os.tmpdir();
  const filePath = path.join(dir, `${params.reportId}.${params.format}`);
  const rows = params.checkRows.slice(0, MAX_REPORT_ROWS);

  if (params.format === 'csv') {
    await new Promise<void>((resolve, reject) => {
      const ws = fs.createWriteStream(filePath, { encoding: 'utf8' });
      ws.on('error', reject);
      ws.on('finish', resolve);
      ws.write('Metric,Value\n');
      ws.write(`Period Start,${csvCell(params.metrics.periodStart)}\n`);
      ws.write(`Period End,${csvCell(params.metrics.periodEnd)}\n`);
      ws.write(`Effective Checks,${params.metrics.effectiveChecks}\n`);
      ws.write(`Failed Checks,${params.metrics.failedChecks}\n`);
      ws.write(`Uptime %,${fmt(params.metrics.uptimePct, '%')}\n`);
      ws.write(`Avg Latency (ms),${fmt(params.metrics.avgResponseMs)}\n`);
      ws.write(`P95 Latency (ms),${fmt(params.metrics.p95ResponseMs)}\n`);
      ws.write(`Incidents,${params.metrics.incidentCount}\n`);
      ws.write(`Downtime (min),${params.metrics.downtimeMinutes}\n`);
      ws.write(`MTTA (min),${fmt(params.metrics.mttaMinutes)}\n`);
      ws.write(`MTTR (min),${fmt(params.metrics.mttrMinutes)}\n\n`);
      ws.write('Checked At,Monitor,Status,HTTP Status,Response (ms),Failure Reason\n');
      for (const r of rows) {
        ws.write(
          [
            csvCell(toIsoString(r.checked_at)),
            csvCell(r.monitor_name),
            csvCell(r.status),
            csvCell(r.http_status ?? ''),
            csvCell(r.response_ms ?? ''),
            csvCell(r.failure_reason ?? ''),
          ].join(',') + '\n',
        );
      }
      ws.end();
    });
  } else {
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: filePath, useStyles: true });
    const summary = workbook.addWorksheet('Reliability Summary');
    summary.addRow(['Metric', 'Value']).commit();
    summary.addRow(['Period Start', params.metrics.periodStart]).commit();
    summary.addRow(['Period End', params.metrics.periodEnd]).commit();
    summary.addRow(['Effective Checks', params.metrics.effectiveChecks]).commit();
    summary.addRow(['Failed Checks', params.metrics.failedChecks]).commit();
    summary.addRow(['Uptime %', fmt(params.metrics.uptimePct, '%')]).commit();
    summary.addRow(['Avg Latency (ms)', fmt(params.metrics.avgResponseMs)]).commit();
    summary.addRow(['P95 Latency (ms)', fmt(params.metrics.p95ResponseMs)]).commit();
    summary.addRow(['Incidents', params.metrics.incidentCount]).commit();
    summary.addRow(['Downtime (min)', params.metrics.downtimeMinutes]).commit();
    summary.addRow(['MTTA (min)', fmt(params.metrics.mttaMinutes)]).commit();
    summary.addRow(['MTTR (min)', fmt(params.metrics.mttrMinutes)]).commit();
    summary.commit();

    const details = workbook.addWorksheet('Check History');
    details.addRow(['Checked At', 'Monitor', 'Status', 'HTTP Status', 'Response (ms)', 'Failure Reason']).commit();
    for (const r of rows) {
      details.addRow([toIsoString(r.checked_at), r.monitor_name, r.status, r.http_status ?? '', r.response_ms ?? '', r.failure_reason ?? '']).commit();
    }
    details.commit();
    await workbook.commit();
  }

  const stat = await fs.promises.stat(filePath);
  if (stat.size > MAX_REPORT_BYTES) {
    throw new Error(`Generated report exceeds maximum allowed size (${MAX_REPORT_BYTES} bytes)`);
  }
  return { filePath, fileSizeBytes: stat.size };
}
