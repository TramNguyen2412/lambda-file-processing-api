import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, SQSEvent } from 'aws-lambda';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { isPrivateOrReservedIp, SsrfValidationError, validateMonitorUrl } from '../src/layer/ssrfValidator';
import { createMonitorApiHandler } from '../src/handlers/monitorApi';
import { createHealthCheckDispatcherHandler } from '../src/handlers/healthCheckDispatcher';
import { createHealthCheckWorkerHandler } from '../src/handlers/healthCheckWorker';
import { createOutboxPublisherHandler } from '../src/handlers/outboxPublisher';
import { createAuditConsumerHandler } from '../src/handlers/auditConsumer';
import { createSummaryConsumerHandler } from '../src/handlers/summaryConsumer';
import type { PoolLike } from '../src/handlers/workspaceApi';

function okResult<T extends QueryResultRow = QueryResultRow>(rows: T[] = []): QueryResult<T> {
  return { rows, rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] } as unknown as QueryResult<T>;
}

test('SSRF validator blocks private, loopback, IMDS, CGNAT, ULA, IPv4-mapped IPv6, and credentials', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1']) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
  }
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);

  await assert.rejects(() => validateMonitorUrl('http://user:pass@example.com/health'), SsrfValidationError);
  await assert.rejects(() => validateMonitorUrl('https://example.com:22/health'), SsrfValidationError);
  await assert.rejects(
    () => validateMonitorUrl('https://rebind.example.com/health', async () => [{ address: '169.254.169.254', family: 4 }]),
    SsrfValidationError,
  );

  const valid = await validateMonitorUrl('https://api.example.com/health', async () => [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(valid.resolvedIp, '93.184.216.34');
});

test('monitorApi enforces RBAC, SSRF validation, and workspace monitor quota', async () => {
  const wsId = crypto.randomUUID();
  const svcId = crypto.randomUUID();
  let role = 'viewer';
  let monitorCount = 0;

  const pool: PoolLike = {
    connect: async () => ({ query: async () => okResult(), release: () => {} }) as unknown as PoolClient,
    query: async <T extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<T>> => {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (sql.startsWith('INSERT INTO users')) return okResult();
      if (sql.startsWith('SELECT role FROM workspace_members')) return okResult([{ role } as unknown as T]);
      if (sql.startsWith('SELECT COUNT(*)::text AS cnt FROM monitors')) return okResult([{ cnt: String(monitorCount) } as unknown as T]);
      if (sql.startsWith('INSERT INTO monitors')) return okResult([{ monitor_id: crypto.randomUUID() } as unknown as T]);
      return okResult();
    },
  };

  const handler = createMonitorApiHandler(
    async () => pool,
    async () => [{ address: '93.184.216.34', family: 4 }],
  );

  const makeReq = (body: unknown) =>
    ({
      rawPath: `/api/workspaces/${wsId}/monitors`,
      pathParameters: { workspaceId: wsId },
      headers: {},
      body: JSON.stringify(body),
      requestContext: {
        requestId: 'r1',
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'u1', email: 'u1@example.com' } } },
      },
    }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

  const r1 = await handler(makeReq({ serviceId: svcId, name: 'API', url: 'https://api.example.com/health' }));
  assert.equal(r1.statusCode, 403);

  role = 'admin';
  const r2 = await handler(makeReq({ serviceId: svcId, name: 'IMDS', url: 'http://169.254.169.254/latest/meta-data/' }));
  assert.equal(r2.statusCode, 400);
  assert.equal(JSON.parse(r2.body!).error.code, 'SSRF_VALIDATION_FAILED');

  monitorCount = 50;
  const r3 = await handler(makeReq({ serviceId: svcId, name: 'OverQuota', url: 'https://api.example.com/health' }));
  assert.equal(r3.statusCode, 429);
});

