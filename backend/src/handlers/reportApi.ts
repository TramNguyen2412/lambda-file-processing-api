import crypto from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { CronExpressionParser } from 'cron-parser';
import { ensureUser, extractAuthUser, getCorrelationId, getWorkspaceRole, hasMinimumRole } from '../layer/auth';
import { logError, logInfo, logWarn } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import { computeReliabilityMetrics } from '../layer/reliabilityExporter';
import { errorResponse, jsonResponse } from '../layer/responseBuilder';
import type { PoolLike } from './workspaceApi';

export type EnqueueReportFn = (queueUrl: string, body: string) => Promise<void>;
export type PresignReportFn = (bucket: string, key: string, filename: string) => Promise<string>;

const sqsClient = new SQSClient({});
const s3Client = new S3Client({});

async function defaultEnqueueReport(queueUrl: string, body: string): Promise<void> {
  await sqsClient.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }));
}

async function defaultPresignReport(bucket: string, key: string, filename: string): Promise<string> {
  const cmd = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${filename}"`,
  });
  return getSignedUrl(s3Client, cmd, { expiresIn: 300 });
}

function parseBody<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function computeNextRunIso(cronExpr: string, timezone: string, fromDate = new Date()): string {
  const expr = CronExpressionParser.parse(cronExpr, { currentDate: fromDate, tz: timezone });
  return expr.next().toDate().toISOString();
}

