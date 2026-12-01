import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, SQSEvent } from 'aws-lambda';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { createIncidentApiHandler } from '../src/handlers/incidentApi';
import { createMaintenanceHandler } from '../src/handlers/maintenance';
import { createTicketGeneratorHandler } from '../src/handlers/ticketGenerator';
import { createWsAuthorizerHandler } from '../src/handlers/wsAuthorizer';
import { createWsConnectHandler } from '../src/handlers/wsConnect';
import { createWsDisconnectHandler } from '../src/handlers/wsDisconnect';
import { createNotificationPersisterHandler } from '../src/handlers/notificationPersister';
import { createWsBroadcasterHandler } from '../src/handlers/wsBroadcaster';
import { createEmailSenderHandler } from '../src/handlers/emailSender';
import { createPushSenderHandler } from '../src/handlers/pushSender';
import { createBounceHandler } from '../src/handlers/bounceHandler';
import { createOutboxPublisherHandler } from '../src/handlers/outboxPublisher';
import type { PoolLike } from '../src/handlers/workspaceApi';

function ok<T extends QueryResultRow = QueryResultRow>(rows: T[] = []): QueryResult<T> {
  return { rows, rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] } as unknown as QueryResult<T>;
}

test('incidentApi enforces RBAC, terminal resolved state (409), and @mention outbox emit', async () => {
  const wsId = crypto.randomUUID();
  const incId = crypto.randomUUID();
  let role = 'viewer';
  let status = 'investigating';
  const outboxTypes: string[] = [];

  const runSql = async <T extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return ok();
    if (sql.startsWith('INSERT INTO users')) return ok();
    if (sql.startsWith('SELECT role FROM workspace_members')) return ok([{ role } as unknown as T]);
    if (sql.startsWith('SELECT incident_id FROM incidents WHERE incident_id = $1 AND workspace_id = $2')) {
      return params[0] === incId ? ok([{ incident_id: incId } as unknown as T]) : ok();
    }
    if (sql.startsWith('SELECT status FROM incidents')) return ok([{ status } as unknown as T]);
    if (sql.startsWith('UPDATE incidents SET status = $1')) {
      status = params[0] as string;
      return ok();
    }
    if (sql.startsWith('INSERT INTO incident_comments')) return ok([{ comment_id: 'c-1' } as unknown as T]);
    if (sql.includes('FROM users u JOIN workspace_members')) return ok([{ user_id: 'u-mentioned' } as unknown as T]);
    if (sql.startsWith('INSERT INTO outbox')) {
      outboxTypes.push(sql.includes('INCIDENT_MENTIONED') ? 'INCIDENT_MENTIONED' : 'INCIDENT_RESOLVED');
      return ok();
    }
    return ok();
  };

  const pool: PoolLike = {
    query: runSql,
    connect: async () => ({ query: runSql, release: () => {} }) as unknown as PoolClient,
  };
  const handler = createIncidentApiHandler(async () => pool);

  const makeReq = (method: string, path: string, body?: unknown) =>
    ({
      rawPath: path,
      pathParameters: { workspaceId: wsId, incidentId: incId },
      headers: {},
      body: body ? JSON.stringify(body) : undefined,
      requestContext: {
        requestId: 'r1',
        http: { method },
        authorizer: { jwt: { claims: { sub: 'u1', email: 'u1@example.com' } } },
      },
    }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

  // Viewer cannot update status
  const r1 = await handler(makeReq('PATCH', `/api/workspaces/${wsId}/incidents/${incId}/status`, { status: 'resolved' }));
  assert.equal(r1.statusCode, 403);

  // Responder can comment with @mention -> emits INCIDENT_MENTIONED
  role = 'responder';
  const r2 = await handler(makeReq('POST', `/api/workspaces/${wsId}/incidents/${incId}/comments`, { body: 'Check @alice@example.com' }));
  assert.equal(r2.statusCode, 201);
  assert.ok(outboxTypes.includes('INCIDENT_MENTIONED'));

  // Responder cannot comment on incident from another workspace (404)
  const crossWs = await handler({
    rawPath: `/api/workspaces/${wsId}/incidents/other-inc/comments`,
    pathParameters: { workspaceId: wsId, incidentId: 'other-inc' },
    headers: {},
    body: JSON.stringify({ body: 'Cross-tenant attempt' }),
    requestContext: {
      requestId: 'r-cross',
      http: { method: 'POST' },
      authorizer: { jwt: { claims: { sub: 'u1', email: 'u1@example.com' } } },
    },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer);
  assert.equal(crossWs.statusCode, 404);

  // Responder cannot create manual incident with foreign serviceId or monitorIds
  const makeCreateReq = (body: unknown) =>
    ({
      rawPath: `/api/workspaces/${wsId}/incidents`,
      pathParameters: { workspaceId: wsId },
      headers: {},
      body: JSON.stringify(body),
      requestContext: {
        requestId: 'r-create',
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'u1', email: 'u1@example.com' } } },
      },
    }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

  const badSvc = await handler(makeCreateReq({ title: 'Bad Svc', serviceId: 'foreign-svc', severity: 'sev2' }));
  assert.equal(badSvc.statusCode, 400);

  const badMon = await handler(makeCreateReq({ title: 'Bad Mon', monitorIds: ['foreign-mon'], severity: 'sev2' }));
  assert.equal(badMon.statusCode, 400);

  // Responder resolves incident, then reopening returns 409 Conflict
  const r3 = await handler(makeReq('PATCH', `/api/workspaces/${wsId}/incidents/${incId}/status`, { status: 'resolved' }));
  assert.equal(r3.statusCode, 200);
  const r4 = await handler(makeReq('PATCH', `/api/workspaces/${wsId}/incidents/${incId}/status`, { status: 'investigating' }));
  assert.equal(r4.statusCode, 409);
});

