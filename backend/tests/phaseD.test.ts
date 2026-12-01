import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { APIGatewayProxyEventV2, SQSEvent } from 'aws-lambda';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { createStatusPageApiHandler } from '../src/handlers/statusPageApi';
import { computeNextRunIso } from '../src/handlers/reportApi';
import { createReportGeneratorHandler } from '../src/handlers/reportGenerator';
import { computeReliabilityMetrics, mergeIncidentDowntimeMinutes, writeReliabilityReportToTmp } from '../src/layer/reliabilityExporter';
import type { PoolLike } from '../src/handlers/workspaceApi';

function ok<T extends QueryResultRow = QueryResultRow>(rows: T[] = []): QueryResult<T> {
  return { rows, rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] } as unknown as QueryResult<T>;
}

test('Public status page returns 404 when disabled and leaks zero private fields when enabled', async () => {
  let enabled = false;
  const pool: PoolLike = {
    connect: async () => ({ query: async () => ok(), release: () => {} }) as unknown as PoolClient,
    query: async <T extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<T>> => {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (sql.includes('FROM workspaces WHERE slug = $1')) {
        return ok([{ workspace_id: 'ws-1', name: 'Acme Ops', slug: 'acme', status_page_enabled: enabled } as unknown as T]);
      }
      if (sql.includes('FROM services WHERE workspace_id = $1 AND is_public = TRUE')) {
        return ok([{ service_id: 'svc-1', name: 'Public API', description: 'Core API' } as unknown as T]);
      }
      if (sql.includes('FROM monitors m')) {
        return ok([{ service_id: 'svc-1', health_state: 'down' } as unknown as T]);
      }
      if (sql.includes('FROM incidents WHERE workspace_id = $1 AND is_public = TRUE')) {
        return ok([{ incident_id: 'inc-1', service_id: 'svc-1', title: 'API Latency', public_summary: 'Investigating', severity: 'sev2', status: 'investigating', created_at: '2026-11-30T00:00:00Z', resolved_at: null } as unknown as T]);
      }
      if (sql.includes('FROM maintenance_windows')) return ok();
      if (sql.includes('FROM incident_events')) {
        return ok([{ incident_id: 'inc-1', event_type: 'PUBLIC_UPDATE', message: 'Mitigating', created_at: '2026-11-30T00:05:00Z' } as unknown as T]);
      }
      return ok();
    },
  };

  const handler = createStatusPageApiHandler(async () => pool);
  const disabledRes = await handler({ pathParameters: { slug: 'acme' }, headers: {}, requestContext: { requestId: 'r1' } } as unknown as APIGatewayProxyEventV2);
  assert.equal(disabledRes.statusCode, 404);

  enabled = true;
  const okRes = await handler({ pathParameters: { slug: 'acme' }, headers: {}, requestContext: { requestId: 'r2' } } as unknown as APIGatewayProxyEventV2);
  assert.equal(okRes.statusCode, 200);
  const body = JSON.parse(okRes.body!);
  assert.equal(body.services[0].status, 'major_outage');
  assert.equal('url' in body.services[0], false);
  assert.equal('comments' in body.incidents[0], false);
});

