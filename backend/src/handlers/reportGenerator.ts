import crypto from 'node:crypto';
import fs from 'node:fs';
import { S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { emitMetric, logError, logInfo, logWarn } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import {
  computeReliabilityMetrics,
  MAX_REPORT_ROWS,
  ReportCheckRow,
  writeReliabilityReportToTmp,
} from '../layer/reliabilityExporter';
import { computeNextRunIso } from './reportApi';
import type { PoolLike } from './workspaceApi';

export type UploadFileFn = (params: { bucket: string; key: string; filePath: string; contentType: string }) => Promise<void>;
export type EnqueueRunFn = (queueUrl: string, body: string) => Promise<void>;

const s3Client = new S3Client({});
const sqsClient = new SQSClient({});

async function defaultUploadFile(params: { bucket: string; key: string; filePath: string; contentType: string }): Promise<void> {
  const upload = new Upload({
    client: s3Client,
    params: {
      Bucket: params.bucket,
      Key: params.key,
      Body: fs.createReadStream(params.filePath),
      ContentType: params.contentType,
      ServerSideEncryption: 'AES256',
    },
  });
  await upload.done();
}

async function defaultEnqueueRun(queueUrl: string, body: string): Promise<void> {
  await sqsClient.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }));
}

interface ScheduleRow {
  schedule_id: string;
  workspace_id: string;
  service_id: string | null;
  format: 'csv' | 'xlsx';
  period_days: number;
  cron_expr: string;
  timezone: string;
  next_run_at: string;
  consecutive_failures: number;
}

interface ReportRunRow {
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
}