test('maintenance escalation sweep updates unacked incidents and cleans old ws_tickets', async () => {
  let escalated = false;
  const runSql = async <T extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return ok();
    if (sql.includes('FROM incidents i JOIN escalation_policies')) {
      return ok([{ incident_id: 'inc-1', workspace_id: 'ws-1', title: 'DB down', escalate_to_role: 'admin' } as unknown as T]);
    }
    if (sql.startsWith('UPDATE incidents SET escalated = TRUE')) {
      escalated = true;
      return ok();
    }
    if (sql.startsWith('DELETE FROM ws_tickets')) {
      return { rows: [], rowCount: 2, command: 'DELETE', oid: 0, fields: [] } as unknown as QueryResult<T>;
    }
    return ok();
  };
  const pool: PoolLike = {
    query: runSql,
    connect: async () => ({ query: runSql, release: () => {} }) as unknown as PoolClient,
  };
  const res = await createMaintenanceHandler(async () => pool)();
  assert.equal(escalated, true);
  assert.equal(res.escalated, 1);
  assert.equal(res.ticketsCleaned, 2);
});

test('WebSocket ticket is single-use and authorizer returns minimal { userId } context', async () => {
  const ticketId = crypto.randomUUID();
  let used = false;
  const connections = new Map<string, string>();

  const pool: PoolLike = {
    connect: async () => ({ query: async () => ok(), release: () => {} }) as unknown as PoolClient,
    query: async <T extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<QueryResult<T>> => {
      const sql = text.replace(/\s+/g, ' ').trim();
      if (sql.startsWith('INSERT INTO users')) return ok();
      if (sql.startsWith('INSERT INTO ws_tickets')) return ok([{ ticket_id: ticketId, expires_at: new Date(Date.now() + 30000).toISOString() } as unknown as T]);
      if (sql.startsWith('UPDATE ws_tickets SET used_at = NOW()')) {
        if (used || params[0] !== ticketId) return ok();
        used = true;
        return ok([{ user_id: 'u-ws-1' } as unknown as T]);
      }
      if (sql.startsWith('INSERT INTO ws_connections')) {
        connections.set(params[0] as string, params[1] as string);
        return ok();
      }
      if (sql.startsWith('DELETE FROM ws_connections')) {
        connections.delete(params[0] as string);
        return ok();
      }
      return ok();
    },
  };

  const ticketRes = await createTicketGeneratorHandler(async () => pool)({
    rawPath: '/api/ws/ticket',
    headers: {},
    requestContext: { requestId: 'r1', authorizer: { jwt: { claims: { sub: 'u-ws-1', email: 'u@example.com' } } } },
  } as never);
  assert.equal(ticketRes.statusCode, 201);

  const authHandler = createWsAuthorizerHandler(async () => pool);
  const firstAuth = await authHandler({ methodArn: 'arn:ws', queryStringParameters: { ticket: ticketId } } as never);
  assert.equal(firstAuth.policyDocument.Statement[0].Effect, 'Allow');
  assert.deepEqual(firstAuth.context, { userId: 'u-ws-1' });

  // Replay of same ticket must be denied
  const replayAuth = await authHandler({ methodArn: 'arn:ws', queryStringParameters: { ticket: ticketId } } as never);
  assert.equal(replayAuth.policyDocument.Statement[0].Effect, 'Deny');

  await createWsConnectHandler(async () => pool)({ requestContext: { connectionId: 'conn-1', authorizer: { userId: 'u-ws-1' } } } as never);
  assert.equal(connections.get('conn-1'), 'u-ws-1');
  await createWsDisconnectHandler(async () => pool)({ requestContext: { connectionId: 'conn-1' } } as never);
  assert.equal(connections.has('conn-1'), false);
});

