import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { ensureUser, extractAuthUser, getCorrelationId, getWorkspaceRole, hasMinimumRole } from '../layer/auth';
import { logError, logInfo } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import { errorResponse, jsonResponse } from '../layer/responseBuilder';
import { DnsLookupFn, SsrfValidationError, validateMonitorUrl } from '../layer/ssrfValidator';
import type { PoolLike } from './workspaceApi';

const MAX_MONITORS_PER_WORKSPACE = 50;
const ALLOWED_INTERVALS = new Set([60, 180, 300, 600, 900]);
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST']);

function parseBody<T>(raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function createMonitorApiHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  lookupFn?: DnsLookupFn,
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
    const serviceId = event.pathParameters?.serviceId;
    const monitorId = event.pathParameters?.monitorId;
    const windowId = event.pathParameters?.windowId;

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

      // ===== SERVICES =====
      if (path === `/api/workspaces/${workspaceId}/services`) {
        if (method === 'GET') {
          const res = await pool.query(
            `SELECT service_id, workspace_id, name, description, is_public, created_at, updated_at
             FROM services WHERE workspace_id = $1 ORDER BY created_at ASC`,
            [workspaceId],
          );
          return jsonResponse(200, { services: res.rows }, correlationId);
        }
        if (method === 'POST') {
          if (!hasMinimumRole(role, 'admin')) {
            return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can create services', correlationId);
          }
          const body = parseBody<{ name?: string; description?: string; isPublic?: boolean }>(event.body);
          const name = body?.name?.trim();
          if (!name || name.length < 2 || name.length > 80) {
            return errorResponse(400, 'INVALID_INPUT', 'Service name must be 2–80 characters', correlationId);
          }
          const res = await pool.query(
            `INSERT INTO services (workspace_id, name, description, is_public, created_by)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING service_id, workspace_id, name, description, is_public, created_at, updated_at`,
            [workspaceId, name, body?.description?.trim() || null, Boolean(body?.isPublic), authUser.userId],
          );
          logInfo('Service created', { correlationId, workspaceId, userId: authUser.userId });
          return jsonResponse(201, { service: res.rows[0] }, correlationId);
        }
      }

      if (serviceId && path === `/api/workspaces/${workspaceId}/services/${serviceId}`) {
        if (method === 'PATCH') {
          if (!hasMinimumRole(role, 'admin')) {
            return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can update services', correlationId);
          }
          const body = parseBody<{ isPublic?: boolean }>(event.body);
          if (typeof body?.isPublic !== 'boolean') {
            return errorResponse(400, 'INVALID_INPUT', 'isPublic boolean is required', correlationId);
          }
          const res = await pool.query(
            `UPDATE services SET is_public = $1, updated_at = NOW()
             WHERE workspace_id = $2 AND service_id = $3
             RETURNING service_id, is_public`,
            [body.isPublic, workspaceId, serviceId],
          );
          if (!res.rows[0]) return errorResponse(404, 'NOT_FOUND', 'Service not found', correlationId);
          return jsonResponse(200, { service: res.rows[0] }, correlationId);
        }
        if (method === 'DELETE') {
          if (!hasMinimumRole(role, 'admin')) {
            return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can delete services', correlationId);
          }
          const res = await pool.query(
            `DELETE FROM services WHERE workspace_id = $1 AND service_id = $2 RETURNING service_id`,
            [workspaceId, serviceId],
          );
          if (!res.rows[0]) return errorResponse(404, 'NOT_FOUND', 'Service not found', correlationId);
          return jsonResponse(200, { deleted: true, serviceId }, correlationId);
        }
      }

      // ===== MONITORS =====
      if (path === `/api/workspaces/${workspaceId}/monitors`) {
        if (method === 'GET') {
          const res = await pool.query(
            `SELECT m.*, s.name AS service_name,
                    lc.response_ms AS last_response_ms,
                    u24.uptime_24h
             FROM monitors m
             JOIN services s ON s.service_id = m.service_id AND s.workspace_id = m.workspace_id
             LEFT JOIN LATERAL (
               SELECT response_ms
               FROM health_check_results hcr
               WHERE hcr.workspace_id = m.workspace_id AND hcr.monitor_id = m.monitor_id
               ORDER BY hcr.checked_at DESC
               LIMIT 1
             ) lc ON TRUE
             LEFT JOIN LATERAL (
               SELECT CASE WHEN COUNT(*) FILTER (WHERE status != 'in_maintenance') = 0 THEN NULL
                           ELSE ROUND((COUNT(*) FILTER (WHERE status = 'success')::numeric * 100.0) /
                                      COUNT(*) FILTER (WHERE status != 'in_maintenance'), 1)::float8
                      END AS uptime_24h
               FROM health_check_results hcr
               WHERE hcr.workspace_id = m.workspace_id
                 AND hcr.monitor_id = m.monitor_id
                 AND hcr.checked_at >= NOW() - INTERVAL '24 hours'
             ) u24 ON TRUE
             WHERE m.workspace_id = $1
             ORDER BY m.created_at DESC
             LIMIT 100`,
            [workspaceId],
          );
          return jsonResponse(200, { monitors: res.rows }, correlationId);
        }

        if (method === 'POST') {
          if (!hasMinimumRole(role, 'admin')) {
            return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can create monitors', correlationId);
          }
          const body = parseBody<{
            serviceId?: string;
            name?: string;
            url?: string;
            httpMethod?: string;
            expectedStatusCodes?: number[];
            timeoutMs?: number;
            intervalSeconds?: number;
            failureThreshold?: number;
            recoveryThreshold?: number;
          }>(event.body);

          const targetServiceId = body?.serviceId?.trim();
          const name = body?.name?.trim();
          const url = body?.url?.trim();
          const httpMethod = (body?.httpMethod || 'GET').toUpperCase();
          const timeoutMs = Number(body?.timeoutMs ?? 5000);
          const intervalSeconds = Number(body?.intervalSeconds ?? 60);
          const failureThreshold = Number(body?.failureThreshold ?? 3);
          const recoveryThreshold = Number(body?.recoveryThreshold ?? 2);
          const expectedCodes = Array.isArray(body?.expectedStatusCodes) && body.expectedStatusCodes.length > 0
            ? body.expectedStatusCodes.map(Number)
            : [200];

          if (!targetServiceId || !name || !url) {
            return errorResponse(400, 'INVALID_INPUT', 'serviceId, name, and url are required', correlationId);
          }
          if (!ALLOWED_METHODS.has(httpMethod)) {
            return errorResponse(400, 'INVALID_METHOD', 'httpMethod must be GET, HEAD, or POST', correlationId);
          }
          if (timeoutMs < 1000 || timeoutMs > 15000) {
            return errorResponse(400, 'INVALID_TIMEOUT', 'timeoutMs must be between 1000 and 15000', correlationId);
          }
          if (!ALLOWED_INTERVALS.has(intervalSeconds)) {
            return errorResponse(400, 'INVALID_INTERVAL', 'intervalSeconds must be 60, 180, 300, 600, or 900', correlationId);
          }
          if (failureThreshold < 1 || failureThreshold > 10 || recoveryThreshold < 1 || recoveryThreshold > 10) {
            return errorResponse(400, 'INVALID_THRESHOLD', 'Thresholds must be between 1 and 10', correlationId);
          }

          // Enforce SSRF protection before persisting
          await validateMonitorUrl(url, lookupFn);

          // Enforce per-workspace monitor quota
          const countRes = await pool.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM monitors WHERE workspace_id = $1`,
            [workspaceId],
          );
          if (Number(countRes.rows[0]?.cnt || '0') >= MAX_MONITORS_PER_WORKSPACE) {
            return errorResponse(429, 'QUOTA_EXCEEDED', `Workspace monitor limit (${MAX_MONITORS_PER_WORKSPACE}) reached`, correlationId);
          }

          const res = await pool.query(
            `INSERT INTO monitors (
               workspace_id, service_id, name, url, http_method, expected_status_codes,
               timeout_ms, interval_seconds, failure_threshold, recovery_threshold
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING *`,
            [
              workspaceId,
              targetServiceId,
              name,
              url,
              httpMethod,
              expectedCodes,
              timeoutMs,
              intervalSeconds,
              failureThreshold,
              recoveryThreshold,
            ],
          );
          logInfo('Monitor created', { correlationId, workspaceId, userId: authUser.userId });
          return jsonResponse(201, { monitor: res.rows[0] }, correlationId);
        }
      }

      if (monitorId && path === `/api/workspaces/${workspaceId}/monitors/${monitorId}`) {
        if (method === 'DELETE') {
          if (!hasMinimumRole(role, 'admin')) {
            return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can delete monitors', correlationId);
          }
          const res = await pool.query(
            `DELETE FROM monitors WHERE workspace_id = $1 AND monitor_id = $2 RETURNING monitor_id`,
            [workspaceId, monitorId],
          );
          if (!res.rows[0]) return errorResponse(404, 'NOT_FOUND', 'Monitor not found', correlationId);
          return jsonResponse(200, { deleted: true, monitorId }, correlationId);
        }
      }

      if (monitorId && method === 'POST' && path === `/api/workspaces/${workspaceId}/monitors/${monitorId}/pause`) {
        if (!hasMinimumRole(role, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can pause monitors', correlationId);
        }
        const res = await pool.query(
          `UPDATE monitors SET monitor_status = 'paused', updated_at = NOW()
           WHERE workspace_id = $1 AND monitor_id = $2 RETURNING monitor_id, monitor_status`,
          [workspaceId, monitorId],
        );
        if (!res.rows[0]) return errorResponse(404, 'NOT_FOUND', 'Monitor not found', correlationId);
        return jsonResponse(200, { monitor: res.rows[0] }, correlationId);
      }

      if (monitorId && method === 'POST' && path === `/api/workspaces/${workspaceId}/monitors/${monitorId}/resume`) {
        if (!hasMinimumRole(role, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can resume monitors', correlationId);
        }
        const res = await pool.query(
          `UPDATE monitors SET monitor_status = 'active', next_check_at = NOW(), updated_at = NOW()
           WHERE workspace_id = $1 AND monitor_id = $2 RETURNING monitor_id, monitor_status`,
          [workspaceId, monitorId],
        );
        if (!res.rows[0]) return errorResponse(404, 'NOT_FOUND', 'Monitor not found', correlationId);
        return jsonResponse(200, { monitor: res.rows[0] }, correlationId);
      }

      if (monitorId && method === 'GET' && path === `/api/workspaces/${workspaceId}/monitors/${monitorId}/checks`) {
        const res = await pool.query(
          `SELECT check_id, monitor_id, status, http_status, response_ms, failure_reason, checked_at
           FROM health_check_results
           WHERE workspace_id = $1 AND monitor_id = $2
           ORDER BY checked_at DESC
           LIMIT 50`,
          [workspaceId, monitorId],
        );
        return jsonResponse(200, { checks: res.rows }, correlationId);
      }

      // ===== MAINTENANCE WINDOWS =====
      if (path === `/api/workspaces/${workspaceId}/maintenance-windows`) {
        if (method === 'GET') {
          const res = await pool.query(
            `SELECT window_id, workspace_id, service_id, title, description, starts_at, ends_at, suppress_alerts, is_public, created_at
             FROM maintenance_windows
             WHERE workspace_id = $1
             ORDER BY starts_at DESC`,
            [workspaceId],
          );
          return jsonResponse(200, { maintenanceWindows: res.rows }, correlationId);
        }
        if (method === 'POST') {
          if (!hasMinimumRole(role, 'admin')) {
            return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can schedule maintenance windows', correlationId);
          }
          const body = parseBody<{
            serviceId?: string | null;
            title?: string;
            description?: string;
            startsAt?: string;
            endsAt?: string;
            suppressAlerts?: boolean;
            isPublic?: boolean;
          }>(event.body);
          const title = body?.title?.trim();
          const startsAt = body?.startsAt ? new Date(body.startsAt) : null;
          const endsAt = body?.endsAt ? new Date(body.endsAt) : null;
          if (!title || !startsAt || !endsAt || Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) {
            return errorResponse(400, 'INVALID_WINDOW', 'Valid title, startsAt, and endsAt (endsAt > startsAt) are required', correlationId);
          }
          const res = await pool.query(
            `INSERT INTO maintenance_windows (
               workspace_id, service_id, title, description, starts_at, ends_at, suppress_alerts, is_public, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING *`,
            [
              workspaceId,
              body?.serviceId || null,
              title,
              body?.description?.trim() || null,
              startsAt.toISOString(),
              endsAt.toISOString(),
              body?.suppressAlerts ?? true,
              body?.isPublic ?? true,
              authUser.userId,
            ],
          );
          logInfo('Maintenance window created', { correlationId, workspaceId, userId: authUser.userId });
          return jsonResponse(201, { maintenanceWindow: res.rows[0] }, correlationId);
        }
      }

      if (windowId && method === 'DELETE' && path === `/api/workspaces/${workspaceId}/maintenance-windows/${windowId}`) {
        if (!hasMinimumRole(role, 'admin')) {
          return errorResponse(403, 'FORBIDDEN', 'Only owners and admins can delete maintenance windows', correlationId);
        }
        const res = await pool.query(
          `DELETE FROM maintenance_windows WHERE workspace_id = $1 AND window_id = $2 RETURNING window_id`,
          [workspaceId, windowId],
        );
        if (!res.rows[0]) return errorResponse(404, 'NOT_FOUND', 'Maintenance window not found', correlationId);
        return jsonResponse(200, { deleted: true, windowId }, correlationId);
      }

      return errorResponse(404, 'NOT_FOUND', 'Route not found', correlationId);
    } catch (err: unknown) {
      if (err instanceof SsrfValidationError) {
        return errorResponse(400, 'SSRF_VALIDATION_FAILED', err.message, correlationId);
      }
      const pgCode = (err as { code?: string })?.code;
      if (pgCode === '23505') {
        return errorResponse(409, 'DUPLICATE_RESOURCE', 'Resource with that name already exists', correlationId);
      }
      if (pgCode === '23503') {
        return errorResponse(400, 'INVALID_REFERENCE', 'Referenced service does not belong to this workspace', correlationId);
      }
      logError('Monitor API error', err, { correlationId, workspaceId, userId: authUser.userId });
      return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error', correlationId);
    }
  };
}

export const handler = createMonitorApiHandler();