export function createReportApiHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  enqueueFn: EnqueueReportFn = defaultEnqueueReport,
  presignFn: PresignReportFn = defaultPresignReport,
) {
  return async function handler(
    event: APIGatewayProxyEventV2WithJWTAuthorizer,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    const correlationId = getCorrelationId(event);
    const authUser = extractAuthUser(event);
    if (!authUser) {
      return errorResponse(401, 'UNAUTHORIZED', 'Missing or invalid Cognito JWT claims', correlationId);
    }

    const method = event.requestContext.http.method.toUpperCase();
    const path = event.rawPath;
    const workspaceId = event.pathParameters?.workspaceId;
    const reportId = event.pathParameters?.reportId;
    const scheduleId = event.pathParameters?.scheduleId;

    if (!workspaceId) {
      return errorResponse(404, 'NOT_FOUND', 'Missing workspaceId', correlationId);
    }

    try {
      const pool = await getPoolFn();
      await ensureUser(pool, authUser);
      const role = await getWorkspaceRole(pool, workspaceId, authUser.userId);
      if (!role) {
        return errorResponse(403, 'FORBIDDEN', 'Not a member of this workspace', correlationId);
      }

      // GET /api/workspaces/{workspaceId}/reports/metrics
      if (method === 'GET' && path === `/api/workspaces/${workspaceId}/reports/metrics`) {
        const periodDays = Math.min(Math.max(Number(event.queryStringParameters?.periodDays || '7'), 1), 90);
        const serviceId = event.queryStringParameters?.serviceId || null;
        const metrics = await computeReliabilityMetrics(pool, { workspaceId, serviceId, periodDays });
        return jsonResponse(200, { metrics }, correlationId);
      }

      // GET / POST /api/workspaces/{workspaceId}/reports
      if (path === `/api/workspaces/${workspaceId}/reports`) {
        if (method === 'GET') {
          const res = await pool.query(
            `SELECT report_id, schedule_id, service_id, format, period_days, status, file_size_bytes, error_message, created_at, completed_at
             FROM report_runs
             WHERE workspace_id = $1
             ORDER BY created_at DESC
             LIMIT 50`,
            [workspaceId],
          );
          return jsonResponse(200, { reports: res.rows }, correlationId);
        }

        if (method === 'POST') {
          if (!hasMinimumRole(role, 'responder')) {
            return errorResponse(403, 'FORBIDDEN', 'Responders, admins, or owners required to export reports', correlationId);
          }
          const body = parseBody<{ serviceId?: string | null; format?: string; periodDays?: number }>(event.body);
          const format = body?.format === 'xlsx' ? 'xlsx' : 'csv';
          const periodDays = Number(body?.periodDays ?? 7);
          if (Number.isNaN(periodDays) || periodDays < 1 || periodDays > 90) {
            return errorResponse(400, 'INVALID_PERIOD', 'periodDays must be between 1 and 90', correlationId);
          }

          const newId = crypto.randomUUID();
          const res = await pool.query(
            `INSERT INTO report_runs (report_id, workspace_id, service_id, requested_by, occurrence_key, format, period_days, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
             RETURNING report_id, format, period_days, status, created_at`,
            [newId, workspaceId, body?.serviceId || null, authUser.userId, `manual:${newId}`, format, periodDays],
          );

          const queueUrl = process.env.REPORT_QUEUE_URL;
          if (queueUrl) {
            try {
              await enqueueFn(queueUrl, JSON.stringify({ reportId: newId, workspaceId, correlationId }));
              await pool.query(`UPDATE report_runs SET enqueued_at = NOW() WHERE report_id = $1`, [newId]);
            } catch (qErr) {
              // Dual-write protection: enqueued_at remains NULL so 5m sweep recovers it
              logWarn('Fast-path report enqueue failed; sweep will recover', { correlationId, reportId: newId, error: String(qErr) });
            }
          }

          logInfo('Manual report requested', { correlationId, workspaceId, reportId: newId });
          return jsonResponse(202, { report: res.rows[0] }, correlationId);
        }
      }

      // GET /api/workspaces/{workspaceId}/reports/{reportId}/download
      if (method === 'GET' && reportId && path === `/api/workspaces/${workspaceId}/reports/${reportId}/download`) {
        const res = await pool.query<{ status: string; s3_key: string | null; format: string }>(
          `SELECT status, s3_key, format FROM report_runs WHERE report_id = $1 AND workspace_id = $2`,
          [reportId, workspaceId],
        );
        const run = res.rows[0];
        if (!run) return errorResponse(404, 'NOT_FOUND', 'Report not found', correlationId);
        if (run.status !== 'completed' || !run.s3_key) {
          return errorResponse(409, 'REPORT_NOT_READY', `Report status is ${run.status}`, correlationId);
        }
        const bucket = process.env.REPORTS_BUCKET_NAME;
        if (!bucket) return errorResponse(500, 'CONFIG_ERROR', 'REPORTS_BUCKET_NAME is not configured', correlationId);

        const url = await presignFn(bucket, run.s3_key, `reliability-report-${reportId}.${run.format}`);
        return jsonResponse(200, { downloadUrl: url, expiresInSeconds: 300 }, correlationId);
      }

      // DELETE /api/workspaces/{workspaceId}/reports/{reportId}
      if (method === 'DELETE' && reportId && path === `/api/workspaces/${workspaceId}/reports/${reportId}`) {
        if (!hasMinimumRole(role, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can delete reports', correlationId);
        }
        const delRes = await pool.query<{ s3_key: string | null }>(
          `DELETE FROM report_runs WHERE report_id = $1 AND workspace_id = $2 RETURNING s3_key`,
          [reportId, workspaceId],
        );
        const deleted = delRes.rows[0];
        if (!deleted) return errorResponse(404, 'NOT_FOUND', 'Report not found', correlationId);

        const bucket = process.env.REPORTS_BUCKET_NAME;
        if (bucket && deleted.s3_key) {
          await s3Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: deleted.s3_key })).catch((s3Err) => {
            logWarn('Failed to delete report S3 object', { correlationId, reportId, error: String(s3Err) });
          });
        }
        return jsonResponse(200, { deleted: true, reportId }, correlationId);
      }

      // GET / POST /api/workspaces/{workspaceId}/report-schedules
      if (path === `/api/workspaces/${workspaceId}/report-schedules`) {
        if (method === 'GET') {
          const res = await pool.query(
            `SELECT * FROM scheduled_reports WHERE workspace_id = $1 ORDER BY created_at DESC`,
            [workspaceId],
          );
          return jsonResponse(200, { schedules: res.rows }, correlationId);
        }

        if (method === 'POST') {
          if (!hasMinimumRole(role, 'admin')) {
            return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can manage scheduled reports', correlationId);
          }
          const body = parseBody<{
            name?: string;
            serviceId?: string | null;
            format?: string;
            periodDays?: number;
            cronExpr?: string;
            timezone?: string;
          }>(event.body);
          const name = body?.name?.trim();
          const format = body?.format === 'xlsx' ? 'xlsx' : 'csv';
          const periodDays = Number(body?.periodDays ?? 7);
          const cronExpr = body?.cronExpr?.trim() || '';
          const timezone = body?.timezone?.trim() || 'UTC';
          if (!name || !cronExpr || periodDays < 1 || periodDays > 90) {
            return errorResponse(400, 'INVALID_SCHEDULE', 'Valid name, cronExpr, and periodDays (1-90) are required', correlationId);
          }

          let nextRunAt: string;
          try {
            nextRunAt = computeNextRunIso(cronExpr, timezone);
          } catch {
            return errorResponse(400, 'INVALID_CRON_OR_TZ', 'Invalid cron expression or IANA timezone', correlationId);
          }

          const res = await pool.query(
            `INSERT INTO scheduled_reports (workspace_id, service_id, created_by, name, format, period_days, cron_expr, timezone, next_run_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING *`,
            [workspaceId, body?.serviceId || null, authUser.userId, name, format, periodDays, cronExpr, timezone, nextRunAt],
          );
          return jsonResponse(201, { schedule: res.rows[0] }, correlationId);
        }
      }

      if (scheduleId && method === 'DELETE' && path === `/api/workspaces/${workspaceId}/report-schedules/${scheduleId}`) {
        if (!hasMinimumRole(role, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can delete scheduled reports', correlationId);
        }
        const res = await pool.query(
          `DELETE FROM scheduled_reports WHERE workspace_id = $1 AND schedule_id = $2 RETURNING schedule_id`,
          [workspaceId, scheduleId],
        );
        if (!res.rows[0]) return errorResponse(404, 'NOT_FOUND', 'Schedule not found', correlationId);
        return jsonResponse(200, { deleted: true, scheduleId }, correlationId);
      }

      return errorResponse(404, 'NOT_FOUND', 'Route not found', correlationId);
    } catch (err) {
      logError('Report API error', err, { correlationId, workspaceId, userId: authUser.userId });
      return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error', correlationId);
    }
  };
}

export const handler = createReportApiHandler();
