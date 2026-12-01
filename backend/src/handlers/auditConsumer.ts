import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { logError, logWarn } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

interface DomainEventEnvelope {
  eventId?: string;
  workspaceId?: string | null;
  aggregateId?: string;
  eventType?: string;
  payload?: Record<string, unknown>;
}

function unwrapSnsMessage(body: string): DomainEventEnvelope {
  const parsed = JSON.parse(body) as { Message?: string } & DomainEventEnvelope;
  if (typeof parsed.Message === 'string') {
    return JSON.parse(parsed.Message) as DomainEventEnvelope;
  }
  return parsed;
}

export function createAuditConsumerHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
  return async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
    const failures: SQSBatchItemFailure[] = [];
    const pool = await getPoolFn();

    for (const record of event.Records) {
      try {
        const evt = unwrapSnsMessage(record.body);
        if (!evt.eventId || !evt.eventType) {
          logWarn('Audit consumer skipping malformed event', { messageId: record.messageId });
          continue;
        }

        await withTransaction(pool, async (client) => {
          const dedupRes = await client.query(
            `INSERT INTO consumer_processed_events (consumer_name, event_id)
             VALUES ('audit-consumer', $1)
             ON CONFLICT (consumer_name, event_id) DO NOTHING
             RETURNING event_id`,
            [evt.eventId],
          );
          if (dedupRes.rows.length === 0) {
            return; // Already processed
          }

          await client.query(
            `INSERT INTO audit_logs (workspace_id, event_type, aggregate_id, message)
             VALUES ($1, $2, $3, $4)`,
            [
              evt.workspaceId || null,
              evt.eventType,
              evt.aggregateId || null,
              JSON.stringify(evt.payload || {}).slice(0, 1000),
            ],
          );
        });
      } catch (err) {
        logError('Audit consumer failed', err, { messageId: record.messageId });
        failures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures: failures };
  };
}

export const handler = createAuditConsumerHandler();
