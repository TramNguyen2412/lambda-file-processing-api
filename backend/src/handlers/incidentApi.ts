import crypto from 'node:crypto';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ensureUser, extractAuthUser, getCorrelationId, getWorkspaceRole, hasMinimumRole } from '../layer/auth';
import { logError, logInfo } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import { errorResponse, jsonResponse } from '../layer/responseBuilder';
import type { PoolLike } from './workspaceApi';

const VALID_SEVERITIES = new Set(['sev1', 'sev2', 'sev3', 'sev4']);
const VALID_STATUSES = new Set(['investigating', 'identified', 'monitoring', 'resolved']);

function parseBody<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function createIncidentApiHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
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
    const incidentId = event.pathParameters?.incidentId;

    if (!workspaceId) {
      return errorResponse(404, 'NOT_FOUND', 'Missing workspaceId', correlationId);
    }

    try {
      const pool = await getPoolFn();
      await ensureUser(pool, authUser);
      const role = await getWorkspaceRole(pool, workspaceId, authUser.userId);
      if (!role) {
        return errorResponse(403, 'FORBIDDEN', 'Not a member of this workspace', correlationId);
      }

      // ===== ESCALATION POLICIES =====
      if (path === `/api/workspaces/${workspaceId}/escalation-policies`) {
        if (method === 'GET') {
          const res = await pool.query(
            `SELECT * FROM escalation_policies WHERE workspace_id = $1 ORDER BY created_at DESC`,
            [workspaceId],
          );
          return jsonResponse(200, { escalationPolicies: res.rows }, correlationId);
        }
        if (method === 'POST') {
          if (!hasMinimumRole(role, 'admin')) {
            return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can manage escalation policies', correlationId);
          }
          const body = parseBody<{ name?: string; unackedAfterMinutes?: number; escalateToRole?: string }>(event.body);
          const name = body?.name?.trim();
          const mins = Number(body?.unackedAfterMinutes ?? 15);
          const escalateTo = body?.escalateToRole || 'admin';
          if (!name || mins < 5 || mins > 1440 || !['admin', 'owner'].includes(escalateTo)) {
            return errorResponse(400, 'INVALID_POLICY', 'Invalid escalation policy parameters', correlationId);
          }
          const res = await pool.query(
            `INSERT INTO escalation_policies (workspace_id, name, unacked_after_minutes, escalate_to_role)
             VALUES ($1, $2, $3, $4) RETURNING *`,
            [workspaceId, name, mins, escalateTo],
          );
          return jsonResponse(201, { escalationPolicy: res.rows[0] }, correlationId);
        }
      }

      if (path.startsWith(`/api/workspaces/${workspaceId}/escalation-policies/`) && method === 'DELETE') {
        if (!hasMinimumRole(role, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can delete escalation policies', correlationId);
        }
        const policyId = event.pathParameters?.policyId || path.split('/').pop();
        const res = await pool.query(
          `DELETE FROM escalation_policies WHERE workspace_id = $1 AND policy_id = $2 RETURNING policy_id`,
          [workspaceId, policyId],
        );
        if (!res.rows[0]) return errorResponse(404, 'NOT_FOUND', 'Escalation policy not found', correlationId);
        return jsonResponse(200, { deleted: true, policyId }, correlationId);
      }

      // ===== INCIDENTS LIST & CREATE =====
      if (path === `/api/workspaces/${workspaceId}/incidents`) {
        if (method === 'GET') {
          const statusFilter = event.queryStringParameters?.status;
          const severityFilter = event.queryStringParameters?.severity;
          const params: unknown[] = [workspaceId];
          const clauses = ['i.workspace_id = $1'];
          if (statusFilter && VALID_STATUSES.has(statusFilter)) {
            params.push(statusFilter);
            clauses.push(`i.status = $${params.length}`);
          }
          if (severityFilter && VALID_SEVERITIES.has(severityFilter)) {
            params.push(severityFilter);
            clauses.push(`i.severity = $${params.length}`);
          }
          const res = await pool.query(
            `SELECT i.*, s.name AS service_name
             FROM incidents i
             LEFT JOIN services s ON s.service_id = i.service_id
             WHERE ${clauses.join(' AND ')}
             ORDER BY i.created_at DESC
             LIMIT 100`,
            params,
          );
          return jsonResponse(200, { incidents: res.rows }, correlationId);
        }

        if (method === 'POST') {
          if (!hasMinimumRole(role, 'responder')) {
            return errorResponse(403, 'FORBIDDEN', 'Responders, admins, or owners required to create incidents', correlationId);
          }
          const body = parseBody<{
            title?: string;
            serviceId?: string | null;
            monitorIds?: string[];
            severity?: string;
            isPublic?: boolean;
            publicSummary?: string;
          }>(event.body);
          const title = body?.title?.trim();
          const severity = body?.severity || 'sev3';
          if (!title || !VALID_SEVERITIES.has(severity)) {
            return errorResponse(400, 'INVALID_INPUT', 'Valid title and severity (sev1-sev4) are required', correlationId);
          }

          const uniqueMonitorIds = [...new Set((body?.monitorIds || []).map((id) => id.trim()).filter(Boolean))];
          const targetServiceId = body?.serviceId?.trim() || null;

          const created = await withTransaction(pool, async (client) => {
            if (targetServiceId) {
              const svcCheck = await client.query<{ service_id: string }>(
                `SELECT service_id FROM services WHERE service_id = $1 AND workspace_id = $2`,
                [targetServiceId, workspaceId],
              );
              if (!svcCheck.rows[0]) {
                throw Object.assign(new Error('Service does not belong to this workspace'), { statusCode: 400 });
              }
            }

            if (uniqueMonitorIds.length > 0) {
              const monCheck = await client.query<{ monitor_id: string }>(
                `SELECT monitor_id FROM monitors WHERE workspace_id = $1 AND monitor_id = ANY($2::uuid[])`,
                [workspaceId, uniqueMonitorIds],
              );
              if (monCheck.rows.length !== uniqueMonitorIds.length) {
                throw Object.assign(new Error('One or more monitors do not belong to this workspace'), { statusCode: 400 });
              }
            }

            const incRes = await client.query<{ incident_id: string }>(
              `INSERT INTO incidents (workspace_id, service_id, title, public_summary, is_public, severity, status, source, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, 'investigating', 'manual', $7)
               RETURNING *`,
              [
                workspaceId,
                targetServiceId,
                title,
                body?.publicSummary?.trim() || null,
                Boolean(body?.isPublic),
                severity,
                authUser.userId,
              ],
            );
            const inc = incRes.rows[0];
            for (const mId of uniqueMonitorIds) {
              await client.query(
                `INSERT INTO incident_monitors (incident_id, workspace_id, monitor_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
                [inc.incident_id, workspaceId, mId],
              );
            }
            await client.query(
              `INSERT INTO incident_events (incident_id, workspace_id, actor_id, event_type, message, is_public)
               VALUES ($1, $2, $3, 'CREATED', $4, $5)`,
              [inc.incident_id, workspaceId, authUser.userId, `Manual incident created: ${title}`, Boolean(body?.isPublic)],
            );
            await client.query(
              `INSERT INTO outbox (workspace_id, aggregate_type, aggregate_id, event_type, dedup_key, payload)
               VALUES ($1, 'incident', $2, 'INCIDENT_CREATED', $3, $4::jsonb)
               ON CONFLICT (dedup_key) DO NOTHING`,
              [
                workspaceId,
                inc.incident_id,
                `incident:${inc.incident_id}:created`,
                JSON.stringify({ incidentId: inc.incident_id, workspaceId, title, severity, correlationId }),
              ],
            );
            return inc;
          });

          logInfo('Manual incident created', { correlationId, workspaceId, userId: authUser.userId });
          return jsonResponse(201, { incident: created }, correlationId);
        }
      }

      if (!incidentId) {
        return errorResponse(404, 'NOT_FOUND', 'Route not found', correlationId);
      }

      // ===== INCIDENT DETAIL =====
      if (method === 'GET' && path === `/api/workspaces/${workspaceId}/incidents/${incidentId}`) {
        const incRes = await pool.query(
          `SELECT i.*, s.name AS service_name
           FROM incidents i
           LEFT JOIN services s ON s.service_id = i.service_id
           WHERE i.incident_id = $1 AND i.workspace_id = $2`,
          [incidentId, workspaceId],
        );
        if (!incRes.rows[0]) {
          return errorResponse(404, 'NOT_FOUND', 'Incident not found', correlationId);
        }
        const [eventsRes, commentsRes, assignRes] = await Promise.all([
          pool.query(
            `SELECT ie.*, u.email AS actor_email, u.display_name AS actor_name
             FROM incident_events ie
             LEFT JOIN users u ON u.user_id = ie.actor_id
             WHERE ie.incident_id = $1 ORDER BY ie.created_at ASC`,
            [incidentId],
          ),
          pool.query(
            `SELECT c.*, u.email AS author_email, u.display_name AS author_name
             FROM incident_comments c
             JOIN users u ON u.user_id = c.author_id
             WHERE c.incident_id = $1 ORDER BY c.created_at ASC`,
            [incidentId],
          ),
          pool.query(
            `SELECT a.user_id, u.email, u.display_name, a.assigned_at
             FROM incident_assignments a
             JOIN users u ON u.user_id = a.user_id
             WHERE a.incident_id = $1`,
            [incidentId],
          ),
        ]);
        return jsonResponse(
          200,
          {
            incident: incRes.rows[0],
            events: eventsRes.rows,
            comments: commentsRes.rows,
            assignments: assignRes.rows,
          },
          correlationId,
        );
      }

      // Mutations below require responder+
      if (!hasMinimumRole(role, 'responder')) {
        return errorResponse(403, 'FORBIDDEN', 'Responders, admins, or owners required', correlationId);
      }

      // ===== ACKNOWLEDGE =====
      if (method === 'POST' && path === `/api/workspaces/${workspaceId}/incidents/${incidentId}/acknowledge`) {
        const updated = await withTransaction(pool, async (client) => {
          const res = await client.query<{ incident_id: string; status: string; acknowledged_at: string | null }>(
            `SELECT incident_id, status, acknowledged_at FROM incidents WHERE incident_id = $1 AND workspace_id = $2 FOR UPDATE`,
            [incidentId, workspaceId],
          );
          const inc = res.rows[0];
          if (!inc) throw Object.assign(new Error('Incident not found'), { statusCode: 404 });
          if (inc.status === 'resolved') throw Object.assign(new Error('Cannot acknowledge a resolved incident'), { statusCode: 409 });

          if (!inc.acknowledged_at) {
            await client.query(
              `UPDATE incidents SET acknowledged_by = $1, acknowledged_at = NOW(), updated_at = NOW() WHERE incident_id = $2`,
              [authUser.userId, incidentId],
            );
            await client.query(
              `INSERT INTO incident_events (incident_id, workspace_id, actor_id, event_type, message, is_public)
               VALUES ($1, $2, $3, 'ACKNOWLEDGED', $4, FALSE)`,
              [incidentId, workspaceId, authUser.userId, `Incident acknowledged by ${authUser.email}`],
            );
          }
          return { incidentId, acknowledged: true };
        });
        return jsonResponse(200, updated, correlationId);
      }

      // ===== STATUS TRANSITION (resolved is terminal -> 409 on reopen) =====
      if (method === 'PATCH' && path === `/api/workspaces/${workspaceId}/incidents/${incidentId}/status`) {
        const body = parseBody<{ status?: string; message?: string; isPublic?: boolean }>(event.body);
        const newStatus = body?.status;
        if (!newStatus || !VALID_STATUSES.has(newStatus)) {
          return errorResponse(400, 'INVALID_STATUS', 'Status must be investigating, identified, monitoring, or resolved', correlationId);
        }

        await withTransaction(pool, async (client) => {
          const res = await client.query<{ status: string }>(
            `SELECT status FROM incidents WHERE incident_id = $1 AND workspace_id = $2 FOR UPDATE`,
            [incidentId, workspaceId],
          );
          const inc = res.rows[0];
          if (!inc) throw Object.assign(new Error('Incident not found'), { statusCode: 404 });
          if (inc.status === 'resolved' && newStatus !== 'resolved') {
            throw Object.assign(new Error('Resolved incidents cannot be reopened; create a new incident instead'), { statusCode: 409 });
          }

          const isResolved = newStatus === 'resolved';
          await client.query(
            `UPDATE incidents
             SET status = $1,
                 resolved_by = CASE WHEN $2 THEN $3 ELSE resolved_by END,
                 resolved_at = CASE WHEN $2 THEN COALESCE(resolved_at, NOW()) ELSE resolved_at END,
                 updated_at = NOW()
             WHERE incident_id = $4`,
            [newStatus, isResolved, authUser.userId, incidentId],
          );
          await client.query(
            `INSERT INTO incident_events (incident_id, workspace_id, actor_id, event_type, message, is_public)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              incidentId,
              workspaceId,
              authUser.userId,
              isResolved ? 'RESOLVED' : 'STATUS_CHANGED',
              body?.message?.trim() || `Status changed from ${inc.status} to ${newStatus}`,
              Boolean(body?.isPublic),
            ],
          );
          if (isResolved && inc.status !== 'resolved') {
            await client.query(
              `INSERT INTO outbox (workspace_id, aggregate_type, aggregate_id, event_type, dedup_key, payload)
               VALUES ($1, 'incident', $2, 'INCIDENT_RESOLVED', $3, $4::jsonb)
               ON CONFLICT (dedup_key) DO NOTHING`,
              [
                workspaceId,
                incidentId,
                `incident:${incidentId}:resolved`,
                JSON.stringify({ incidentId, workspaceId, resolvedBy: authUser.userId, correlationId }),
              ],
            );
          }
        });
        return jsonResponse(200, { incidentId, status: newStatus }, correlationId);
      }

      // ===== ASSIGN RESPONDER =====
      if (method === 'POST' && path === `/api/workspaces/${workspaceId}/incidents/${incidentId}/assign`) {
        const body = parseBody<{ userId?: string }>(event.body);
        const assigneeId = body?.userId?.trim();
        if (!assigneeId) {
          return errorResponse(400, 'INVALID_INPUT', 'userId is required', correlationId);
        }
        await withTransaction(pool, async (client) => {
          const incCheck = await client.query<{ status: string }>(
            `SELECT status FROM incidents WHERE incident_id = $1 AND workspace_id = $2 FOR UPDATE`,
            [incidentId, workspaceId],
          );
          if (!incCheck.rows[0]) throw Object.assign(new Error('Incident not found'), { statusCode: 404 });
          if (incCheck.rows[0].status === 'resolved') {
            throw Object.assign(new Error('Cannot assign responders to a resolved incident'), { statusCode: 409 });
          }
          const memberRole = await getWorkspaceRole(client, workspaceId, assigneeId);
          if (!memberRole) throw Object.assign(new Error('Assignee is not a member of this workspace'), { statusCode: 400 });

          await client.query(
            `INSERT INTO incident_assignments (incident_id, user_id, assigned_by)
             VALUES ($1, $2, $3) ON CONFLICT (incident_id, user_id) DO NOTHING`,
            [incidentId, assigneeId, authUser.userId],
          );
          await client.query(
            `INSERT INTO incident_events (incident_id, workspace_id, actor_id, event_type, message, is_public)
             VALUES ($1, $2, $3, 'ASSIGNED', $4, FALSE)`,
            [incidentId, workspaceId, authUser.userId, `Responder ${assigneeId} assigned`],
          );
          await client.query(
            `INSERT INTO outbox (workspace_id, aggregate_type, aggregate_id, event_type, dedup_key, payload)
             VALUES ($1, 'incident', $2, 'INCIDENT_ASSIGNED', $3, $4::jsonb)
             ON CONFLICT (dedup_key) DO NOTHING`,
            [
              workspaceId,
              incidentId,
              `incident:${incidentId}:assigned:${assigneeId}:${crypto.randomUUID()}`,
              JSON.stringify({ incidentId, workspaceId, targetUserIds: [assigneeId], correlationId }),
            ],
          );
        });
        return jsonResponse(200, { incidentId, assignedUserId: assigneeId }, correlationId);
      }

      // ===== COMMENTS & @MENTIONS =====
      if (method === 'POST' && path === `/api/workspaces/${workspaceId}/incidents/${incidentId}/comments`) {
        const body = parseBody<{ body?: string }>(event.body);
        const commentBody = body?.body?.trim();
        if (!commentBody || commentBody.length > 10000) {
          return errorResponse(400, 'INVALID_COMMENT', 'Comment body must be 1–10000 characters', correlationId);
        }
        const mentionEmails = [...new Set((commentBody.match(/@([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g) || []).map((m) => m.slice(1).toLowerCase()))];

        const comment = await withTransaction(pool, async (client) => {
          const incCheck = await client.query<{ incident_id: string }>(
            `SELECT incident_id FROM incidents WHERE incident_id = $1 AND workspace_id = $2`,
            [incidentId, workspaceId],
          );
          if (!incCheck.rows[0]) throw Object.assign(new Error('Incident not found'), { statusCode: 404 });

          const cRes = await client.query<{ comment_id: string }>(
            `INSERT INTO incident_comments (incident_id, workspace_id, author_id, body)
             VALUES ($1, $2, $3, $4) RETURNING *`,
            [incidentId, workspaceId, authUser.userId, commentBody],
          );
          if (mentionEmails.length > 0) {
            const usersRes = await client.query<{ user_id: string }>(
              `SELECT u.user_id
               FROM users u
               JOIN workspace_members wm ON wm.user_id = u.user_id
               WHERE wm.workspace_id = $1 AND LOWER(u.email) = ANY($2::text[])`,
              [workspaceId, mentionEmails],
            );
            const targetUserIds = usersRes.rows.map((r) => r.user_id);
            if (targetUserIds.length > 0) {
              await client.query(
                `INSERT INTO outbox (workspace_id, aggregate_type, aggregate_id, event_type, dedup_key, payload)
                 VALUES ($1, 'incident', $2, 'INCIDENT_MENTIONED', $3, $4::jsonb)
                 ON CONFLICT (dedup_key) DO NOTHING`,
                [
                  workspaceId,
                  incidentId,
                  `incident:${incidentId}:mention:${cRes.rows[0].comment_id}`,
                  JSON.stringify({ incidentId, workspaceId, targetUserIds, authorEmail: authUser.email, correlationId }),
                ],
              );
            }
          }
          return cRes.rows[0];
        });
        return jsonResponse(201, { comment }, correlationId);
      }

      // ===== PUBLIC UPDATE =====
      if (method === 'POST' && path === `/api/workspaces/${workspaceId}/incidents/${incidentId}/public-update`) {
        const body = parseBody<{ publicSummary?: string; message?: string; isPublic?: boolean }>(event.body);
        const message = body?.message?.trim();
        if (!message) {
          return errorResponse(400, 'INVALID_INPUT', 'Public update message is required', correlationId);
        }
        await withTransaction(pool, async (client) => {
          const updRes = await client.query(
            `UPDATE incidents
             SET is_public = COALESCE($1, TRUE),
                 public_summary = COALESCE($2, public_summary),
                 updated_at = NOW()
             WHERE incident_id = $3 AND workspace_id = $4
             RETURNING incident_id`,
            [body?.isPublic ?? true, body?.publicSummary?.trim() || null, incidentId, workspaceId],
          );
          if (!updRes.rows[0]) throw Object.assign(new Error('Incident not found'), { statusCode: 404 });
          await client.query(
            `INSERT INTO incident_events (incident_id, workspace_id, actor_id, event_type, message, is_public)
             VALUES ($1, $2, $3, 'PUBLIC_UPDATE', $4, TRUE)`,
            [incidentId, workspaceId, authUser.userId, message],
          );
        });
        return jsonResponse(200, { incidentId, publicUpdated: true }, correlationId);
      }

      return errorResponse(404, 'NOT_FOUND', 'Route not found', correlationId);
    } catch (err: unknown) {
      const customStatus = (err as { statusCode?: number })?.statusCode;
      if (customStatus) {
        return errorResponse(customStatus, 'INCIDENT_ERROR', (err as Error).message, correlationId);
      }
      logError('Incident API error', err, { correlationId, workspaceId, userId: authUser.userId });
      return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error', correlationId);
    }
  };
}

export const handler = createIncidentApiHandler();
