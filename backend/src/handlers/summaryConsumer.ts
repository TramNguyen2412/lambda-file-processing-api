import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { logError, logWarn } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

interface MonitorEventEnvelope {
  eventId?: string;
  workspaceId?: string;
  eventType?: string;
  payload?: {
    serviceId?: string;
    checkStatus?: string;
    responseMs?: number;
  };
}

function unwrapSnsMessage(body: string): MonitorEventEnvelope {
  const parsed = JSON.parse(body) as { Message?: string } & MonitorEventEnvelope;
  if (typeof parsed.Message === 'string') {
    return JSON.parse(parsed.Message) as MonitorEventEnvelope;
  }
  return parsed;
}

export function createSummaryConsumerHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
  return async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
    const failures: SQSBatchItemFailure[] = [];
    const pool = await getPoolFn();

    for (const record of event.Records) {
      try {
        const evt = unwrapSnsMessage(record.body);
        if (!evt.eventId || !evt.workspaceId || !evt.payload?.serviceId) {
          logWarn('Summary consumer skipping non-service event', { messageId: record.messageId });
          continue;
        }

        await withTransaction(pool, async (client) => {
          const dedupRes = await client.query(
            `INSERT INTO consumer_processed_events (consumer_name, event_id)
             VALUES ('summary-consumer', $1)
             ON CONFLICT (consumer_name, event_id) DO NOTHING
             RETURNING event_id`,
            [evt.eventId],
          );
          if (dedupRes.rows.length === 0) {
            return; // Idempotent skip
          }

          const isFailed = evt.payload?.checkStatus === 'failure' || evt.payload?.checkStatus === 'timeout' ? 1 : 0;
          const responseMs = typeof evt.payload?.responseMs === 'number' ? Math.round(evt.payload.responseMs) : null;

          await client.query(
            `INSERT INTO daily_service_summaries (summary_date, service_id, workspace_id, total_checks, failed_checks, avg_response_ms)
             VALUES (CURRENT_DATE, $1, $2, 1, $3, $4)
             ON CONFLICT (summary_date, service_id) DO UPDATE
               SET total_checks = daily_service_summaries.total_checks + 1,
                   failed_checks = daily_service_summaries.failed_checks + EXCLUDED.failed_checks,
                   avg_response_ms = COALESCE(
                     CASE
                       WHEN EXCLUDED.avg_response_ms IS NULL THEN daily_service_summaries.avg_response_ms
                       WHEN daily_service_summaries.avg_response_ms IS NULL THEN EXCLUDED.avg_response_ms
                       ELSE ((daily_service_summaries.avg_response_ms * daily_service_summaries.total_checks) + EXCLUDED.avg_response_ms)
                            / (daily_service_summaries.total_checks + 1)
                     END,
                     daily_service_summaries.avg_response_ms
                   ),
                   updated_at = NOW()`,
            [evt.payload!.serviceId, evt.workspaceId, isFailed, responseMs],
          );
        });
      } catch (err) {
        logError('Summary consumer failed', err, { messageId: record.messageId });
        failures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures: failures };
  };
}

export const handler = createSummaryConsumerHandler();