test('healthCheckDispatcher compensates SQS SendMessageBatch partial failures', async () => {
  process.env.HEALTH_CHECK_QUEUE_URL = 'https://sqs.ap-southeast-2.amazonaws.com/123/shm-health-check-queue';
  const m1 = crypto.randomUUID();
  const m2 = crypto.randomUUID();
  let compensatedIds: string[] = [];

  let capturedDispatchSql = '';
  const client = {
    query: async <T extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<T>> => {
      if (text.includes('WITH due AS')) {
        capturedDispatchSql = text;
        return okResult([
          { monitor_id: m1, workspace_id: 'ws-1' },
          { monitor_id: m2, workspace_id: 'ws-1' },
        ] as unknown as T[]);
      }
      return okResult();
    },
    release: () => {},
  } as unknown as PoolClient;

  const pool: PoolLike = {
    connect: async () => client,
    query: async <T extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<QueryResult<T>> => {
      if (text.includes('SET in_flight = FALSE')) {
        compensatedIds = params[0] as string[];
      }
      return okResult();
    },
  };

  const dispatcher = createHealthCheckDispatcherHandler(
    async () => pool,
    async () => ({ failedIds: [m2] }),
  );
  const res = await dispatcher();
  assert.equal(res.claimed, 2);
  assert.equal(res.enqueued, 1);
  assert.equal(res.compensated, 1);
  assert.deepEqual(compensatedIds, [m2]);
  assert.ok(capturedDispatchSql.includes('m.next_check_at +'));
  assert.ok(capturedDispatchSql.includes('GREATEST(m.interval_seconds - 5, 10)'));
});

test('healthCheckWorker fences stale leaseToken, resets counters in maintenance, and sets cooldown on recovery', async () => {
  const monitorId = crypto.randomUUID();
  const wsId = crypto.randomUUID();
  const svcId = crypto.randomUUID();

  let state = {
    monitor_id: monitorId,
    workspace_id: wsId,
    service_id: svcId,
    name: 'Auth API',
    url: 'https://api.example.com/health',
    http_method: 'GET' as const,
    expected_status_codes: [200],
    timeout_ms: 5000,
    failure_threshold: 2,
    recovery_threshold: 1,
    monitor_status: 'active',
    health_state: 'up',
    consecutive_failures: 1,
    consecutive_successes: 0,
    in_flight: true,
    dispatch_lease_token: 'lease-current' as string | null,
    cooldown_until: null as string | null,
  };
  let maintenanceActive = true;
  const outboxEvents: string[] = [];
  const checkResults: string[] = [];

  const runSql = async <T extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return okResult();
    if (sql.includes('FROM monitors WHERE monitor_id = $1 AND workspace_id = $2')) return okResult([state as unknown as T]);
    if (sql.includes('FROM monitors WHERE monitor_id = $1 AND dispatch_lease_token = $2 FOR UPDATE')) {
      return state.dispatch_lease_token === params[1] ? okResult([state as unknown as T]) : okResult();
    }
    if (sql.includes('FROM maintenance_windows')) {
      return maintenanceActive ? okResult([{ suppress_alerts: true } as unknown as T]) : okResult();
    }
    if (sql.startsWith('INSERT INTO health_check_results')) {
      checkResults.push(params[2] as string);
      return okResult();
    }
    if (sql.startsWith('UPDATE monitors SET health_state = $1')) {
      state = {
        ...state,
        health_state: params[0] as string,
        consecutive_failures: params[1] as number,
        consecutive_successes: params[2] as number,
        cooldown_until: params[3] as string | null,
        in_flight: false,
        dispatch_lease_token: null,
      };
      return okResult();
    }
    if (sql.startsWith('INSERT INTO outbox')) {
      outboxEvents.push(params[2] as string);
      return okResult();
    }
    return okResult();
  };

  const pool: PoolLike = {
    query: runSql,
    connect: async () => ({ query: runSql, release: () => {} }) as unknown as PoolClient,
  };

  let nextProbeStatus: 'success' | 'failure' = 'failure';
  const worker = createHealthCheckWorkerHandler(async () => pool, async () => ({
    status: nextProbeStatus,
    httpStatus: nextProbeStatus === 'success' ? 200 : 503,
    responseMs: 120,
    failureReason: nextProbeStatus === 'success' ? null : 'Unexpected HTTP status 503',
  }));

  const makeSqs = (leaseToken: string): SQSEvent => ({
    Records: [{ messageId: 'm1', body: JSON.stringify({ monitorId, workspaceId: wsId, leaseToken }) }] as never,
  });

  // 1) Stale leaseToken does not clear active in_flight
  await worker(makeSqs('lease-stale'));
  assert.equal(state.in_flight, true);
  assert.equal(checkResults.length, 0);

  // 2) Active maintenance resets counters & records in_maintenance without outbox alert
  await worker(makeSqs('lease-current'));
  assert.equal(state.health_state, 'maintenance');
  assert.equal(state.consecutive_failures, 0);
  assert.equal(state.consecutive_successes, 0);
  assert.equal(state.in_flight, false);
  assert.equal(checkResults[0], 'in_maintenance');
  assert.equal(outboxEvents.length, 0);

  // 3) After maintenance ends, 2 consecutive failures transition to down and emit outbox
  maintenanceActive = false;
  state.dispatch_lease_token = 'lease-2';
  await worker(makeSqs('lease-2'));
  assert.equal(state.consecutive_failures, 1);
  assert.equal(outboxEvents.length, 0);

  state.dispatch_lease_token = 'lease-3';
  await worker(makeSqs('lease-3'));
  assert.equal(state.health_state, 'down');
  assert.equal(outboxEvents.length, 1);

  // 4) Recovery sets cooldown_until and emits MONITOR_STATUS_CHANGED
  nextProbeStatus = 'success';
  state.dispatch_lease_token = 'lease-4';
  await worker(makeSqs('lease-4'));
  assert.equal(state.health_state, 'up');
  assert.ok(state.cooldown_until !== null);
  assert.equal(outboxEvents.length, 2);
});

