import crypto from 'node:crypto';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { logError, logInfo } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

export type SendPushFn = (params: {
  endpointArn: string | null;
  token: string;
  title: string;
  body: string;
  data: Record<string, string>;
  silent: boolean;
}) => Promise<void>;

const snsClient = new SNSClient({});

async function defaultSendPush(params: {
  endpointArn: string | null;
  token: string;
  title: string;
  body: string;
  data: Record<string, string>;
  silent: boolean;
}): Promise<void> {
  if (!params.endpointArn) {
    throw new Error('Missing SNS Platform Endpoint ARN for device token');
  }
  const v1Message = params.silent
    ? { data: params.data, android: { priority: 'HIGH' } }
    : { notification: { title: params.title, body: params.body }, data: params.data, android: { priority: 'HIGH' } };
  const fcmPayload = { fcmV1Message: { message: v1Message } };

  await snsClient.send(
    new PublishCommand({
      TargetArn: params.endpointArn,
      MessageStructure: 'json',
      Message: JSON.stringify({
        default: params.body,
        GCM: JSON.stringify(fcmPayload),
      }),
    }),
  );
}

export function createPushSenderHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  sendPushFn: SendPushFn = defaultSendPush,
) {
  return async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
    const failures: SQSBatchItemFailure[] = [];
    const pool = await getPoolFn();

    for (const record of event.Records) {
      let deliveryId = '';
      const leaseToken = crypto.randomUUID();
      try {
        const msg = JSON.parse(record.body) as { deliveryId?: string };
        deliveryId = msg.deliveryId || '';
        if (!deliveryId) continue;

        const claimRes = await pool.query<{
          delivery_id: string;
          notification_id: string;
          user_id: string;
          workspace_id: string;
          type: string;
          title: string;
          body: string;
          metadata: Record<string, unknown>;
        }>(
          `UPDATE notification_deliveries nd
           SET status = 'sending', lease_token = $1, locked_at = NOW(), attempts = attempts + 1
           FROM notifications n
           WHERE nd.notification_id = n.notification_id
             AND nd.delivery_id = $2
             AND nd.channel = 'push'
             AND (
               nd.status = 'pending'
               OR (nd.status = 'failed' AND nd.attempts < 3)
               OR (nd.status = 'sending' AND nd.locked_at < NOW() - INTERVAL '5 minutes')
             )
           RETURNING nd.delivery_id, n.notification_id, n.user_id, n.workspace_id, n.type, n.title, n.body, n.metadata`,
          [leaseToken, deliveryId],
        );
        const claimed = claimRes.rows[0];
        if (!claimed) continue;

        const devRes = await pool.query<{ device_id: string; token: string; endpoint_arn: string | null }>(
          `SELECT device_id, token, endpoint_arn FROM device_tokens WHERE user_id = $1 AND is_active = TRUE`,
          [claimed.user_id],
        );

        if (devRes.rows.length === 0) {
          await pool.query(
            `UPDATE notification_deliveries SET status = 'skipped', lease_token = NULL, locked_at = NULL
             WHERE delivery_id = $1 AND lease_token = $2`,
            [deliveryId, leaseToken],
          );
          continue;
        }

        const isSilent = claimed.type === 'MONITOR_STATUS_CHANGED';
        for (const dev of devRes.rows) {
          try {
            await sendPushFn({
              endpointArn: dev.endpoint_arn,
              token: dev.token,
              title: claimed.title,
              body: claimed.body,
              silent: isSilent,
              data: {
                notificationId: claimed.notification_id,
                workspaceId: claimed.workspace_id,
                type: claimed.type,
                incidentId: String(claimed.metadata?.incidentId || ''),
              },
            });
          } catch (pushErr: unknown) {
            const errName = (pushErr as { name?: string; message?: string })?.name || '';
            const errMsg = (pushErr as { message?: string })?.message || '';
            if (errName.includes('EndpointDisabled') || errMsg.includes('UNREGISTERED') || errMsg.includes('INVALID_ARGUMENT')) {
              await pool.query(`UPDATE device_tokens SET is_active = FALSE, updated_at = NOW() WHERE device_id = $1`, [dev.device_id]);
            } else {
              throw pushErr;
            }
          }
        }

        await pool.query(
          `UPDATE notification_deliveries SET status = 'sent', sent_at = NOW(), lease_token = NULL, locked_at = NULL
           WHERE delivery_id = $1 AND lease_token = $2`,
          [deliveryId, leaseToken],
        );
        logInfo('Push notification sent', { deliveryId, userId: claimed.user_id });
      } catch (err) {
        logError('Push sender failed', err, { deliveryId });
        if (deliveryId) {
          await pool.query(
            `UPDATE notification_deliveries SET status = 'failed', last_error = $1, lease_token = NULL, locked_at = NULL
             WHERE delivery_id = $2 AND lease_token = $3`,
            [String(err).slice(0, 500), deliveryId, leaseToken],
          ).catch(() => {});
        }
        failures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures: failures };
  };
}

export const handler = createPushSenderHandler();
