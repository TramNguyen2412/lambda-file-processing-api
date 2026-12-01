import type { APIGatewayProxyWebsocketEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { logError } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

export function createWsDisconnectHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
  return async function handler(event: APIGatewayProxyWebsocketEventV2): Promise<APIGatewayProxyStructuredResultV2> {
    const connectionId = event.requestContext.connectionId;
    if (!connectionId) return { statusCode: 200, body: 'OK' };
    try {
      const pool = await getPoolFn();
      await pool.query(`DELETE FROM ws_connections WHERE connection_id = $1`, [connectionId]);
      return { statusCode: 200, body: 'Disconnected' };
    } catch (err) {
      logError('WebSocket $disconnect error', err);
      return { statusCode: 500, body: 'Internal Server Error' };
    }
  };
}

export const handler = createWsDisconnectHandler();
