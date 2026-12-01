import crypto from 'node:crypto';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { logError, logInfo } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

export type SendAlertEmailFn = (params: { toEmail: string; subject: string; body: string }) => Promise<void>;

const sesClient = new SESClient({});

async function defaultSendAlertEmail(params: { toEmail: string; subject: string; body: string }): Promise<void> {
  const sender = process.env.SES_SENDER_EMAIL;
  if (!sender) throw new Error('SES_SENDER_EMAIL is required');
  await sesClient.send(
    new SendEmailCommand({
      Source: sender,
      Destination: { ToAddresses: [params.toEmail] },
      ...(process.env.SES_CONFIGURATION_SET ? { ConfigurationSetName: process.env.SES_CONFIGURATION_SET } : {}),
      Message: {
        Subject: { Data: params.subject },
        Body: { Text: { Data: params.body } },
      },
    }),
  );
}

export function createEmailSenderHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  sendEmailFn: SendAlertEmailFn = defaultSendAlertEmail,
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
          email: string;
          email_bounced: boolean;
          title: string;
          body: string;
        }>(
          `UPDATE notification_deliveries nd
           SET status = 'sending', lease_token = $1, locked_at = NOW(), attempts = attempts + 1
           FROM notifications n
           JOIN users u ON u.user_id = n.user_id
           WHERE nd.notification_id = n.notification_id
             AND nd.delivery_id = $2
             AND nd.channel = 'email'
             AND (
               nd.status = 'pending'
               OR (nd.status = 'failed' AND nd.attempts < 3)
               OR (nd.status = 'sending' AND nd.locked_at < NOW() - INTERVAL '5 minutes')
             )
           RETURNING nd.delivery_id, u.email, u.email_bounced, n.title, n.body`,
          [leaseToken, deliveryId],
        );
        const claimed = claimRes.rows[0];
        if (!claimed) continue;

        if (claimed.email_bounced) {
          await pool.query(
            `UPDATE notification_deliveries SET status = 'skipped', last_error = 'User email bounced', lease_token = NULL, locked_at = NULL
             WHERE delivery_id = $1 AND lease_token = $2`,
            [deliveryId, leaseToken],
          );
          continue;
        }

        await sendEmailFn({ toEmail: claimed.email, subject: claimed.title, body: claimed.body });
        await pool.query(
          `UPDATE notification_deliveries SET status = 'sent', sent_at = NOW(), lease_token = NULL, locked_at = NULL
           WHERE delivery_id = $1 AND lease_token = $2`,
          [deliveryId, leaseToken],
        );
        logInfo('Email notification sent', { deliveryId });
      } catch (err) {
        logError('Email sender failed', err, { deliveryId });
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

export const handler = createEmailSenderHandler();
