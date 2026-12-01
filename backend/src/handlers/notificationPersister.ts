import crypto from 'node:crypto';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { logError, logInfo, logWarn } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

export type SendQueueMessageFn = (queueUrl: string, body: string) => Promise<void>;

const sqsClient = new SQSClient({});

async function defaultSendQueueMessage(queueUrl: string, body: string): Promise<void> {
  await sqsClient.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }));
}

interface DomainEvent {
  eventId?: string;
  workspaceId?: string;
  eventType?: string;
  payload?: {
    title?: string;
    monitorName?: string;
    newState?: string;
    severity?: string;
    escalateToRole?: string;
    targetUserIds?: string[];
    incidentId?: string;
  };
}

function unwrapSns(body: string): DomainEvent {
  const parsed = JSON.parse(body) as { Message?: string } & DomainEvent;
  return typeof parsed.Message === 'string' ? (JSON.parse(parsed.Message) as DomainEvent) : parsed;
}

function buildCopy(evt: DomainEvent): { title: string; body: string } {
  const p = evt.payload || {};
  switch (evt.eventType) {
    case 'INCIDENT_CREATED':
      return { title: `[${(p.severity || 'sev2').toUpperCase()}] ${p.title || 'New Incident'}`, body: 'An incident has been opened and requires attention.' };
    case 'INCIDENT_RESOLVED':
      return { title: `Resolved: ${p.title || 'Incident'}`, body: 'The incident has been marked as resolved.' };
    case 'INCIDENT_ESCALATED':
      return { title: `ESCALATED: ${p.title || 'Unacknowledged Incident'}`, body: `Escalated to ${p.escalateToRole || 'admin'} after unacknowledged timeout.` };
    case 'INCIDENT_ASSIGNED':
      return { title: 'Incident Assigned to You', body: 'You have been assigned to respond to an active incident.' };
    case 'INCIDENT_MENTIONED':
      return { title: 'You were @mentioned in an incident', body: 'A teammate mentioned you in an incident comment.' };
    default:
      return { title: `Monitor ${p.monitorName || ''} → ${p.newState || 'updated'}`, body: 'Monitor health state changed.' };
  }
}

export function createNotificationPersisterHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  sendMsgFn: SendQueueMessageFn = defaultSendQueueMessage,
) {
  return async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
    const failures: SQSBatchItemFailure[] = [];
    const pool = await getPoolFn();

    const queueByChannel: Record<string, string | undefined> = {
      ws: process.env.WS_DELIVERY_QUEUE_URL,
      email: process.env.EMAIL_DELIVERY_QUEUE_URL,
      push: process.env.PUSH_DELIVERY_QUEUE_URL,
    };

    for (const record of event.Records) {
      try {
        const evt = unwrapSns(record.body);
        if (!evt.eventId || !evt.workspaceId || !evt.eventType) {
          logWarn('Notification persister skipping malformed event', { messageId: record.messageId });
          continue;
        }

        const copy = buildCopy(evt);
        const createdDeliveries: Array<{ deliveryId: string; notificationId: string; channel: string }> = [];

        await withTransaction(pool, async (client) => {
          let recipientIds: string[] = [];
          if (Array.isArray(evt.payload?.targetUserIds) && evt.payload.targetUserIds.length > 0) {
            recipientIds = evt.payload.targetUserIds;
          } else if (evt.eventType === 'INCIDENT_ESCALATED' && evt.payload?.escalateToRole) {
            const r = await client.query<{ user_id: string }>(
              `SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND role = ANY($2::text[])`,
              [evt.workspaceId, evt.payload.escalateToRole === 'owner' ? ['owner'] : ['admin', 'owner']],
            );
            recipientIds = r.rows.map((x) => x.user_id);
          } else {
            const r = await client.query<{ user_id: string }>(
              `SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND role IN ('owner','admin','responder')`,
              [evt.workspaceId],
            );
            recipientIds = r.rows.map((x) => x.user_id);
          }

          for (const userId of recipientIds) {
            const nRes = await client.query<{ notification_id: string }>(
              `INSERT INTO notifications (workspace_id, user_id, source_event_id, type, title, body, metadata)
               VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
               ON CONFLICT (user_id, source_event_id) DO NOTHING
               RETURNING notification_id`,
              [
                evt.workspaceId,
                userId,
                evt.eventId,
                evt.eventType,
                copy.title,
                copy.body,
                JSON.stringify(evt.payload || {}),
              ],
            );
            const notif = nRes.rows[0];
            if (!notif) continue;

            const prefRes = await client.query<{ ws_enabled: boolean; email_enabled: boolean; push_enabled: boolean }>(
              `SELECT ws_enabled, email_enabled, push_enabled
               FROM notification_preferences
               WHERE user_id = $1 AND workspace_id = $2`,
              [userId, evt.workspaceId],
            );
            const pref = prefRes.rows[0] || { ws_enabled: true, email_enabled: true, push_enabled: true };
            const channels: string[] = [];
            if (pref.ws_enabled) channels.push('ws');
            if (pref.email_enabled) channels.push('email');
            if (pref.push_enabled) channels.push('push');

            for (const channel of channels) {
              const dRes = await client.query<{ delivery_id: string }>(
                `INSERT INTO notification_deliveries (notification_id, channel, status)
                 VALUES ($1, $2, 'pending')
                 ON CONFLICT (notification_id, channel) DO NOTHING
                 RETURNING delivery_id`,
                [notif.notification_id, channel],
              );
              if (dRes.rows[0]) {
                createdDeliveries.push({
                  deliveryId: dRes.rows[0].delivery_id,
                  notificationId: notif.notification_id,
                  channel,
                });
              }
            }
          }
        });

        // Best-effort fast-path enqueue; outbox-publisher 1m sweep recovers any missed 'pending' deliveries
        for (const d of createdDeliveries) {
          const qUrl = queueByChannel[d.channel];
          if (!qUrl) continue;
          try {
            await sendMsgFn(qUrl, JSON.stringify({ deliveryId: d.deliveryId, notificationId: d.notificationId, channel: d.channel, traceId: crypto.randomUUID() }));
          } catch (qErr) {
            logWarn('Fast-path delivery enqueue failed; 1m sweep will recover', { deliveryId: d.deliveryId, channel: d.channel, error: String(qErr) });
          }
        }

        logInfo('Persisted notification and deliveries', { eventId: evt.eventId, deliveries: createdDeliveries.length });
      } catch (err) {
        logError('Notification persister failed', err, { messageId: record.messageId });
        failures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures: failures };
  };
}

export const handler = createNotificationPersisterHandler();
