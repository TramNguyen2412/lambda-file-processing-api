import { SNSClient, CreatePlatformEndpointCommand, SetEndpointAttributesCommand } from '@aws-sdk/client-sns';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ensureUser, extractAuthUser, getCorrelationId, getWorkspaceRole } from '../layer/auth';
import { logError, logInfo } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import { errorResponse, jsonResponse } from '../layer/responseBuilder';
import type { PoolLike } from './workspaceApi';

const snsClient = new SNSClient({});

function parseBody<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function createNotificationApiHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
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
    const notificationId = event.pathParameters?.notificationId;

    try {
      const pool = await getPoolFn();
      await ensureUser(pool, authUser);

      // GET /api/notifications
      if (method === 'GET' && path === '/api/notifications') {
        const res = await pool.query(
          `SELECT notification_id, workspace_id, type, title, body, metadata, read_at, created_at
           FROM notifications
           WHERE user_id = $1
           ORDER BY created_at DESC
           LIMIT 50`,
          [authUser.userId],
        );
        return jsonResponse(200, { notifications: res.rows }, correlationId);
      }

      // POST /api/notifications/read-all
      if (method === 'POST' && path === '/api/notifications/read-all') {
        const res = await pool.query(
          `UPDATE notifications SET read_at = NOW()
           WHERE user_id = $1 AND read_at IS NULL`,
          [authUser.userId],
        );
        return jsonResponse(200, { readAll: true, updated: res.rowCount || 0 }, correlationId);
      }

      // POST /api/notifications/{notificationId}/read
      if (method === 'POST' && notificationId && path === `/api/notifications/${notificationId}/read`) {
        await pool.query(
          `UPDATE notifications SET read_at = COALESCE(read_at, NOW())
           WHERE notification_id = $1 AND user_id = $2`,
          [notificationId, authUser.userId],
        );
        return jsonResponse(200, { read: true, notificationId }, correlationId);
      }

      // GET / PUT /api/workspaces/{workspaceId}/notification-preferences
      if (workspaceId && path === `/api/workspaces/${workspaceId}/notification-preferences`) {
        const role = await getWorkspaceRole(pool, workspaceId, authUser.userId);
        if (!role) return errorResponse(403, 'FORBIDDEN', 'Not a member of this workspace', correlationId);

        if (method === 'GET') {
          const res = await pool.query(
            `SELECT ws_enabled, email_enabled, push_enabled FROM notification_preferences
             WHERE user_id = $1 AND workspace_id = $2`,
            [authUser.userId, workspaceId],
          );
          return jsonResponse(
            200,
            { preferences: res.rows[0] || { ws_enabled: true, email_enabled: true, push_enabled: true } },
            correlationId,
          );
        }
        if (method === 'PUT') {
          const body = parseBody<{ wsEnabled?: boolean; emailEnabled?: boolean; pushEnabled?: boolean }>(event.body);
          await pool.query(
            `INSERT INTO notification_preferences (user_id, workspace_id, ws_enabled, email_enabled, push_enabled)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (user_id, workspace_id) DO UPDATE
               SET ws_enabled = EXCLUDED.ws_enabled,
                   email_enabled = EXCLUDED.email_enabled,
                   push_enabled = EXCLUDED.push_enabled`,
            [authUser.userId, workspaceId, body?.wsEnabled ?? true, body?.emailEnabled ?? true, body?.pushEnabled ?? true],
          );
          return jsonResponse(200, { updated: true }, correlationId);
        }
      }

      // POST /api/devices/register
      if (method === 'POST' && path === '/api/devices/register') {
        const body = parseBody<{ token?: string; platform?: string }>(event.body);
        const token = body?.token?.trim();
        const platform = body?.platform === 'ios' ? 'ios' : 'android';
        if (!token) {
          return errorResponse(400, 'INVALID_TOKEN', 'Device FCM token is required', correlationId);
        }

        let endpointArn: string | null = null;
        const appArn = process.env.SNS_PLATFORM_APP_ARN;
        if (appArn) {
          try {
            const epRes = await snsClient.send(
              new CreatePlatformEndpointCommand({
                PlatformApplicationArn: appArn,
                Token: token,
                CustomUserData: authUser.userId,
              }),
            );
            endpointArn = epRes.EndpointArn || null;
          } catch (snsErr) {
            const msg = snsErr instanceof Error ? snsErr.message : String(snsErr);
            const match = msg.match(/arn:aws:sns:[^\s,;]+/);
            if (match) {
              endpointArn = match[0];
              await snsClient.send(
                new SetEndpointAttributesCommand({
                  EndpointArn: endpointArn,
                  Attributes: {
                    Token: token,
                    Enabled: 'true',
                    CustomUserData: authUser.userId,
                  },
                }),
              );
            } else {
              throw snsErr;
            }
          }
        }

        await pool.query(
          `INSERT INTO device_tokens (user_id, platform, token, endpoint_arn, is_active, updated_at)
           VALUES ($1, $2, $3, $4, TRUE, NOW())
           ON CONFLICT (token) DO UPDATE
             SET user_id = EXCLUDED.user_id,
                 endpoint_arn = COALESCE(EXCLUDED.endpoint_arn, device_tokens.endpoint_arn),
                 is_active = TRUE,
                 updated_at = NOW()`,
          [authUser.userId, platform, token, endpointArn],
        );
        logInfo('Device token registered', { correlationId, userId: authUser.userId, platform });
        return jsonResponse(200, { registered: true, platform }, correlationId);
      }

      return errorResponse(404, 'NOT_FOUND', 'Route not found', correlationId);
    } catch (err) {
      logError('Notification API error', err, { correlationId, userId: authUser.userId });
      return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error', correlationId);
    }
  };
}

export const handler = createNotificationApiHandler();
