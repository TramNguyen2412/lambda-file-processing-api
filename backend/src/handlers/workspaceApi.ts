import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import type { PoolClient } from 'pg';
import { ensureUser, extractAuthUser, getCorrelationId, getWorkspaceRole, hasMinimumRole, WorkspaceRole } from '../layer/auth';
import { logError, logInfo } from '../layer/logger';
import { DbLike, getPool, withTransaction } from '../layer/pgHelper';
import { errorResponse, jsonResponse } from '../layer/responseBuilder';

export interface PoolLike extends DbLike {
  connect(): Promise<PoolClient>;
}

const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])?$/;

function parseBody<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function createWorkspaceHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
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
    const targetUserId = event.pathParameters?.userId;

    try {
      const pool = await getPoolFn();
      await ensureUser(pool, authUser);

      // GET /api/workspaces
      if (method === 'GET' && path === '/api/workspaces') {
        const res = await pool.query(
          `SELECT w.workspace_id, w.name, w.slug, w.status_page_enabled, w.owner_id, w.created_at, wm.role
           FROM workspaces w
           JOIN workspace_members wm ON wm.workspace_id = w.workspace_id
           WHERE wm.user_id = $1
           ORDER BY w.created_at ASC`,
          [authUser.userId],
        );
        return jsonResponse(200, { workspaces: res.rows }, correlationId);
      }

      // POST /api/workspaces
      if (method === 'POST' && path === '/api/workspaces') {
        const body = parseBody<{ name?: string; slug?: string }>(event.body);
        const name = body?.name?.trim();
        const slug = body?.slug?.trim().toLowerCase();
        if (!name || name.length < 2 || name.length > 80) {
          return errorResponse(400, 'INVALID_INPUT', 'Workspace name must be 2–80 characters', correlationId);
        }
        if (!slug || !SLUG_REGEX.test(slug)) {
          return errorResponse(400, 'INVALID_SLUG', 'Slug must be 3–48 lowercase alphanumeric/hyphen chars', correlationId);
        }

        const created = await withTransaction(pool, async (client) => {
          const wsRes = await client.query<{
            workspace_id: string;
            name: string;
            slug: string;
            status_page_enabled: boolean;
            owner_id: string;
            created_at: string;
          }>(
            `INSERT INTO workspaces (name, slug, owner_id)
             VALUES ($1, $2, $3)
             RETURNING workspace_id, name, slug, status_page_enabled, owner_id, created_at`,
            [name, slug, authUser.userId],
          );
          const ws = wsRes.rows[0];
          await client.query(
            `INSERT INTO workspace_members (workspace_id, user_id, role)
             VALUES ($1, $2, 'owner')`,
            [ws.workspace_id, authUser.userId],
          );
          return { ...ws, role: 'owner' as WorkspaceRole };
        });

        logInfo('Workspace created', { correlationId, workspaceId: created.workspace_id, userId: authUser.userId });
        return jsonResponse(201, { workspace: created }, correlationId);
      }

      if (!workspaceId) {
        return errorResponse(404, 'NOT_FOUND', 'Route not found', correlationId);
      }

      const callerRole = await getWorkspaceRole(pool, workspaceId, authUser.userId);
      if (!callerRole) {
        return errorResponse(403, 'FORBIDDEN', 'Not a member of this workspace', correlationId);
      }

      // DELETE /api/workspaces/{workspaceId}
      if (method === 'DELETE' && path === `/api/workspaces/${workspaceId}`) {
        if (callerRole !== 'owner') {
          return errorResponse(403, 'FORBIDDEN', 'Only the workspace owner can delete the workspace', correlationId);
        }
        await pool.query(`DELETE FROM workspaces WHERE workspace_id = $1`, [workspaceId]);
        logInfo('Workspace deleted', { correlationId, workspaceId, userId: authUser.userId });
        return jsonResponse(200, { deleted: true, workspaceId }, correlationId);
      }

      // PATCH /api/workspaces/{workspaceId}/status-page
      if (method === 'PATCH' && path === `/api/workspaces/${workspaceId}/status-page`) {
        if (!hasMinimumRole(callerRole, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can toggle the public status page', correlationId);
        }
        const body = parseBody<{ statusPageEnabled?: boolean }>(event.body);
        if (typeof body?.statusPageEnabled !== 'boolean') {
          return errorResponse(400, 'INVALID_INPUT', 'statusPageEnabled boolean is required', correlationId);
        }
        await pool.query(
          `UPDATE workspaces SET status_page_enabled = $1 WHERE workspace_id = $2`,
          [body.statusPageEnabled, workspaceId],
        );
        return jsonResponse(200, { workspaceId, statusPageEnabled: body.statusPageEnabled }, correlationId);
      }

      // GET /api/workspaces/{workspaceId}/members
      if (method === 'GET' && path === `/api/workspaces/${workspaceId}/members`) {
        const res = await pool.query(
          `SELECT wm.user_id, u.email, u.display_name, wm.role, wm.joined_at
           FROM workspace_members wm
           JOIN users u ON u.user_id = wm.user_id
           WHERE wm.workspace_id = $1
           ORDER BY wm.joined_at ASC`,
          [workspaceId],
        );
        return jsonResponse(200, { members: res.rows }, correlationId);
      }

      // PATCH /api/workspaces/{workspaceId}/members/{userId}
      if (method === 'PATCH' && targetUserId && path === `/api/workspaces/${workspaceId}/members/${targetUserId}`) {
        if (!hasMinimumRole(callerRole, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Insufficient role to update member', correlationId);
        }
        const body = parseBody<{ role?: WorkspaceRole }>(event.body);
        const newRole = body?.role;
        if (!newRole || !['admin', 'responder', 'viewer'].includes(newRole)) {
          return errorResponse(400, 'INVALID_ROLE', 'Role must be admin, responder, or viewer', correlationId);
        }
        const targetRole = await getWorkspaceRole(pool, workspaceId, targetUserId);
        if (!targetRole) {
          return errorResponse(404, 'NOT_FOUND', 'Member not found', correlationId);
        }
        if (targetRole === 'owner') {
          return errorResponse(409, 'OWNER_IMMUTABLE', 'Use transfer-ownership to change the workspace owner', correlationId);
        }
        if (callerRole === 'admin' && (targetRole === 'admin' || newRole === 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Admins can only manage responder and viewer roles', correlationId);
        }
        await pool.query(
          `UPDATE workspace_members SET role = $1 WHERE workspace_id = $2 AND user_id = $3`,
          [newRole, workspaceId, targetUserId],
        );
        logInfo('Member role updated', { correlationId, workspaceId, userId: authUser.userId });
        return jsonResponse(200, { userId: targetUserId, role: newRole }, correlationId);
      }

      // DELETE /api/workspaces/{workspaceId}/members/{userId}
      if (method === 'DELETE' && targetUserId && path === `/api/workspaces/${workspaceId}/members/${targetUserId}`) {
        const isSelf = targetUserId === authUser.userId;
        const targetRole = await getWorkspaceRole(pool, workspaceId, targetUserId);
        if (!targetRole) {
          return errorResponse(404, 'NOT_FOUND', 'Member not found', correlationId);
        }
        if (targetRole === 'owner') {
          return errorResponse(409, 'OWNER_CANNOT_LEAVE', 'Transfer ownership before leaving or removing the owner', correlationId);
        }
        if (!isSelf) {
          if (!hasMinimumRole(callerRole, 'admin')) {
            return errorResponse(403, 'FORBIDDEN', 'Insufficient role to remove member', correlationId);
          }
          if (callerRole === 'admin' && targetRole === 'admin') {
            return errorResponse(403, 'FORBIDDEN', 'Admins cannot remove other admins', correlationId);
          }
        }
        await pool.query(
          `DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
          [workspaceId, targetUserId],
        );
        logInfo('Member removed', { correlationId, workspaceId, userId: authUser.userId });
        return jsonResponse(200, { removed: true, userId: targetUserId }, correlationId);
      }

      // POST /api/workspaces/{workspaceId}/transfer-ownership
      if (method === 'POST' && path === `/api/workspaces/${workspaceId}/transfer-ownership`) {
        if (callerRole !== 'owner') {
          return errorResponse(403, 'FORBIDDEN', 'Only the workspace owner can transfer ownership', correlationId);
        }
        const body = parseBody<{ newOwnerId?: string }>(event.body);
        const newOwnerId = body?.newOwnerId?.trim();
        if (!newOwnerId || newOwnerId === authUser.userId) {
          return errorResponse(400, 'INVALID_INPUT', 'Provide a different workspace member as newOwnerId', correlationId);
        }
        await withTransaction(pool, async (client) => {
          const targetRes = await client.query<{ role: WorkspaceRole }>(
            `SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR UPDATE`,
            [workspaceId, newOwnerId],
          );
          if (!targetRes.rows[0]) {
            throw Object.assign(new Error('Target user is not a member of this workspace'), { statusCode: 404 });
          }
          await client.query(`UPDATE workspaces SET owner_id = $1 WHERE workspace_id = $2`, [newOwnerId, workspaceId]);
          await client.query(
            `UPDATE workspace_members SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2`,
            [workspaceId, authUser.userId],
          );
          await client.query(
            `UPDATE workspace_members SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2`,
            [workspaceId, newOwnerId],
          );
        });
        logInfo('Workspace ownership transferred', { correlationId, workspaceId, userId: authUser.userId });
        return jsonResponse(200, { workspaceId, ownerId: newOwnerId }, correlationId);
      }

      return errorResponse(404, 'NOT_FOUND', 'Route not found', correlationId);
    } catch (err: unknown) {
      const pgCode = (err as { code?: string })?.code;
      const customStatus = (err as { statusCode?: number })?.statusCode;
      if (pgCode === '23505') {
        return errorResponse(409, 'SLUG_CONFLICT', 'Workspace slug already exists', correlationId);
      }
      if (customStatus === 404) {
        return errorResponse(404, 'NOT_FOUND', (err as Error).message, correlationId);
      }
      logError('Workspace API error', err, { correlationId, workspaceId, userId: authUser.userId });
      return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error', correlationId);
    }
  };
}

export const handler = createWorkspaceHandler();