export function createReportGeneratorHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  uploadFn: UploadFileFn = defaultUploadFile,
  enqueueFn: EnqueueRunFn = defaultEnqueueRun,
) {
  async function runScheduleSweep(pool: PoolLike): Promise<{ claimedSchedules: number; enqueued: number; paused: number }> {
    const queueUrl = process.env.REPORT_QUEUE_URL;
    if (!queueUrl) throw new Error('REPORT_QUEUE_URL is required');

    const scheduleLeaseToken = crypto.randomUUID();
    const claimed = await withTransaction(pool, async (client) => {
      const res = await client.query<ScheduleRow>(
        `WITH due AS (
           SELECT schedule_id
           FROM scheduled_reports
           WHERE enabled = TRUE
             AND next_run_at <= NOW()
             AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '5 minutes')
           ORDER BY next_run_at ASC
           LIMIT 20
           FOR UPDATE SKIP LOCKED
         )
         UPDATE scheduled_reports sr
         SET lease_token = $1, locked_at = NOW(), updated_at = NOW()
         FROM due
         WHERE sr.schedule_id = due.schedule_id
         RETURNING sr.schedule_id, sr.workspace_id, sr.service_id, sr.format, sr.period_days,
                   sr.cron_expr, sr.timezone, sr.next_run_at, sr.consecutive_failures`,
        [scheduleLeaseToken],
      );
      return res.rows;
    });

    let enqueued = 0;
    let paused = 0;
    const toEnqueue: Array<{ reportId: string; workspaceId: string }> = [];

    for (const sched of claimed) {
      const scheduledForIso = new Date(sched.next_run_at).toISOString();
      const occurrenceKey = `sched:${sched.schedule_id}:${scheduledForIso}`;

      const action = await withTransaction(pool, async (client) => {
        await client.query(
          `INSERT INTO report_runs (workspace_id, schedule_id, service_id, occurrence_key, format, period_days, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'pending')
           ON CONFLICT (occurrence_key) DO NOTHING`,
          [sched.workspace_id, sched.schedule_id, sched.service_id, occurrenceKey, sched.format, sched.period_days],
        );

        const runRes = await client.query<ReportRunRow>(
          `SELECT report_id, status, attempts, enqueued_at, locked_at
           FROM report_runs
           WHERE occurrence_key = $1
           FOR UPDATE`,
          [occurrenceKey],
        );
        const run = runRes.rows[0];
        if (!run) return 'skip' as const;

        if (run.status === 'completed') {
          const nextIso = computeNextRunIso(sched.cron_expr, sched.timezone, new Date(sched.next_run_at));
          await client.query(
            `UPDATE scheduled_reports
             SET next_run_at = $1, last_run_at = NOW(), consecutive_failures = 0, lease_token = NULL, locked_at = NULL
             WHERE schedule_id = $2 AND lease_token = $3`,
            [nextIso, sched.schedule_id, scheduleLeaseToken],
          );
          return 'healed' as const;
        }

        const nowMs = Date.now();
        const enqueuedRecent = run.enqueued_at ? nowMs - new Date(run.enqueued_at).getTime() < 15 * 60_000 : false;
        const activeLease = run.locked_at ? nowMs - new Date(run.locked_at).getTime() < 5 * 60_000 : false;

        // Do NOT re-enqueue if waiting in SQS, actively processing, or SQS retries still remaining
        if (
          (run.status === 'pending' && run.enqueued_at !== null && enqueuedRecent) ||
          (run.status === 'running' && (activeLease || enqueuedRecent)) ||
          (run.status === 'failed' && run.attempts < 3)
        ) {
          await client.query(
            `UPDATE scheduled_reports SET lease_token = NULL, locked_at = NULL WHERE schedule_id = $1 AND lease_token = $2`,
            [sched.schedule_id, scheduleLeaseToken],
          );
          return 'noop' as const;
        }

        // Definitively failed after DLQ (attempts >= 3) or stale pre-SQS recovery
        const isPostDlqRecovery = run.status === 'failed' && run.attempts >= 3;
        if (isPostDlqRecovery) {
          const nextConsec = sched.consecutive_failures + 1;
          if (nextConsec >= 5) {
            await client.query(
              `UPDATE scheduled_reports
               SET enabled = FALSE,
                   consecutive_failures = $1,
                   last_error = 'Paused after 5 consecutive failed schedule cycles',
                   lease_token = NULL,
                   locked_at = NULL,
                   updated_at = NOW()
               WHERE schedule_id = $2 AND lease_token = $3`,
              [nextConsec, sched.schedule_id, scheduleLeaseToken],
            );
            return 'paused' as const;
          }
          await client.query(
            `UPDATE scheduled_reports
             SET consecutive_failures = $1, lease_token = NULL, locked_at = NULL, updated_at = NOW()
             WHERE schedule_id = $2 AND lease_token = $3`,
            [nextConsec, sched.schedule_id, scheduleLeaseToken],
          );
          await client.query(
            `UPDATE report_runs
             SET status = 'pending', attempts = 0, enqueued_at = NOW(), error_message = NULL, lease_token = NULL, locked_at = NULL
             WHERE report_id = $1`,
            [run.report_id],
          );
        } else {
          await client.query(
            `UPDATE scheduled_reports SET lease_token = NULL, locked_at = NULL WHERE schedule_id = $1 AND lease_token = $2`,
            [sched.schedule_id, scheduleLeaseToken],
          );
          await client.query(`UPDATE report_runs SET enqueued_at = NOW(), status = 'pending', locked_at = NULL WHERE report_id = $1`, [run.report_id]);
        }

        toEnqueue.push({ reportId: run.report_id, workspaceId: sched.workspace_id });
        return 'enqueue' as const;
      });

      if (action === 'paused') paused++;
    }

    // Also recover any manual reports whose fast-path SQS enqueue failed (enqueued_at IS NULL)
    const unqueuedManual = await pool.query<{ report_id: string; workspace_id: string }>(
      `UPDATE report_runs
       SET enqueued_at = NOW()
       WHERE report_id IN (
         SELECT report_id FROM report_runs
         WHERE schedule_id IS NULL AND status = 'pending' AND enqueued_at IS NULL
         ORDER BY created_at ASC LIMIT 20
         FOR UPDATE SKIP LOCKED
       )
       RETURNING report_id, workspace_id`,
    );
    for (const m of unqueuedManual.rows) {
      toEnqueue.push({ reportId: m.report_id, workspaceId: m.workspace_id });
    }

    for (const item of toEnqueue) {
      try {
        await enqueueFn(queueUrl, JSON.stringify({ reportId: item.reportId, workspaceId: item.workspaceId }));
        enqueued++;
      } catch (err) {
        logError('Schedule SQS enqueue failed; reverting enqueued_at', err, { reportId: item.reportId });
        await pool.query(`UPDATE report_runs SET enqueued_at = NULL WHERE report_id = $1`, [item.reportId]).catch(() => {});
      }
    }

    logInfo('Report schedule sweep finished', { claimedSchedules: claimed.length, enqueued, paused });
    return { claimedSchedules: claimed.length, enqueued, paused };
  }

  async function processReportWorker(pool: PoolLike, event: SQSEvent): Promise<SQSBatchResponse> {
    const bucket = process.env.REPORTS_BUCKET_NAME;
    if (!bucket) throw new Error('REPORTS_BUCKET_NAME is required');
    const failures: SQSBatchItemFailure[] = [];

    for (const record of event.Records) {
      let reportId = '';
      const leaseToken = crypto.randomUUID();
      let tmpFilePath: string | null = null;

      try {
        const msg = JSON.parse(record.body) as { reportId?: string; workspaceId?: string; correlationId?: string };
        reportId = msg.reportId || '';
        if (!reportId) continue;

        const existingRes = await pool.query<ReportRunRow>(
          `SELECT report_id, workspace_id, schedule_id, service_id, format, period_days, status, attempts, locked_at
           FROM report_runs
           WHERE report_id = $1`,
          [reportId],
        );
        const existing = existingRes.rows[0];
        if (!existing || existing.status === 'completed') {
          continue; // Already completed
        }

        // Atomic claim with 5-minute DB lease (< 720s SQS VisibilityTimeout)
        const claimRes = await pool.query<ReportRunRow>(
          `UPDATE report_runs
           SET status = 'running',
               attempts = attempts + 1,
               lease_token = $1,
               locked_at = NOW()
           WHERE report_id = $2
             AND (
               status = 'pending'
               OR (status = 'failed' AND attempts < 3)
               OR (status = 'running' AND locked_at < NOW() - INTERVAL '5 minutes')
             )
           RETURNING *`,
          [leaseToken, reportId],
        );
        const claimed = claimRes.rows[0];
        if (!claimed) {
          // Active lease (< 5 min): NACK via batchItemFailures so retry is NOT lost!
          logWarn('Report run has active lease; returning to SQS retry', { reportId });
          failures.push({ itemIdentifier: record.messageId });
          continue;
        }

        const metrics = await computeReliabilityMetrics(pool, {
          workspaceId: claimed.workspace_id,
          serviceId: claimed.service_id,
          periodDays: claimed.period_days,
        });

        const checksRes = await pool.query<ReportCheckRow>(
          `SELECT h.checked_at, m.name AS monitor_name, h.status, h.http_status, h.response_ms, h.failure_reason
           FROM health_check_results h
           JOIN monitors m ON m.monitor_id = h.monitor_id AND m.workspace_id = h.workspace_id
           WHERE h.workspace_id = $1
             AND ($2::uuid IS NULL OR m.service_id = $2)
             AND h.checked_at >= $3
           ORDER BY h.checked_at DESC
           LIMIT $4`,
          [claimed.workspace_id, claimed.service_id, metrics.periodStart, MAX_REPORT_ROWS],
        );

        const generated = await writeReliabilityReportToTmp({
          reportId,
          format: claimed.format,
          metrics,
          checkRows: checksRes.rows,
        });
        tmpFilePath = generated.filePath;

        const s3Key = `reports/${claimed.workspace_id}/${reportId}.${claimed.format}`;
        await uploadFn({
          bucket,
          key: s3Key,
          filePath: tmpFilePath,
          contentType:
            claimed.format === 'csv'
              ? 'text/csv; charset=utf-8'
              : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });

        // 1 ACID TX: mark completed, advance schedule next_run_at, and insert REPORT_GENERATED outbox
        await withTransaction(pool, async (client) => {
          const updRun = await client.query(
            `UPDATE report_runs
             SET status = 'completed',
                 s3_key = $1,
                 file_size_bytes = $2,
                 lease_token = NULL,
                 locked_at = NULL,
                 completed_at = NOW()
             WHERE report_id = $3 AND lease_token = $4
             RETURNING report_id`,
            [s3Key, generated.fileSizeBytes, reportId, leaseToken],
          );
          if (!updRun.rows[0]) {
            throw new Error('Lost report_runs lease before completion commit');
          }

          if (claimed.schedule_id) {
            const sRes = await client.query<ScheduleRow>(
              `SELECT schedule_id, cron_expr, timezone, next_run_at FROM scheduled_reports WHERE schedule_id = $1 FOR UPDATE`,
              [claimed.schedule_id],
            );
            const sched = sRes.rows[0];
            if (sched) {
              const nextIso = computeNextRunIso(sched.cron_expr, sched.timezone, new Date(Math.max(Date.now(), new Date(sched.next_run_at).getTime())));
              await client.query(
                `UPDATE scheduled_reports
                 SET next_run_at = $1,
                     last_run_at = NOW(),
                     consecutive_failures = 0,
                     last_error = NULL,
                     lease_token = NULL,
                     locked_at = NULL,
                     updated_at = NOW()
                 WHERE schedule_id = $2`,
                [nextIso, sched.schedule_id],
              );
            }
          }

          await client.query(
            `INSERT INTO outbox (workspace_id, aggregate_type, aggregate_id, event_type, dedup_key, payload)
             VALUES ($1, 'report', $2, 'REPORT_GENERATED', $3, $4::jsonb)
             ON CONFLICT (dedup_key) DO NOTHING`,
            [
              claimed.workspace_id,
              reportId,
              `report:${reportId}:generated`,
              JSON.stringify({
                reportId,
                workspaceId: claimed.workspace_id,
                format: claimed.format,
                periodDays: claimed.period_days,
                uptimePct: metrics.uptimePct,
              }),
            ],
          );
        });

        logInfo('Reliability report completed', { reportId, workspaceId: claimed.workspace_id, format: claimed.format });
        emitMetric('ReportsGenerated', 1, 'Count', {
          Environment: process.env.ENVIRONMENT || 'dev',
          Format: claimed.format,
        });
      } catch (err) {
        logError('Report worker failed', err, { reportId });
        if (reportId) {
          await pool.query(
            `UPDATE report_runs
             SET status = 'failed',
                 error_message = $1,
                 lease_token = NULL,
                 locked_at = NULL
             WHERE report_id = $2 AND lease_token = $3`,
            [String(err).slice(0, 500), reportId, leaseToken],
          ).catch(() => {});
        }
        failures.push({ itemIdentifier: record.messageId });
      } finally {
        if (tmpFilePath) {
          await fs.promises.unlink(tmpFilePath).catch(() => {});
        }
      }
    }

    return { batchItemFailures: failures };
  }

  return async function handler(event: SQSEvent | { mode?: string }): Promise<SQSBatchResponse | { claimedSchedules: number; enqueued: number; paused: number }> {
    const pool = await getPoolFn();
    if ('Records' in event && Array.isArray(event.Records)) {
      return processReportWorker(pool, event);
    }
    return runScheduleSweep(pool);
  };
}

export const handler = createReportGeneratorHandler();
