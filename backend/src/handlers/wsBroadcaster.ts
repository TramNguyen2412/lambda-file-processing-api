import crypto from 'node:crypto';
import { ApiGatewayManagementApiClient, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { logError, logInfo } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

export type PostWsFn = (connectionId: string, data: string) => Promise<void>;

let mgmtClient: ApiGatewayManagementApiClient | null = null;
function getMgmtClient(): ApiGatewayManagementApiClient {
  if (!mgmtClient) {
    const endpoint = process.env.WS_MANAGEMENT_ENDPOINT;
    if (!endpoint) throw new Error('WS_MANAGEMENT_ENDPOINT is required');
    mgmtClient = new ApiGatewayManagementApiClient({ endpoint });
  }
  return mgmtClient;
}

async function defaultPostWs(connectionId: string, data: string): Promise<void> {
  await getMgmtClient().send(
    new PostToConnectionCommand({
      ConnectionId: connectionId,
      Data: Buffer.from(data, 'utf8'),
    }),
  );
}

export function createWsBroadcasterHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  postWsFn: PostWsFn = defaultPostWs,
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
             AND nd.channel = 'ws'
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

        const connRes = await pool.query<{ connection_id: string }>(
          `SELECT connection_id FROM ws_connections WHERE user_id = $1`,
          [claimed.user_id],
        );

        if (connRes.rows.length === 0) {
          await pool.query(
            `UPDATE notification_deliveries SET status = 'skipped', lease_token = NULL, locked_at = NULL
             WHERE delivery_id = $1 AND lease_token = $2`,
            [deliveryId, leaseToken],
          );
          continue;
        }

        const payload = JSON.stringify({
          notificationId: claimed.notification_id,
          workspaceId: claimed.workspace_id,
          type: claimed.type,
          title: claimed.title,
          body: claimed.body,
          metadata: claimed.metadata,
        });

        for (const conn of connRes.rows) {
          try {
            await postWsFn(conn.connection_id, payload);
          } catch (wsErr: unknown) {
            const statusCode = (wsErr as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
            if (statusCode === 410) {
              await pool.query(`DELETE FROM ws_connections WHERE connection_id = $1`, [conn.connection_id]);
            } else {
              throw wsErr;
            }
          }
        }

        await pool.query(
          `UPDATE notification_deliveries SET status = 'sent', sent_at = NOW(), lease_token = NULL, locked_at = NULL
           WHERE delivery_id = $1 AND lease_token = $2`,
          [deliveryId, leaseToken],
        );
        logInfo('WS notification delivered', { deliveryId, userId: claimed.user_id });
      } catch (err) {
        logError('WS broadcaster failed', err, { deliveryId });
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

export const handler = createWsBroadcasterHandler();