test('outboxPublisher, auditConsumer, and summaryConsumer enforce idempotency and lease fencing', async () => {
  process.env.DOMAIN_EVENTS_TOPIC_ARN = 'arn:aws:sns:ap-southeast-2:123:shm-domain-events';
  const processed = new Set<string>();
  let auditCount = 0;
  let summaryChecks = 0;
  let outboxStatus = 'pending';

  const runSql = async <T extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return okResult();
    if (sql.includes('WITH batch AS')) {
      return okResult([{ id: 1, event_id: 'evt-1', workspace_id: 'ws-1', aggregate_type: 'monitor', aggregate_id: 'mon-1', event_type: 'MONITOR_STATUS_CHANGED', payload: { serviceId: 'svc-1', checkStatus: 'failure', responseMs: 250 } } as unknown as T]);
    }
    if (sql.startsWith("UPDATE outbox SET status = 'published'")) {
      outboxStatus = 'published';
      return okResult();
    }
    if (sql.startsWith('INSERT INTO consumer_processed_events')) {
      const consumer = sql.includes("'audit-consumer'") ? 'audit' : 'summary';
      const key = `${consumer}:${params[0]}`;
      if (processed.has(key)) return okResult();
      processed.add(key);
      return okResult([{ event_id: params[0] } as unknown as T]);
    }
    if (sql.startsWith('INSERT INTO audit_logs')) {
      auditCount++;
      return okResult();
    }
    if (sql.startsWith('INSERT INTO daily_service_summaries')) {
      summaryChecks++;
      return okResult();
    }
    return okResult();
  };

  const pool: PoolLike = {
    query: runSql,
    connect: async () => ({ query: runSql, release: () => {} }) as unknown as PoolClient,
  };

  let publishedMsg = '';
  const publisher = createOutboxPublisherHandler(async () => pool, async ({ message }) => {
    publishedMsg = message;
  });
  const pubRes = await publisher();
  assert.equal(pubRes.published, 1);
  assert.equal(outboxStatus, 'published');

  const sqsEvent: SQSEvent = {
    Records: [
      { messageId: '1', body: JSON.stringify({ Message: publishedMsg }) },
      { messageId: '2', body: JSON.stringify({ Message: publishedMsg }) }, // Duplicate delivery
    ] as never,
  };

  await createAuditConsumerHandler(async () => pool)(sqsEvent);
  await createSummaryConsumerHandler(async () => pool)(sqsEvent);
  assert.equal(auditCount, 1);
  assert.equal(summaryChecks, 1);
});