test('Reliability metrics handle missing data, merge overlapping downtime, and clip unresolved incidents', async () => {
  const start = new Date('2026-11-29T00:00:00Z');
  const end = new Date('2026-11-30T00:00:00Z');

  // Overlap: [01:00..02:00] (60m) + [01:30..03:00] (90m) -> merged [01:00..03:00] = 120m (not 150m)
  // Plus unresolved [23:00..null] clipped to end -> 60m => total 180m
  const downtime = mergeIncidentDowntimeMinutes(
    [
      { createdAt: '2026-11-29T01:00:00Z', resolvedAt: '2026-11-29T02:00:00Z' },
      { createdAt: '2026-11-29T01:30:00Z', resolvedAt: '2026-11-29T03:00:00Z' },
      { createdAt: '2026-11-29T23:00:00Z', resolvedAt: null },
    ],
    start,
    end,
  );
  assert.equal(downtime, 180);

  // Missing checks -> uptimePct, avgResponseMs, p95ResponseMs, mttaMinutes, mttrMinutes are all null ("N/A")
  const emptyPool = {
    query: async <T extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<T>> => {
      if (text.includes('FROM health_check_results')) {
        return ok([{ effective_checks: '0', failed_checks: '0', avg_ms: null, p95_ms: null } as unknown as T]);
      }
      return ok();
    },
  };
  const metrics = await computeReliabilityMetrics(emptyPool, { workspaceId: 'ws-1', periodDays: 7, now: end });
  assert.equal(metrics.uptimePct, null);
  assert.equal(metrics.mttaMinutes, null);
  assert.equal(metrics.mttrMinutes, null);
});

test('Streaming CSV/XLSX exporter writes valid files and DST-safe cron computes next run', async () => {
  const metrics = {
    workspaceId: 'ws-1',
    serviceId: null,
    periodDays: 7,
    periodStart: '2026-11-23T00:00:00Z',
    periodEnd: '2026-11-30T00:00:00Z',
    effectiveChecks: 100,
    failedChecks: 2,
    uptimePct: 98,
    avgResponseMs: 120,
    p95ResponseMs: 250,
    incidentCount: 1,
    downtimeMinutes: 10,
    mttaMinutes: 3,
    mttrMinutes: 10,
  };
  const csv = await writeReliabilityReportToTmp({
    reportId: `test-${crypto.randomUUID()}`,
    format: 'csv',
    metrics,
    checkRows: [{ checked_at: new Date('2026-11-30T00:00:00Z'), monitor_name: 'API', status: 'success', http_status: 200, response_ms: 110, failure_reason: null }],
  });
  assert.ok(csv.fileSizeBytes > 50);
  const csvContent = await fs.promises.readFile(csv.filePath, 'utf8');
  assert.equal(csvContent.includes('2026-11-30T00:00:00.000Z'), true);
  await fs.promises.unlink(csv.filePath);

  const xlsx = await writeReliabilityReportToTmp({
    reportId: `test-${crypto.randomUUID()}`,
    format: 'xlsx',
    metrics,
    checkRows: [{ checked_at: '2026-11-30T00:00:00Z', monitor_name: 'API', status: 'success', http_status: 200, response_ms: 110, failure_reason: null }],
  });
  assert.ok(xlsx.fileSizeBytes > 500);
  await fs.promises.unlink(xlsx.filePath);

  // DST-safe Australia/Sydney check (AEDT +11:00 in November -> 08:00 local = 21:00Z previous day)
  const nextIso = computeNextRunIso('0 8 * * *', 'Australia/Sydney', new Date('2026-11-30T00:00:00Z'));
  assert.equal(nextIso, '2026-11-30T21:00:00.000Z');
});

