import crypto from 'crypto';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ensureUser, extractAuthUser, getCorrelationId, getWorkspaceRole, hasMinimumRole } from '../layer/auth';
import { logError, logInfo } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import { errorResponse, jsonResponse } from '../layer/responseBuilder';
import type { PoolLike } from './workspaceApi';

export type SendInviteEmailFn = (params: {
  toEmail: string;
  workspaceName: string;
  role: string;
  rawToken: string;
}) => Promise<void>;

const sesClient = new SESClient({});

function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

async function defaultSendInviteEmail(params: {
  toEmail: string;
  workspaceName: string;
  role: string;
  rawToken: string;
}): Promise<void> {
  const sender = process.env.SES_SENDER_EMAIL;
  const baseUrl = (process.env.APP_BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
  if (!sender) {
    throw new Error('SES_SENDER_EMAIL is not configured');
  }
  const acceptLink = `${baseUrl}/accept-invite?token=${encodeURIComponent(params.rawToken)}`;
  await sesClient.send(
    new SendEmailCommand({
      Source: sender,
      Destination: { ToAddresses: [params.toEmail] },
      ...(process.env.SES_CONFIGURATION_SET ? { ConfigurationSetName: process.env.SES_CONFIGURATION_SET } : {}),
      Message: {
        Subject: { Data: `Invitation to join ${params.workspaceName} (${params.role})` },
        Body: {
          Text: {
            Data: `You have been invited to join "${params.workspaceName}" as ${params.role}.\n\nAccept your invitation: ${acceptLink}\n\nThis link expires in 7 days.`,
          },
        },
      },
    }),
  );
}

function parseBody<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function createInvitationHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  sendEmailFn: SendInviteEmailFn = defaultSendInviteEmail,
) {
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
    const invitationId = event.pathParameters?.invitationId;

    try {
      const pool = await getPoolFn();
      await ensureUser(pool, authUser);

      // POST /api/workspaces/{workspaceId}/invite
      if (method === 'POST' && workspaceId && path === `/api/workspaces/${workspaceId}/invite`) {
        const callerRole = await getWorkspaceRole(pool, workspaceId, authUser.userId);
        if (!hasMinimumRole(callerRole, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can invite members', correlationId);
        }
        const body = parseBody<{ email?: string; role?: string }>(event.body);
        const targetEmail = body?.email?.trim().toLowerCase();
        const role = body?.role || 'responder';
        if (!targetEmail || !targetEmail.includes('@')) {
          return errorResponse(400, 'INVALID_EMAIL', 'Valid email address is required', correlationId);
        }
        if (!['admin', 'responder', 'viewer'].includes(role)) {
          return errorResponse(400, 'INVALID_ROLE', 'Invite role must be admin, responder, or viewer', correlationId);
        }
        if (callerRole === 'admin' && role === 'admin') {
          return errorResponse(403, 'FORBIDDEN', 'Admins can only invite responder or viewer roles', correlationId);
        }

        const wsRes = await pool.query<{ name: string }>(
          `SELECT name FROM workspaces WHERE workspace_id = $1`,
          [workspaceId],
        );
        if (!wsRes.rows[0]) {
          return errorResponse(404, 'NOT_FOUND', 'Workspace not found', correlationId);
        }

        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = hashToken(rawToken);
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

        const invRes = await pool.query<{ invitation_id: string; expires_at: string }>(
          `INSERT INTO invitations (workspace_id, inviter_id, email, role, token_hash, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING invitation_id, expires_at`,
          [workspaceId, authUser.userId, targetEmail, role, tokenHash, expiresAt],
        );
        const inv = invRes.rows[0];

        try {
          await sendEmailFn({
            toEmail: targetEmail,
            workspaceName: wsRes.rows[0].name,
            role,
            rawToken,
          });
        } catch (sesErr) {
          // Cancel the pending invite if SES fails synchronously so the user can retry cleanly
          await pool.query(
            `UPDATE invitations SET status = 'cancelled' WHERE invitation_id = $1 AND status = 'pending'`,
            [inv.invitation_id],
          );
          logError('SES invitation send failed; invite cancelled', sesErr, { correlationId, workspaceId });
          return errorResponse(502, 'EMAIL_DELIVERY_FAILED', 'Failed to send invitation email', correlationId);
        }

        logInfo('Invitation created and emailed', { correlationId, workspaceId, userId: authUser.userId });
        return jsonResponse(
          201,
          { invitationId: inv.invitation_id, email: targetEmail, role, status: 'pending', expiresAt: inv.expires_at },
          correlationId,
        );
      }

      // GET /api/workspaces/{workspaceId}/invitations
      if (method === 'GET' && workspaceId && path === `/api/workspaces/${workspaceId}/invitations`) {
        const callerRole = await getWorkspaceRole(pool, workspaceId, authUser.userId);
        if (!hasMinimumRole(callerRole, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can view invitations', correlationId);
        }
        const res = await pool.query(
          `SELECT invitation_id, email, role, status, expires_at, created_at
           FROM invitations
           WHERE workspace_id = $1
           ORDER BY created_at DESC`,
          [workspaceId],
        );
        return jsonResponse(200, { invitations: res.rows }, correlationId);
      }

      // DELETE /api/workspaces/{workspaceId}/invitations/{invitationId} (cancel pending invite)
      if (method === 'DELETE' && workspaceId && invitationId && path === `/api/workspaces/${workspaceId}/invitations/${invitationId}`) {
        const callerRole = await getWorkspaceRole(pool, workspaceId, authUser.userId);
        if (!hasMinimumRole(callerRole, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can cancel invitations', correlationId);
        }
        const res = await pool.query(
          `UPDATE invitations SET status = 'cancelled'
           WHERE invitation_id = $1 AND workspace_id = $2 AND status = 'pending'
           RETURNING invitation_id`,
          [invitationId, workspaceId],
        );
        if (!res.rows[0]) {
          return errorResponse(404, 'NOT_FOUND', 'Pending invitation not found', correlationId);
        }
        logInfo('Invitation cancelled', { correlationId, workspaceId, userId: authUser.userId });
        return jsonResponse(200, { cancelled: true, invitationId }, correlationId);
      }

      // POST /api/invitations/{invitationId}/resend
      if (method === 'POST' && invitationId && path === `/api/invitations/${invitationId}/resend`) {
        const existing = await pool.query<{
          invitation_id: string;
          workspace_id: string;
          email: string;
          role: string;
          status: string;
          workspace_name: string;
        }>(
          `SELECT i.invitation_id, i.workspace_id, i.email, i.role, i.status, w.name AS workspace_name
           FROM invitations i
           JOIN workspaces w ON w.workspace_id = i.workspace_id
           WHERE i.invitation_id = $1`,
          [invitationId],
        );
        const inv = existing.rows[0];
        if (!inv) {
          return errorResponse(404, 'NOT_FOUND', 'Invitation not found', correlationId);
        }
        const callerRole = await getWorkspaceRole(pool, inv.workspace_id, authUser.userId);
        if (!hasMinimumRole(callerRole, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Insufficient role to resend invitation', correlationId);
        }
        if (inv.status !== 'pending') {
          return errorResponse(409, 'INVALID_STATE', 'Only pending invitations can be resent', correlationId);
        }

        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = hashToken(rawToken);
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

        await pool.query(
          `UPDATE invitations SET token_hash = $1, expires_at = $2 WHERE invitation_id = $3 AND status = 'pending'`,
          [tokenHash, expiresAt, invitationId],
        );
        await sendEmailFn({
          toEmail: inv.email,
          workspaceName: inv.workspace_name,
          role: inv.role,
          rawToken,
        });
        logInfo('Invitation resent', { correlationId, workspaceId: inv.workspace_id, userId: authUser.userId });
        return jsonResponse(200, { invitationId, status: 'pending', expiresAt }, correlationId);
      }

      // POST /api/invitations/accept
      if (method === 'POST' && path === '/api/invitations/accept') {
        const body = parseBody<{ token?: string }>(event.body);
        const rawToken = body?.token?.trim();
        if (!rawToken) {
          return errorResponse(400, 'INVALID_TOKEN', 'Invitation token is required', correlationId);
        }
        const tokenHash = hashToken(rawToken);

        const accepted = await withTransaction(pool, async (client) => {
          const invRes = await client.query<{
            invitation_id: string;
            workspace_id: string;
            email: string;
            role: string;
            status: string;
            expires_at: string;
          }>(
            `SELECT invitation_id, workspace_id, email, role, status, expires_at
             FROM invitations
             WHERE token_hash = $1
             FOR UPDATE`,
            [tokenHash],
          );
          const inv = invRes.rows[0];
          if (!inv || inv.status !== 'pending') {
            throw Object.assign(new Error('Invitation not found or no longer pending'), { statusCode: 404 });
          }
          if (new Date(inv.expires_at).getTime() <= Date.now()) {
            await client.query(`UPDATE invitations SET status = 'expired' WHERE invitation_id = $1`, [inv.invitation_id]);
            throw Object.assign(new Error('Invitation has expired'), { statusCode: 410 });
          }
          if (inv.email.toLowerCase() !== authUser.email) {
            throw Object.assign(new Error('Invitation email does not match authenticated user'), { statusCode: 403 });
          }

          await client.query(
            `UPDATE invitations
             SET status = 'accepted', accepted_by = $1, accepted_at = NOW()
             WHERE invitation_id = $2`,
            [authUser.userId, inv.invitation_id],
          );
          await client.query(
            `INSERT INTO workspace_members (workspace_id, user_id, role)
             VALUES ($1, $2, $3)
             ON CONFLICT (workspace_id, user_id) DO NOTHING`,
            [inv.workspace_id, authUser.userId, inv.role],
          );
          return { workspaceId: inv.workspace_id, role: inv.role };
        });

        logInfo('Invitation accepted', { correlationId, workspaceId: accepted.workspaceId, userId: authUser.userId });
        return jsonResponse(200, { accepted: true, ...accepted }, correlationId);
      }

      return errorResponse(404, 'NOT_FOUND', 'Route not found', correlationId);
    } catch (err: unknown) {
      const pgCode = (err as { code?: string })?.code;
      const customStatus = (err as { statusCode?: number })?.statusCode;
      if (pgCode === '23505') {
        return errorResponse(409, 'INVITE_EXISTS', 'A pending invitation already exists for this email', correlationId);
      }
      if (customStatus) {
        return errorResponse(customStatus, 'INVITATION_ERROR', (err as Error).message, correlationId);
      }
      logError('Invitation handler error', err, { correlationId, workspaceId, userId: authUser.userId });
      return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error', correlationId);
    }
  };
}

export const handler = createInvitationHandler();