test('monitorApi list computes uptime_24h over 24h window excluding in_maintenance and handles no checks', async () => {
  const wsId = crypto.randomUUID();
  let capturedListSql = '';

  const now = Date.now();
  const sampleChecks = [
    // monitor-1: 1 failed check 30h ago (ignored), 2 success within 24h, 1 in_maintenance within 24h => 100%
    { monitor_id: 'm-1', checked_at: now - 30 * 3600_000, status: 'failure', response_ms: 900 },
    { monitor_id: 'm-1', checked_at: now - 2 * 3600_000, status: 'success', response_ms: 120 },
    { monitor_id: 'm-1', checked_at: now - 1 * 3600_000, status: 'success', response_ms: 110 },
    { monitor_id: 'm-1', checked_at: now - 0.5 * 3600_000, status: 'in_maintenance', response_ms: null },
    // monitor-2: new monitor with no checks => null
    // monitor-3: only in_maintenance checks => null
    { monitor_id: 'm-3', checked_at: now - 1 * 3600_000, status: 'in_maintenance', response_ms: null },
  ];

  const computeUptime24h = (monitorId: string): number | null => {
    const cutoff = now - 24 * 3600_000;
    const recent = sampleChecks.filter((c) => c.monitor_id === monitorId && c.checked_at >= cutoff);
    const effective = recent.filter((c) => c.status !== 'in_maintenance');
    if (effective.length === 0) return null;
    const ok = effective.filter((c) => c.status === 'success').length;
    return Math.round((ok * 1000) / effective.length) / 10;
  };

  const pool: PoolLike = {
    connect: async () => ({ query: async () => okResult(), release: () => {} }) as unknown as PoolClient,
    query: async <T extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<T>> => {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (sql.startsWith('INSERT INTO users')) return okResult();
      if (sql.startsWith('SELECT role FROM workspace_members')) return okResult([{ role: 'viewer' } as unknown as T]);
      if (sql.includes('FROM monitors m') && sql.includes('u24.uptime_24h')) {
        capturedListSql = sql;
        return okResult([
          { monitor_id: 'm-1', name: 'Older24h', last_response_ms: 110, uptime_24h: computeUptime24h('m-1') },
          { monitor_id: 'm-2', name: 'NewMonitor', last_response_ms: null, uptime_24h: computeUptime24h('m-2') },
          { monitor_id: 'm-3', name: 'OnlyMaint', last_response_ms: null, uptime_24h: computeUptime24h('m-3') },
        ] as unknown as T[]);
      }
      return okResult();
    },
  };

  const handler = createMonitorApiHandler(async () => pool);
  const res = await handler({
    rawPath: `/api/workspaces/${wsId}/monitors`,
    pathParameters: { workspaceId: wsId },
    headers: {},
    requestContext: {
      requestId: 'r-list',
      http: { method: 'GET' },
      authorizer: { jwt: { claims: { sub: 'u1', email: 'u1@example.com' } } },
    },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer);

  assert.equal(res.statusCode, 200);
  assert.ok(capturedListSql.includes("INTERVAL '24 hours'"));
  assert.ok(capturedListSql.includes("status != 'in_maintenance'"));
  assert.ok(!capturedListSql.includes('ORDER BY hcr.checked_at DESC LIMIT 100'));

  const body = JSON.parse(res.body!) as { monitors: Array<{ monitor_id: string; uptime_24h: number | null }> };
  assert.equal(body.monitors.find((m) => m.monitor_id === 'm-1')?.uptime_24h, 100);
  assert.equal(body.monitors.find((m) => m.monitor_id === 'm-2')?.uptime_24h, null);
  assert.equal(body.monitors.find((m) => m.monitor_id === 'm-3')?.uptime_24h, null);
});