test('Report generator handles crash/redelivery/lease recovery, /tmp cleanup, repeated sweeps, concurrency, and DLQ pause', async () => {
  process.env.REPORT_QUEUE_URL = 'https://sqs/reports';
  process.env.REPORTS_BUCKET_NAME = 'shm-reports-dev';

  const schedId = crypto.randomUUID();
  const reportId = crypto.randomUUID();
  const nextRunIso = '2026-11-30T00:00:00.000Z';
  const occKey = `sched:${schedId}:${nextRunIso}`;

  let schedule = {
    schedule_id: schedId,
    workspace_id: 'ws-1',
    service_id: null,
    format: 'csv' as const,
    period_days: 7,
    cron_expr: '0 8 * * *',
    timezone: 'UTC',
    enabled: true,
    next_run_at: nextRunIso,
    consecutive_failures: 0,
    locked_at: null as string | null,
    lease_token: null as string | null,
  };

  let run: {
    report_id: string;
    workspace_id: string;
    schedule_id: string | null;
    service_id: string | null;
    occurrence_key: string;
    format: 'csv' | 'xlsx';
    period_days: number;
    status: 'pending' | 'running' | 'completed' | 'failed';
    attempts: number;
    enqueued_at: string | null;
    lease_token: string | null;
    locked_at: string | null;
    s3_key: string | null;
  } | null = null;

  let enqueuedCount = 0;
  let outboxGenerated = 0;
  let simulateUploadFail = false;

  const runSql = async <T extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return ok();
    if (sql.includes('WITH due AS')) {
      if (!schedule.enabled || schedule.locked_at) return ok();
      schedule.lease_token = params[0] as string;
      schedule.locked_at = new Date().toISOString();
      return ok([schedule as unknown as T]);
    }
    if (sql.startsWith('INSERT INTO report_runs')) {
      if (!run) {
        run = {
          report_id: reportId,
          workspace_id: 'ws-1',
          schedule_id: schedId,
          service_id: null,
          occurrence_key: occKey,
          format: 'csv',
          period_days: 7,
          status: 'pending',
          attempts: 0,
          enqueued_at: null,
          lease_token: null,
          locked_at: null,
          s3_key: null,
        };
      }
      return ok();
    }
    if (sql.includes('FROM report_runs WHERE occurrence_key = $1 FOR UPDATE')) {
      return ok(run ? [run as unknown as T] : []);
    }
    if (sql.startsWith('UPDATE scheduled_reports SET lease_token = NULL')) {
      schedule.lease_token = null;
      schedule.locked_at = null;
      return ok();
    }
    if (sql.startsWith('UPDATE scheduled_reports SET consecutive_failures = $1')) {
      schedule.consecutive_failures = params[0] as number;
      schedule.lease_token = null;
      schedule.locked_at = null;
      return ok();
    }
    if (sql.startsWith('UPDATE scheduled_reports SET enabled = FALSE')) {
      schedule.enabled = false;
      schedule.consecutive_failures = params[0] as number;
      schedule.lease_token = null;
      schedule.locked_at = null;
      return ok();
    }
    if (sql.startsWith("UPDATE report_runs SET status = 'pending', attempts = 0")) {
      run!.status = 'pending';
      run!.attempts = 0;
      run!.enqueued_at = new Date().toISOString();
      return ok();
    }
    if (sql.startsWith('UPDATE report_runs SET enqueued_at = NOW()')) {
      if (sql.includes('schedule_id IS NULL')) {
        if (!run || run.schedule_id !== null || run.enqueued_at !== null) return ok();
      }
      if (run) run.enqueued_at = new Date().toISOString();
      return ok();
    }
    if (sql.startsWith('UPDATE report_runs SET enqueued_at = NULL')) {
      run!.enqueued_at = null;
      return ok();
    }
    if (sql.startsWith('UPDATE report_runs SET status = \'running\'')) {
      if (!run) return ok();
      const leaseExpired = run.locked_at ? Date.now() - new Date(run.locked_at).getTime() >= 5 * 60_000 : false;
      const canClaim = run.status === 'pending' || (run.status === 'failed' && run.attempts < 3) || (run.status === 'running' && leaseExpired);
      if (!canClaim) return ok();
      run.status = 'running';
      run.attempts += 1;
      run.lease_token = params[0] as string;
      run.locked_at = new Date().toISOString();
      return ok([run as unknown as T]);
    }
    if (sql.includes('FROM report_runs WHERE report_id = $1')) {
      return ok(run ? [run as unknown as T] : []);
    }
    if (sql.includes('FROM health_check_results h JOIN monitors')) {
      if (sql.includes('COUNT(*)')) return ok([{ effective_checks: '10', failed_checks: '0', avg_ms: 50, p95_ms: 80 } as unknown as T]);
      return ok();
    }
    if (sql.startsWith("UPDATE report_runs SET status = 'completed'")) {
      run!.status = 'completed';
      run!.s3_key = params[0] as string;
      run!.lease_token = null;
      run!.locked_at = null;
      return ok([{ report_id: run!.report_id } as unknown as T]);
    }
    if (sql.startsWith('SELECT schedule_id, cron_expr')) {
      return ok([schedule as unknown as T]);
    }
    if (sql.startsWith('UPDATE scheduled_reports SET next_run_at = $1')) {
      schedule.next_run_at = params[0] as string;
      schedule.consecutive_failures = 0;
      return ok();
    }
    if (sql.startsWith('INSERT INTO outbox')) {
      outboxGenerated++;
      return ok();
    }
    if (sql.startsWith("UPDATE report_runs SET status = 'failed'")) {
      run!.status = 'failed';
      run!.lease_token = null;
      run!.locked_at = null;
      return ok();
    }
    return ok();
  };

  const pool: PoolLike = {
    query: runSql,
    connect: async () => ({ query: runSql, release: () => {} }) as unknown as PoolClient,
  };

  const gen = createReportGeneratorHandler(
    async () => pool,
    async () => {
      if (simulateUploadFail) throw new Error('S3 upload error');
    },
    async () => {
      enqueuedCount++;
    },
  );

  // 1) Concurrent schedule invocations -> only 1 SQS enqueue
  await Promise.all([gen({ mode: 'schedule' }), gen({ mode: 'schedule' })]);
  assert.equal(enqueuedCount, 1);

  // 2) Repeated 5m sweep while pending -> 0 duplicate enqueues
  await gen({ mode: 'schedule' });
  assert.equal(enqueuedCount, 1);

  // 3) Active worker lease (< 5m) returns batchItemFailures (NACK), does NOT lose retry
  run!.status = 'running';
  run!.locked_at = new Date().toISOString();
  const nackRes = (await gen({ Records: [{ messageId: 'm-1', body: JSON.stringify({ reportId }) }] } as SQSEvent)) as { batchItemFailures: Array<{ itemIdentifier: string }> };
  assert.equal(nackRes.batchItemFailures.length, 1);

  // 4) Upload failure cleans up /tmp file in finally
  run!.status = 'pending';
  simulateUploadFail = true;
  const failRes = (await gen({ Records: [{ messageId: 'm-2', body: JSON.stringify({ reportId }) }] } as SQSEvent)) as { batchItemFailures: Array<{ itemIdentifier: string }> };
  assert.equal(failRes.batchItemFailures.length, 1);
  assert.equal(fs.existsSync(path.join(os.tmpdir(), `${reportId}.csv`)), false);

  // 5) DLQ recovery (attempts = 3) re-enqueues once, and consecutive_failures = 5 pauses schedule
  run!.status = 'failed';
  run!.attempts = 3;
  await gen({ mode: 'schedule' });
  assert.equal(enqueuedCount, 2);
  assert.equal(schedule.consecutive_failures, 1);

  run!.status = 'failed';
  run!.attempts = 3;
  schedule.consecutive_failures = 4;
  await gen({ mode: 'schedule' });
  assert.equal(schedule.enabled, false);
  assert.equal(schedule.next_run_at, nextRunIso); // Not advanced on pause!

  // 6) Expired > 5m worker lease recovers, completes, advances next_run_at, and emits REPORT_GENERATED
  simulateUploadFail = false;
  run!.status = 'running';
  run!.locked_at = new Date(Date.now() - 6 * 60_000).toISOString();
  const okWorkerRes = (await gen({ Records: [{ messageId: 'm-3', body: JSON.stringify({ reportId }) }] } as SQSEvent)) as { batchItemFailures: Array<{ itemIdentifier: string }> };
  assert.equal(okWorkerRes.batchItemFailures.length, 0);
  assert.equal(run!.status, 'completed');
  assert.notEqual(schedule.next_run_at, nextRunIso);
  assert.equal(outboxGenerated, 1);
});
