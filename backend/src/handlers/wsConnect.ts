import type { APIGatewayProxyWebsocketEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { logError, logInfo } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

export function createWsConnectHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
  return async function handler(
    event: APIGatewayProxyWebsocketEventV2 & { requestContext: { authorizer?: { userId?: string } } },
  ): Promise<APIGatewayProxyStructuredResultV2> {
    const connectionId = event.requestContext.connectionId;
    const userId = event.requestContext.authorizer?.userId;
    if (!connectionId || !userId) {
      return { statusCode: 401, body: 'Unauthorized' };
    }
    try {
      const pool = await getPoolFn();
      await pool.query(
        `INSERT INTO ws_connections (connection_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (connection_id) DO UPDATE SET user_id = EXCLUDED.user_id, connected_at = NOW()`,
        [connectionId, userId],
      );
      logInfo('WebSocket connected', { userId });
      return { statusCode: 200, body: 'Connected' };
    } catch (err) {
      logError('WebSocket $connect error', err, { userId });
      return { statusCode: 500, body: 'Internal Server Error' };
    }
  };
}

export const handler = createWsConnectHandler();
