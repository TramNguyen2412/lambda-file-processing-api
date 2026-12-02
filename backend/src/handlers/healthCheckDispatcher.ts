import crypto from 'node:crypto';
import { SQSClient, SendMessageBatchCommand, SendMessageBatchRequestEntry } from '@aws-sdk/client-sqs';
import { logError, logInfo } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

export interface DispatchedMonitor {
  monitor_id: string;
  workspace_id: string;
}

export type SendSqsBatchFn = (
  queueUrl: string,
  entries: SendMessageBatchRequestEntry[],
) => Promise<{ failedIds: string[] }>;

const sqsClient = new SQSClient({});

async function defaultSendSqsBatch(
  queueUrl: string,
  entries: SendMessageBatchRequestEntry[],
): Promise<{ failedIds: string[] }> {
  const res = await sqsClient.send(
    new SendMessageBatchCommand({
      QueueUrl: queueUrl,
      Entries: entries,
    }),
  );
  return {
    failedIds: (res.Failed || []).map((f) => f.Id || '').filter(Boolean),
  };
}

export function createHealthCheckDispatcherHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  sendBatchFn: SendSqsBatchFn = defaultSendSqsBatch,
) {
  return async function handler(): Promise<{ claimed: number; enqueued: number; compensated: number }> {
    const queueUrl = process.env.HEALTH_CHECK_QUEUE_URL;
    if (!queueUrl) {
      throw new Error('HEALTH_CHECK_QUEUE_URL is required');
    }

    const correlationId = crypto.randomUUID();
    const leaseToken = crypto.randomUUID();
    const pool = await getPoolFn();

    const claimed = await withTransaction(pool, async (client) => {
      const res = await client.query<DispatchedMonitor>(
        `WITH due AS (
           SELECT monitor_id
           FROM monitors
           WHERE monitor_status = 'active'
             AND next_check_at <= NOW()
             AND (in_flight = FALSE OR last_dispatched_at < NOW() - INTERVAL '5 minutes')
           ORDER BY next_check_at ASC
           LIMIT 50
           FOR UPDATE SKIP LOCKED
         )
         UPDATE monitors m
         SET in_flight = TRUE,
             dispatch_lease_token = $1,
             last_dispatched_at = NOW(),
             next_check_at = CASE
               WHEN m.next_check_at + (m.interval_seconds || ' seconds')::interval > NOW() + INTERVAL '10 seconds'
                 THEN m.next_check_at + (m.interval_seconds || ' seconds')::interval
               ELSE NOW() + (GREATEST(m.interval_seconds - 5, 10) || ' seconds')::interval
             END,
             updated_at = NOW()
         FROM due
         WHERE m.monitor_id = due.monitor_id
         RETURNING m.monitor_id, m.workspace_id`,
        [leaseToken],
      );
      return res.rows;
    });

    if (claimed.length === 0) {
      return { claimed: 0, enqueued: 0, compensated: 0 };
    }

    const failedMonitorIds: string[] = [];
    let enqueued = 0;

    // SQS SendMessageBatch supports up to 10 entries per request
    for (let i = 0; i < claimed.length; i += 10) {
      const chunk = claimed.slice(i, i + 10);
      const entries: SendMessageBatchRequestEntry[] = chunk.map((m) => ({
        Id: m.monitor_id,
        MessageBody: JSON.stringify({
          monitorId: m.monitor_id,
          workspaceId: m.workspace_id,
          leaseToken,
          correlationId,
        }),
      }));

      try {
        const result = await sendBatchFn(queueUrl, entries);
        const failedSet = new Set(result.failedIds);
        enqueued += chunk.length - failedSet.size;
        failedMonitorIds.push(...result.failedIds);
      } catch (err) {
        logError('SQS SendMessageBatch threw error; compensating batch', err, { correlationId });
        failedMonitorIds.push(...chunk.map((m) => m.monitor_id));
      }
    }

    if (failedMonitorIds.length > 0) {
      await pool.query(
        `UPDATE monitors
         SET in_flight = FALSE,
             dispatch_lease_token = NULL,
             next_check_at = NOW(),
             updated_at = NOW()
         WHERE monitor_id = ANY($1::uuid[])
           AND dispatch_lease_token = $2`,
        [failedMonitorIds, leaseToken],
      );
    }

    logInfo('Health check dispatch completed', {
      correlationId,
      claimed: claimed.length,
      enqueued,
      compensated: failedMonitorIds.length,
    });

    return { claimed: claimed.length, enqueued, compensated: failedMonitorIds.length };
  };
}

export const handler = createHealthCheckDispatcherHandler();
