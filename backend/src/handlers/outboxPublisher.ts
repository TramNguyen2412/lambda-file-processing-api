import crypto from 'node:crypto';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { logError, logInfo } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

export interface OutboxRow {
  id: number;
  event_id: string;
  workspace_id: string | null;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
}

export type PublishSnsFn = (params: {
  topicArn: string;
  eventType: string;
  message: string;
}) => Promise<void>;

export type RequeueDeliveryFn = (queueUrl: string, body: string) => Promise<void>;

const snsClient = new SNSClient({});
const sqsClient = new SQSClient({});

async function defaultPublishSns(params: {
  topicArn: string;
  eventType: string;
  message: string;
}): Promise<void> {
  await snsClient.send(
    new PublishCommand({
      TopicArn: params.topicArn,
      Message: params.message,
      MessageAttributes: {
        event_type: {
          DataType: 'String',
          StringValue: params.eventType,
        },
      },
    }),
  );
}

async function defaultRequeueDelivery(queueUrl: string, body: string): Promise<void> {
  await sqsClient.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }));
}

export function createOutboxPublisherHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  publishFn: PublishSnsFn = defaultPublishSns,
  requeueDeliveryFn: RequeueDeliveryFn = defaultRequeueDelivery,
) {
  return async function handler(): Promise<{ claimed: number; published: number; failed: number; recoveredDeliveries: number }> {
    const topicArn = process.env.DOMAIN_EVENTS_TOPIC_ARN;
    if (!topicArn) {
      throw new Error('DOMAIN_EVENTS_TOPIC_ARN is required');
    }

    const leaseToken = crypto.randomUUID();
    const pool = await getPoolFn();

    const claimed = await withTransaction(pool, async (client) => {
      const res = await client.query<OutboxRow>(
        `WITH batch AS (
           SELECT id
           FROM outbox
           WHERE (status = 'pending' OR (status = 'failed' AND attempts < 5))
             AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '5 minutes')
           ORDER BY created_at ASC
           LIMIT 50
           FOR UPDATE SKIP LOCKED
         )
         UPDATE outbox o
         SET lease_token = $1,
             locked_at = NOW(),
             updated_at = NOW()
         FROM batch
         WHERE o.id = batch.id
         RETURNING o.id, o.event_id, o.workspace_id, o.aggregate_type, o.aggregate_id, o.event_type, o.payload`,
        [leaseToken],
      );
      return res.rows;
    });

    let published = 0;
    let failed = 0;

    for (const row of claimed) {
      try {
        await publishFn({
          topicArn,
          eventType: row.event_type,
          message: JSON.stringify({
            eventId: row.event_id,
            workspaceId: row.workspace_id,
            aggregateType: row.aggregate_type,
            aggregateId: row.aggregate_id,
            eventType: row.event_type,
            payload: row.payload,
          }),
        });

        await pool.query(
          `UPDATE outbox
           SET status = 'published',
               published_at = NOW(),
               lease_token = NULL,
               locked_at = NULL,
               updated_at = NOW()
           WHERE id = $1 AND lease_token = $2`,
          [row.id, leaseToken],
        );
        published++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logError('Outbox SNS publish failed', err, { eventId: row.event_id, eventType: row.event_type });
        await pool.query(
          `UPDATE outbox
           SET status = 'failed',
               attempts = attempts + 1,
               last_error = $1,
               lease_token = NULL,
               locked_at = NULL,
               updated_at = NOW()
           WHERE id = $2 AND lease_token = $3`,
          [msg.slice(0, 500), row.id, leaseToken],
        );
        failed++;
      }
    }

    // Phase C: Recover stuck 'pending' (>1 min) or expired 'sending' (>5 min) notification_deliveries
    let recoveredDeliveries = 0;
    const queueByChannel: Record<string, string | undefined> = {
      ws: process.env.WS_DELIVERY_QUEUE_URL,
      email: process.env.EMAIL_DELIVERY_QUEUE_URL,
      push: process.env.PUSH_DELIVERY_QUEUE_URL,
    };
    if (queueByChannel.ws || queueByChannel.email || queueByChannel.push) {
      const stuckRes = await pool.query<{ delivery_id: string; notification_id: string; channel: string }>(
        `SELECT delivery_id, notification_id, channel
         FROM notification_deliveries
         WHERE (status = 'pending' AND created_at < NOW() - INTERVAL '1 minute')
            OR (status = 'sending' AND locked_at < NOW() - INTERVAL '5 minutes')
         ORDER BY created_at ASC
         LIMIT 50`,
      );
      for (const d of stuckRes.rows) {
        const qUrl = queueByChannel[d.channel];
        if (!qUrl) continue;
        try {
          await requeueDeliveryFn(qUrl, JSON.stringify({ deliveryId: d.delivery_id, notificationId: d.notification_id, channel: d.channel }));
          recoveredDeliveries++;
        } catch (qErr) {
          logError('Delivery recovery enqueue failed', qErr, { deliveryId: d.delivery_id, channel: d.channel });
        }
      }
    }

    logInfo('Outbox publisher run completed', { claimed: claimed.length, published, failed, recoveredDeliveries });
    return { claimed: claimed.length, published, failed, recoveredDeliveries };
  };
}

export const handler = createOutboxPublisherHandler();
