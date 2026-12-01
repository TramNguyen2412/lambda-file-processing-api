import type { APIGatewayAuthorizerResult, APIGatewayRequestAuthorizerEventV2 } from 'aws-lambda';
import { logError, logInfo } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildPolicy(principalId: string, effect: 'Allow' | 'Deny', resource: string, userId?: string): APIGatewayAuthorizerResult {
  return {
    principalId,
    policyDocument: {
      Version: '2012-10-17',
      Statement: [{ Action: 'execute-api:Invoke', Effect: effect, Resource: resource }],
    },
    ...(effect === 'Allow' && userId ? { context: { userId } } : {}),
  };
}

export function createWsAuthorizerHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
  return async function handler(
    event: APIGatewayRequestAuthorizerEventV2 & { methodArn?: string },
  ): Promise<APIGatewayAuthorizerResult> {
    const resource = event.methodArn || event.routeArn || '*';
    const ticket = event.queryStringParameters?.ticket?.trim() || '';
    if (!UUID_REGEX.test(ticket)) {
      return buildPolicy('anonymous', 'Deny', resource);
    }

    try {
      const pool = await getPoolFn();
      const res = await pool.query<{ user_id: string }>(
        `UPDATE ws_tickets
         SET used_at = NOW()
         WHERE ticket_id = $1
           AND used_at IS NULL
           AND expires_at > NOW()
         RETURNING user_id`,
        [ticket],
      );
      const row = res.rows[0];
      if (!row) {
        return buildPolicy('anonymous', 'Deny', resource);
      }

      logInfo('WebSocket authorizer allowed connection', { userId: row.user_id });
      return buildPolicy(row.user_id, 'Allow', resource, row.user_id);
    } catch (err) {
      logError('WebSocket authorizer error', err);
      return buildPolicy('anonymous', 'Deny', resource);
    }
  };
}

export const handler = createWsAuthorizerHandler();
