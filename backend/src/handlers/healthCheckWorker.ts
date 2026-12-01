import crypto from 'node:crypto';
import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { emitMetric, logError, logInfo, logWarn } from '../layer/logger';
import { getPool, withTransaction } from '../layer/pgHelper';
import { probeHttpEndpoint, ProbeResult } from '../layer/ssrfValidator';
import type { PoolLike } from './workspaceApi';

export type ProbeFn = typeof probeHttpEndpoint;

interface MonitorRow {
  monitor_id: string;
  workspace_id: string;
  service_id: string;
  name: string;
  url: string;
  http_method: 'GET' | 'HEAD' | 'POST';
  expected_status_codes: number[];
  timeout_ms: number;
  failure_threshold: number;
  recovery_threshold: number;
  auto_resolve_on_recovery?: boolean;
  monitor_status: string;
  health_state: string;
  consecutive_failures: number;
  consecutive_successes: number;
  in_flight: boolean;
  dispatch_lease_token: string | null;
  cooldown_until: string | null;
}

export function createHealthCheckWorkerHandler(
  getPoolFn: () => Promise<PoolLike> = getPool,
  probeFn: ProbeFn = probeHttpEndpoint,
) {
  return async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
    const failures: SQSBatchItemFailure[] = [];
    const pool = await getPoolFn();

    for (const record of event.Records) {
      let msg: { monitorId?: string; workspaceId?: string; leaseToken?: string; correlationId?: string };
      try {
        msg = JSON.parse(record.body);
      } catch {
        logWarn('Invalid SQS JSON in health-check-worker; dropping message', { messageId: record.messageId });
        continue;
      }

      const { monitorId, workspaceId, leaseToken, correlationId } = msg;
      if (!monitorId || !workspaceId || !leaseToken) {
        logWarn('Incomplete health check payload; dropping message', { messageId: record.messageId });
        continue;
      }

      try {
        const monRes = await pool.query<MonitorRow>(
          `SELECT monitor_id, workspace_id, service_id, name, url, http_method, expected_status_codes,
                  timeout_ms, failure_threshold, recovery_threshold, auto_resolve_on_recovery,
                  monitor_status, health_state, consecutive_failures, consecutive_successes,
                  in_flight, dispatch_lease_token, cooldown_until
           FROM monitors
           WHERE monitor_id = $1 AND workspace_id = $2`,
          [monitorId, workspaceId],
        );
        const monitor = monRes.rows[0];
        if (!monitor || monitor.monitor_status !== 'active' || monitor.dispatch_lease_token !== leaseToken) {
          logInfo('Skipping stale or duplicate health check delivery', { correlationId, monitorId, workspaceId });
          continue;
        }

        const probe: ProbeResult = await probeFn({
          url: monitor.url,
          method: monitor.http_method,
          expectedStatusCodes: monitor.expected_status_codes,
          timeoutMs: monitor.timeout_ms,
        });
        emitMetric('HealthCheckLatencyMs', probe.responseMs, 'Milliseconds', {
          Environment: process.env.ENVIRONMENT || 'dev',
        });
        if (probe.status !== 'success') {
          emitMetric('HealthCheckFailures', 1, 'Count', {
            Environment: process.env.ENVIRONMENT || 'dev',
          });
        }

        await withTransaction(pool, async (client) => {
          const lockedRes = await client.query<MonitorRow>(
            `SELECT monitor_id, workspace_id, service_id, name, health_state,
                    consecutive_failures, consecutive_successes, failure_threshold,
                    recovery_threshold, auto_resolve_on_recovery, dispatch_lease_token, cooldown_until
             FROM monitors
             WHERE monitor_id = $1 AND dispatch_lease_token = $2
             FOR UPDATE`,
            [monitorId, leaseToken],
          );
          const locked = lockedRes.rows[0];
          if (!locked) {
            return; // Lease was superseded while probe ran
          }

          const maintRes = await client.query<{ suppress_alerts: boolean }>(
            `SELECT suppress_alerts
             FROM maintenance_windows
             WHERE workspace_id = $1
               AND (service_id = $2 OR service_id IS NULL)
               AND NOW() BETWEEN starts_at AND ends_at
             ORDER BY suppress_alerts DESC
             LIMIT 1`,
            [workspaceId, locked.service_id],
          );
          const activeMaint = maintRes.rows[0];
          const isSuppressedMaint = Boolean(activeMaint?.suppress_alerts);
          const resultStatus = activeMaint && probe.status !== 'success' ? 'in_maintenance' : probe.status;

          await client.query(
            `INSERT INTO health_check_results (monitor_id, workspace_id, status, http_status, response_ms, failure_reason)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [monitorId, workspaceId, resultStatus, probe.httpStatus, probe.responseMs, probe.failureReason],
          );

          let nextState = locked.health_state;
          let nextFailures = locked.consecutive_failures;
          let nextSuccesses = locked.consecutive_successes;
          let nextCooldown = locked.cooldown_until;
          let stateChanged = false;

          if (isSuppressedMaint) {
            nextState = 'maintenance';
            nextFailures = 0;
            nextSuccesses = 0;
          } else if (probe.status !== 'success') {
            nextFailures = locked.consecutive_failures + 1;
            nextSuccesses = 0;
            const cooldownExpired = !locked.cooldown_until || new Date(locked.cooldown_until).getTime() <= Date.now();
            if (nextFailures >= locked.failure_threshold && cooldownExpired && locked.health_state !== 'down') {
              nextState = 'down';
              stateChanged = true;
            }
          } else {
            nextSuccesses = locked.consecutive_successes + 1;
            nextFailures = 0;
            if (locked.health_state === 'unknown') {
              nextState = 'up';
              stateChanged = true;
            } else if (locked.health_state === 'down' && nextSuccesses >= locked.recovery_threshold) {
              nextState = 'up';
              nextCooldown = new Date(Date.now() + 5 * 60 * 1000).toISOString();
              stateChanged = true;
            } else if (locked.health_state === 'maintenance' && nextSuccesses >= locked.recovery_threshold) {
              nextState = 'up';
              stateChanged = true;
            }
          }

          await client.query(
            `UPDATE monitors
             SET health_state = $1,
                 consecutive_failures = $2,
                 consecutive_successes = $3,
                 cooldown_until = $4,
                 last_checked_at = NOW(),
                 in_flight = FALSE,
                 dispatch_lease_token = NULL,
                 updated_at = NOW()
             WHERE monitor_id = $5 AND dispatch_lease_token = $6`,
            [nextState, nextFailures, nextSuccesses, nextCooldown, monitorId, leaseToken],
          );

          if (stateChanged) {
            await client.query(
              `INSERT INTO outbox (workspace_id, aggregate_type, aggregate_id, event_type, dedup_key, payload)
               VALUES ($1, 'monitor', $2, 'MONITOR_STATUS_CHANGED', $3, $4::jsonb)
               ON CONFLICT (dedup_key) DO NOTHING`,
              [
                workspaceId,
                monitorId,
                `monitor:${monitorId}:${nextState}:${leaseToken}`,
                JSON.stringify({
                  eventId: crypto.randomUUID(),
                  workspaceId,
                  serviceId: locked.service_id,
                  monitorId,
                  monitorName: locked.name,
                  previousState: locked.health_state,
                  newState: nextState,
                  checkStatus: resultStatus,
                  responseMs: probe.responseMs,
                  httpStatus: probe.httpStatus,
                  correlationId,
                }),
              ],
            );

            // Phase C: Auto-incident creation when transitioning to down
            if (nextState === 'down') {
              const incRes = await client.query<{ incident_id: string }>(
                `INSERT INTO incidents (workspace_id, service_id, source_monitor_id, title, severity, status, source)
                 VALUES ($1, $2, $3, $4, 'sev2', 'investigating', 'auto')
                 ON CONFLICT DO NOTHING
                 RETURNING incident_id`,
                [workspaceId, locked.service_id, monitorId, `${locked.name} is down`],
              );
              const createdInc = incRes.rows[0];
              if (createdInc) {
                await client.query(
                  `INSERT INTO incident_monitors (incident_id, workspace_id, monitor_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
                  [createdInc.incident_id, workspaceId, monitorId],
                );
                await client.query(
                  `INSERT INTO incident_events (incident_id, workspace_id, actor_id, event_type, message, is_public)
                   VALUES ($1, $2, NULL, 'CREATED', $3, TRUE)`,
                  [createdInc.incident_id, workspaceId, `Monitor "${locked.name}" failed ${locked.failure_threshold} consecutive checks.`],
                );
                await client.query(
                  `INSERT INTO outbox (workspace_id, aggregate_type, aggregate_id, event_type, dedup_key, payload)
                   VALUES ($1, 'incident', $2, 'INCIDENT_CREATED', $3, $4::jsonb)
                   ON CONFLICT (dedup_key) DO NOTHING`,
                  [
                    workspaceId,
                    createdInc.incident_id,
                    `incident:${createdInc.incident_id}:created`,
                    JSON.stringify({
                      incidentId: createdInc.incident_id,
                      workspaceId,
                      serviceId: locked.service_id,
                      monitorId,
                      title: `${locked.name} is down`,
                      severity: 'sev2',
                      correlationId,
                    }),
                  ],
                );
              }
            }

            // Phase C: Auto-resolve open auto-incident on recovery when all linked monitors are up
            if (nextState === 'up' && locked.health_state === 'down') {
              const openIncRes = await client.query<{ incident_id: string }>(
                `SELECT i.incident_id
                 FROM incidents i
                 JOIN incident_monitors im ON im.incident_id = i.incident_id
                 WHERE im.monitor_id = $1 AND i.source = 'auto' AND i.status != 'resolved'
                 FOR UPDATE`,
                [monitorId],
              );
              for (const inc of openIncRes.rows) {
                const otherDownRes = await client.query<{ cnt: string }>(
                  `SELECT COUNT(*)::text AS cnt
                   FROM incident_monitors im
                   JOIN monitors m ON m.monitor_id = im.monitor_id
                   WHERE im.incident_id = $1 AND m.monitor_id != $2 AND m.health_state = 'down'`,
                  [inc.incident_id, monitorId],
                );
                const otherDown = Number(otherDownRes.rows[0]?.cnt || '0') > 0;
                const autoResolve = locked.auto_resolve_on_recovery !== false;

                if (autoResolve && !otherDown) {
                  await client.query(
                    `UPDATE incidents
                     SET status = 'resolved', resolved_by = NULL, resolved_at = NOW(), updated_at = NOW()
                     WHERE incident_id = $1 AND status != 'resolved'`,
                    [inc.incident_id],
                  );
                  await client.query(
                    `INSERT INTO incident_events (incident_id, workspace_id, actor_id, event_type, message, is_public)
                     VALUES ($1, $2, NULL, 'RESOLVED', $3, TRUE)`,
                    [inc.incident_id, workspaceId, `Monitor "${locked.name}" recovered; incident auto-resolved.`],
                  );
                  await client.query(
                    `INSERT INTO outbox (workspace_id, aggregate_type, aggregate_id, event_type, dedup_key, payload)
                     VALUES ($1, 'incident', $2, 'INCIDENT_RESOLVED', $3, $4::jsonb)
                     ON CONFLICT (dedup_key) DO NOTHING`,
                    [
                      workspaceId,
                      inc.incident_id,
                      `incident:${inc.incident_id}:resolved`,
                      JSON.stringify({
                        incidentId: inc.incident_id,
                        workspaceId,
                        monitorId,
                        correlationId,
                      }),
                    ],
                  );
                } else {
                  await client.query(
                    `INSERT INTO incident_events (incident_id, workspace_id, actor_id, event_type, message, is_public)
                     VALUES ($1, $2, NULL, 'PUBLIC_UPDATE', $3, TRUE)`,
                    [inc.incident_id, workspaceId, `Monitor "${locked.name}" recovered.`],
                  );
                }
              }
            }
          }
        });
      } catch (err) {
        logError('Health check worker failed processing record', err, { correlationId, monitorId, workspaceId });
        failures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures: failures };
  };
}

export const handler = createHealthCheckWorkerHandler();
