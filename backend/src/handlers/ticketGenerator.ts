import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ensureUser, extractAuthUser, getCorrelationId } from '../layer/auth';
import { logError, logInfo } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import { errorResponse, jsonResponse } from '../layer/responseBuilder';
import type { PoolLike } from './workspaceApi';

export function createTicketGeneratorHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
  return async function handler(
    event: APIGatewayProxyEventV2WithJWTAuthorizer,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    const correlationId = getCorrelationId(event);
    const authUser = extractAuthUser(event);
    if (!authUser) {
      return errorResponse(401, 'UNAUTHORIZED', 'Missing or invalid Cognito JWT claims', correlationId);
    }

    try {
      const pool = await getPoolFn();
      await ensureUser(pool, authUser);

      const res = await pool.query<{ ticket_id: string; expires_at: string }>(
        `INSERT INTO ws_tickets (user_id, expires_at)
         VALUES ($1, NOW() + INTERVAL '30 seconds')
         RETURNING ticket_id, expires_at`,
        [authUser.userId],
      );
      const row = res.rows[0];
      logInfo('WebSocket ticket issued', { correlationId, userId: authUser.userId });
      return jsonResponse(201, { ticketId: row.ticket_id, expiresAt: row.expires_at }, correlationId);
    } catch (err) {
      logError('Ticket generator error', err, { correlationId, userId: authUser.userId });
      return errorResponse(500, 'INTERNAL_ERROR', 'Failed to issue WebSocket ticket', correlationId);
    }
  };
}

export const handler = createTicketGeneratorHandler();
