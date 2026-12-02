import crypto from 'node:crypto';
import { logInfo } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import type { PoolLike } from './workspaceApi';

interface EscalationCandidate {
  incident_id: string;
  workspace_id: string;
  title: string;
  escalate_to_role: string;
}

export function createMaintenanceHandler(getPoolFn: () => Promise<PoolLike> = getPool) {
  return async function handler(): Promise<{ escalated: number; ticketsCleaned: number }> {
    const correlationId = crypto.randomUUID();
    const pool = await getPoolFn();

    const escalated = await withTransaction(pool, async (client) => {
      const dueRes = await client.query<EscalationCandidate>(
        `SELECT i.incident_id, i.workspace_id, i.title, ep.escalate_to_role
         FROM incidents i
         JOIN LATERAL (
           SELECT escalate_to_role
           FROM escalation_policies ep
           WHERE ep.workspace_id = i.workspace_id
             AND ep.enabled = TRUE
             AND i.created_at <= NOW() - (ep.unacked_after_minutes || ' minutes')::interval
           ORDER BY ep.unacked_after_minutes ASC
           LIMIT 1
         ) ep ON TRUE
         WHERE i.status != 'resolved'
           AND i.acknowledged_at IS NULL
           AND i.escalated = FALSE
           AND NOT EXISTS (
             SELECT 1 FROM maintenance_windows mw
             WHERE mw.workspace_id = i.workspace_id
               AND (mw.service_id = i.service_id OR mw.service_id IS NULL)
               AND mw.suppress_alerts = TRUE
               AND NOW() BETWEEN mw.starts_at AND mw.ends_at
           )
         FOR UPDATE OF i SKIP LOCKED`,
      );

      let count = 0;
      for (const inc of dueRes.rows) {
        await client.query(
          `UPDATE incidents SET escalated = TRUE, escalated_at = NOW(), updated_at = NOW() WHERE incident_id = $1`,
          [inc.incident_id],
        );
        await client.query(
          `INSERT INTO incident_events (incident_id, workspace_id, actor_id, event_type, message, is_public)
           VALUES ($1, $2, NULL, 'ESCALATED', $3, FALSE)`,
          [inc.incident_id, inc.workspace_id, `Incident escalated to ${inc.escalate_to_role} due to unacknowledged timeout.`],
        );
        await client.query(
          `INSERT INTO outbox (workspace_id, aggregate_type, aggregate_id, event_type, dedup_key, payload)
           VALUES ($1, 'incident', $2, 'INCIDENT_ESCALATED', $3, $4::jsonb)
           ON CONFLICT (dedup_key) DO NOTHING`,
          [
            inc.workspace_id,
            inc.incident_id,
            `incident:${inc.incident_id}:escalated`,
            JSON.stringify({
              incidentId: inc.incident_id,
              workspaceId: inc.workspace_id,
              title: inc.title,
              escalateToRole: inc.escalate_to_role,
              correlationId,
            }),
          ],
        );
        count++;
      }
      return count;
    });

    const cleanRes = await pool.query(
      `DELETE FROM ws_tickets WHERE expires_at < NOW() - INTERVAL '1 hour'`,
    );
    const ticketsCleaned = cleanRes.rowCount || 0;

    // Phase D: Bounded 90-day retention cleanup for health_check_results
    const checksCleanRes = await pool.query(
      `DELETE FROM health_check_results
       WHERE check_id IN (
         SELECT check_id FROM health_check_results
         WHERE checked_at < NOW() - INTERVAL '90 days'
         LIMIT 5000
       )`,
    );
    const oldChecksDeleted = checksCleanRes.rowCount || 0;

    logInfo('Maintenance & escalation sweep completed', { correlationId, escalated, ticketsCleaned, oldChecksDeleted });
    return { escalated, ticketsCleaned };
  };
}

export const handler = createMaintenanceHandler();
