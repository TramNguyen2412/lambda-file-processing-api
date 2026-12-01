import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { getCorrelationId } from '../layer/auth';
import { logError } from '../layer/logger';
import { getPool } from '../layer/pgHelper';
import { errorResponse } from '../layer/responseBuilder';
import type { PoolLike } from './workspaceApi';

function deriveServiceStatus(states: string[]): 'operational' | 'degraded' | 'major_outage' | 'maintenance' {
  if (states.length === 0) return 'operational';
  if (states.some((s) => s === 'maintenance')) return 'maintenance';
  const downCount = states.filter((s) => s === 'down').length;
  if (downCount === states.length) return 'major_outage';
  if (downCount > 0 || states.some((s) => s === 'degraded')) return 'degraded';
  return 'operational';
}

export function createStatusPageApiHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
  return async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
    const correlationId = getCorrelationId(event);
    const slug = event.pathParameters?.slug?.trim().toLowerCase();
    if (!slug) {
      return errorResponse(404, 'NOT_FOUND', 'Status page not found', correlationId);
    }

    try {
      const pool = await getPoolFn();
      const wsRes = await pool.query<{ workspace_id: string; name: string; slug: string; status_page_enabled: boolean }>(
        `SELECT workspace_id, name, slug, status_page_enabled
         FROM workspaces
         WHERE slug = $1`,
        [slug],
      );
      const ws = wsRes.rows[0];
      if (!ws || !ws.status_page_enabled) {
        // Return 404 for both disabled and nonexistent slugs to prevent enumeration
        return errorResponse(404, 'NOT_FOUND', 'Status page not found', correlationId);
      }

      const [svcRes, monStatesRes, incRes, maintRes] = await Promise.all([
        pool.query<{ service_id: string; name: string; description: string | null }>(
          `SELECT service_id, name, description
           FROM services
           WHERE workspace_id = $1 AND is_public = TRUE
           ORDER BY name ASC`,
          [ws.workspace_id],
        ),
        pool.query<{ service_id: string; health_state: string }>(
          `SELECT m.service_id, m.health_state
           FROM monitors m
           JOIN services s ON s.service_id = m.service_id AND s.workspace_id = m.workspace_id
           WHERE m.workspace_id = $1 AND s.is_public = TRUE AND m.monitor_status = 'active'`,
          [ws.workspace_id],
        ),
        pool.query<{
          incident_id: string;
          service_id: string | null;
          title: string;
          public_summary: string | null;
          severity: string;
          status: string;
          created_at: string;
          resolved_at: string | null;
        }>(
          `SELECT incident_id, service_id, title, public_summary, severity, status, created_at, resolved_at
           FROM incidents
           WHERE workspace_id = $1 AND is_public = TRUE
           ORDER BY created_at DESC
           LIMIT 20`,
          [ws.workspace_id],
        ),
        pool.query<{
          window_id: string;
          service_id: string | null;
          title: string;
          description: string | null;
          starts_at: string;
          ends_at: string;
        }>(
          `SELECT window_id, service_id, title, description, starts_at, ends_at
           FROM maintenance_windows
           WHERE workspace_id = $1 AND is_public = TRUE AND ends_at >= NOW() - INTERVAL '7 days'
           ORDER BY starts_at DESC
           LIMIT 10`,
          [ws.workspace_id],
        ),
      ]);

      const statesByService = new Map<string, string[]>();
      for (const row of monStatesRes.rows) {
        const arr = statesByService.get(row.service_id) || [];
        arr.push(row.health_state);
        statesByService.set(row.service_id, arr);
      }

      const publicIncidentIds = incRes.rows.map((i) => i.incident_id);
      const eventsByIncident = new Map<string, Array<{ event_type: string; message: string; created_at: string }>>();
      if (publicIncidentIds.length > 0) {
        const evRes = await pool.query<{ incident_id: string; event_type: string; message: string; created_at: string }>(
          `SELECT incident_id, event_type, message, created_at
           FROM incident_events
           WHERE incident_id = ANY($1::uuid[]) AND is_public = TRUE
           ORDER BY created_at ASC`,
          [publicIncidentIds],
        );
        for (const ev of evRes.rows) {
          const list = eventsByIncident.get(ev.incident_id) || [];
          list.push({ event_type: ev.event_type, message: ev.message, created_at: ev.created_at });
          eventsByIncident.set(ev.incident_id, list);
        }
      }

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=15',
          'X-Correlation-Id': correlationId,
        },
        body: JSON.stringify({
          workspace: { name: ws.name, slug: ws.slug },
          services: svcRes.rows.map((s) => ({
            serviceId: s.service_id,
            name: s.name,
            description: s.description,
            status: deriveServiceStatus(statesByService.get(s.service_id) || []),
          })),
          incidents: incRes.rows.map((i) => ({
            incidentId: i.incident_id,
            serviceId: i.service_id,
            title: i.title,
            publicSummary: i.public_summary,
            severity: i.severity,
            status: i.status,
            createdAt: i.created_at,
            resolvedAt: i.resolved_at,
            updates: eventsByIncident.get(i.incident_id) || [],
          })),
          maintenanceWindows: maintRes.rows.map((w) => ({
            windowId: w.window_id,
            serviceId: w.service_id,
            title: w.title,
            description: w.description,
            startsAt: w.starts_at,
            endsAt: w.ends_at,
          })),
        }),
      };
    } catch (err) {
      logError('Status page API error', err, { correlationId, slug });
      return errorResponse(500, 'INTERNAL_ERROR', 'Internal server error', correlationId);
    }
  };
}

export const handler = createStatusPageApiHandler();