test('Delivery outbox persister, channel workers (WS 410, SES bounce, FCM unregistered), and 1m recovery work cleanly', async () => {
  process.env.DOMAIN_EVENTS_TOPIC_ARN = 'arn:aws:sns:ap-southeast-2:123:shm-domain-events';
  process.env.WS_DELIVERY_QUEUE_URL = 'https://sqs/ws';
  process.env.EMAIL_DELIVERY_QUEUE_URL = 'https://sqs/email';
  process.env.PUSH_DELIVERY_QUEUE_URL = 'https://sqs/push';

  const enqueued: string[] = [];
  const deletedConns: string[] = [];
  const deactivatedDevices: string[] = [];
  let bouncedUpdated = false;
  let emailSent = false;

  const runSql = async <T extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return ok();
    if (sql.startsWith('SELECT user_id FROM workspace_members')) return ok([{ user_id: 'u1' } as unknown as T]);
    if (sql.startsWith('INSERT INTO notifications')) return ok([{ notification_id: 'n1' } as unknown as T]);
    if (sql.startsWith('SELECT ws_enabled')) return ok();
    if (sql.startsWith('INSERT INTO notification_deliveries')) return ok([{ delivery_id: `d-${params[1]}` } as unknown as T]);
    if (sql.includes('FROM notification_deliveries WHERE (status')) {
      return ok([{ delivery_id: 'd-ws', notification_id: 'n1', channel: 'ws' } as unknown as T]);
    }
    if (sql.includes("AND nd.channel = 'ws'")) {
      return ok([{ delivery_id: 'd-ws', notification_id: 'n1', user_id: 'u1', workspace_id: 'ws1', type: 'INCIDENT_CREATED', title: 'Down', body: 'Alert', metadata: {} } as unknown as T]);
    }
    if (sql.startsWith('SELECT connection_id FROM ws_connections')) return ok([{ connection_id: 'stale-conn' } as unknown as T]);
    if (sql.startsWith('DELETE FROM ws_connections')) {
      deletedConns.push(params[0] as string);
      return ok();
    }
    if (sql.includes("AND nd.channel = 'email'")) {
      return ok([{ delivery_id: 'd-email', email: 'u1@example.com', email_bounced: true, title: 'Down', body: 'Alert' } as unknown as T]);
    }
    if (sql.includes("AND nd.channel = 'push'")) {
      return ok([{ delivery_id: 'd-push', notification_id: 'n1', user_id: 'u1', workspace_id: 'ws1', type: 'INCIDENT_CREATED', title: 'Down', body: 'Alert', metadata: {} } as unknown as T]);
    }
    if (sql.startsWith('SELECT device_id, token, endpoint_arn FROM device_tokens')) {
      return ok([{ device_id: 'dev-1', token: 'tok-1', endpoint_arn: 'arn:ep-1' } as unknown as T]);
    }
    if (sql.startsWith('UPDATE device_tokens SET is_active = FALSE')) {
      deactivatedDevices.push(params[0] as string);
      return ok();
    }
    if (sql.startsWith('UPDATE users SET email_bounced = TRUE')) {
      bouncedUpdated = true;
      return ok();
    }
    return ok();
  };

  const pool: PoolLike = {
    query: runSql,
    connect: async () => ({ query: runSql, release: () => {} }) as unknown as PoolClient,
  };

  await createNotificationPersisterHandler(async () => pool, async (q) => {
    enqueued.push(q);
  })({
    Records: [{ messageId: '1', body: JSON.stringify({ Message: JSON.stringify({ eventId: 'e1', workspaceId: 'ws1', eventType: 'INCIDENT_CREATED', payload: { title: 'API Down' } }) }) }] as never,
  });
  assert.equal(enqueued.length, 3);

  const pubRes = await createOutboxPublisherHandler(async () => pool, async () => {}, async (q) => {
    enqueued.push(q);
  })();
  assert.equal(pubRes.recoveredDeliveries, 1);

  await createWsBroadcasterHandler(async () => pool, async () => {
    throw Object.assign(new Error('Gone'), { $metadata: { httpStatusCode: 410 } });
  })({ Records: [{ messageId: '1', body: JSON.stringify({ deliveryId: 'd-ws' }) }] } as SQSEvent);
  assert.deepEqual(deletedConns, ['stale-conn']);

  await createEmailSenderHandler(async () => pool, async () => {
    emailSent = true;
  })({ Records: [{ messageId: '1', body: JSON.stringify({ deliveryId: 'd-email' }) }] } as SQSEvent);
  assert.equal(emailSent, false); // Skipped bounced user

  await createPushSenderHandler(async () => pool, async () => {
    throw new Error('UNREGISTERED');
  })({ Records: [{ messageId: '1', body: JSON.stringify({ deliveryId: 'd-push' }) }] } as SQSEvent);
  assert.deepEqual(deactivatedDevices, ['dev-1']);

  await createBounceHandler(async () => pool)({
    Records: [{ messageId: '1', body: JSON.stringify({ Message: JSON.stringify({ bounce: { bouncedRecipients: [{ emailAddress: 'u1@example.com' }] } }) }) }] as never,
  });
  assert.equal(bouncedUpdated, true);
});
