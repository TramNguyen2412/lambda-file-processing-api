import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { handler as healthHandler } from '../src/handlers/health';
import { createWorkspaceHandler, PoolLike } from '../src/handlers/workspaceApi';
import { createInvitationHandler } from '../src/handlers/invitationHandler';

interface MockDbState {
  users: Map<string, { user_id: string; email: string; display_name: string }>;
  workspaces: Map<string, { workspace_id: string; name: string; slug: string; status_page_enabled: boolean; owner_id: string; created_at: string }>;
  members: Map<string, { workspace_id: string; user_id: string; role: string; joined_at: string }>;
  invitations: Map<string, {
    invitation_id: string;
    workspace_id: string;
    inviter_id: string;
    email: string;
    role: string;
    token_hash: string;
    status: string;
    accepted_by: string | null;
    expires_at: string;
    accepted_at: string | null;
    created_at: string;
  }>;
}

function createMockPool(): { pool: PoolLike; state: MockDbState } {
  const state: MockDbState = {
    users: new Map(),
    workspaces: new Map(),
    members: new Map(),
    invitations: new Map(),
  };

  async function runQuery<T extends QueryResultRow = QueryResultRow>(text: string, params: unknown[] = []): Promise<QueryResult<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      return { rows: [], rowCount: 0, command: sql, oid: 0, fields: [] } as unknown as QueryResult<T>;
    }
    if (sql.startsWith('INSERT INTO users')) {
      const [user_id, email, display_name] = params as [string, string, string];
      state.users.set(user_id, { user_id, email, display_name });
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] } as unknown as QueryResult<T>;
    }
    if (sql.startsWith('SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2')) {
      const [wsId, uId] = params as [string, string];
      const m = state.members.get(`${wsId}:${uId}`);
      return { rows: (m ? [{ role: m.role }] : []) as unknown as T[], rowCount: m ? 1 : 0, command: 'SELECT', oid: 0, fields: [] };
    }
    if (sql.startsWith('INSERT INTO workspaces')) {
      const [name, slug, owner_id] = params as [string, string, string];
      for (const w of state.workspaces.values()) {
        if (w.slug === slug) throw Object.assign(new Error('duplicate slug'), { code: '23505' });
      }
      const workspace_id = crypto.randomUUID();
      const row = { workspace_id, name, slug, status_page_enabled: false, owner_id, created_at: new Date().toISOString() };
      state.workspaces.set(workspace_id, row);
      return { rows: [row as unknown as T], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (sql.startsWith('INSERT INTO workspace_members')) {
      const wsId = params[0] as string;
      const uId = params[1] as string;
      const role = (params[2] as string | undefined) || (sql.includes("'owner'") ? 'owner' : 'responder');
      const key = `${wsId}:${uId}`;
      if (!state.members.has(key)) {
        state.members.set(key, { workspace_id: wsId, user_id: uId, role, joined_at: new Date().toISOString() });
      }
      return { rows: [], rowCount: 1, command: 'INSERT', oid: 0, fields: [] } as unknown as QueryResult<T>;
    }
    if (sql.startsWith('SELECT w.workspace_id')) {
      const [uId] = params as [string];
      const rows = [...state.members.values()]
        .filter((m) => m.user_id === uId)
        .map((m) => ({ ...state.workspaces.get(m.workspace_id)!, role: m.role }));
      return { rows: rows as unknown as T[], rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] };
    }
    if (sql.startsWith('UPDATE workspaces SET owner_id = $1 WHERE workspace_id = $2')) {
      const [newOwner, wsId] = params as [string, string];
      const w = state.workspaces.get(wsId)!;
      w.owner_id = newOwner;
      return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] } as unknown as QueryResult<T>;
    }
    if (sql.startsWith('UPDATE workspace_members SET role = ')) {
      const roleMatch = sql.match(/SET role = '(\w+)'/);
      if (roleMatch) {
        const [wsId, uId] = params as [string, string];
        state.members.get(`${wsId}:${uId}`)!.role = roleMatch[1];
      } else {
        const [role, wsId, uId] = params as [string, string, string];
        state.members.get(`${wsId}:${uId}`)!.role = role;
      }
      return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] } as unknown as QueryResult<T>;
    }
    if (sql.startsWith('DELETE FROM workspace_members')) {
      const [wsId, uId] = params as [string, string];
      state.members.delete(`${wsId}:${uId}`);
      return { rows: [], rowCount: 1, command: 'DELETE', oid: 0, fields: [] } as unknown as QueryResult<T>;
    }
    if (sql.startsWith('SELECT name FROM workspaces WHERE workspace_id = $1')) {
      const [wsId] = params as [string];
      const w = state.workspaces.get(wsId);
      return { rows: (w ? [{ name: w.name }] : []) as unknown as T[], rowCount: w ? 1 : 0, command: 'SELECT', oid: 0, fields: [] };
    }
    if (sql.startsWith('INSERT INTO invitations')) {
      const [workspace_id, inviter_id, email, role, token_hash, expires_at] = params as [string, string, string, string, string, string];
      for (const inv of state.invitations.values()) {
        if (inv.workspace_id === workspace_id && inv.email.toLowerCase() === email.toLowerCase() && inv.status === 'pending') {
          throw Object.assign(new Error('duplicate pending invite'), { code: '23505' });
        }
      }
      const invitation_id = crypto.randomUUID();
      state.invitations.set(invitation_id, {
        invitation_id,
        workspace_id,
        inviter_id,
        email,
        role,
        token_hash,
        status: 'pending',
        accepted_by: null,
        expires_at,
        accepted_at: null,
        created_at: new Date().toISOString(),
      });
      return { rows: [{ invitation_id, expires_at } as unknown as T], rowCount: 1, command: 'INSERT', oid: 0, fields: [] };
    }
    if (sql.startsWith("UPDATE invitations SET status = 'cancelled'")) {
      const [invId] = params as [string];
      const inv = state.invitations.get(invId);
      if (inv && inv.status === 'pending') inv.status = 'cancelled';
      return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] } as unknown as QueryResult<T>;
    }
    if (sql.startsWith('SELECT invitation_id, workspace_id, email, role, status, expires_at FROM invitations WHERE token_hash = $1')) {
      const [hash] = params as [string];
      const found = [...state.invitations.values()].find((i) => i.token_hash === hash);
      return { rows: (found ? [found] : []) as unknown as T[], rowCount: found ? 1 : 0, command: 'SELECT', oid: 0, fields: [] };
    }
    if (sql.startsWith("UPDATE invitations SET status = 'accepted'")) {
      const [uId, invId] = params as [string, string];
      const inv = state.invitations.get(invId)!;
      inv.status = 'accepted';
      inv.accepted_by = uId;
      inv.accepted_at = new Date().toISOString();
      return { rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] } as unknown as QueryResult<T>;
    }
    throw new Error(`Unhandled mock SQL: ${sql}`);
  }

  const client = {
    query: runQuery,
    release: () => {},
  } as unknown as PoolClient;

  const pool: PoolLike = {
    query: runQuery,
    connect: async () => client,
  };
  return { pool, state };
}

function makeEvent(
  method: string,
  path: string,
  user: { sub: string; email: string; name?: string },
  body?: unknown,
  pathParameters?: Record<string, string>,
): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    version: '2.0',
    routeKey: `${method} ${path}`,
    rawPath: path,
    rawQueryString: '',
    headers: {},
    pathParameters,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    isBase64Encoded: false,
    requestContext: {
      accountId: '123456789012',
      apiId: 'api-id',
      domainName: 'localhost',
      domainPrefix: 'api',
      http: { method, path, protocol: 'HTTP/1.1', sourceIp: '127.0.0.1', userAgent: 'test' },
      requestId: 'req-1',
      routeKey: `${method} ${path}`,
      stage: '$default',
      time: '',
      timeEpoch: Date.now(),
      authorizer: {
        jwt: {
          claims: { sub: user.sub, email: user.email, name: user.name || 'Test User' },
          scopes: [],
        },
      },
    },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

test('health handler returns 200 ok', async () => {
  const res = await healthHandler({ headers: {}, requestContext: { requestId: 'r1' } } as never);
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body!);
  assert.equal(body.status, 'ok');
  assert.equal(body.phase, 'A');
});

test('workspace creation writes owner_id and workspace_members owner in same TX and enforces RBAC + transfer', async () => {
  const { pool, state } = createMockPool();
  const wsHandler = createWorkspaceHandler(async () => pool);
  const owner = { sub: '11111111-1111-1111-1111-111111111111', email: 'owner@example.com', name: 'Owner' };
  const responder = { sub: '22222222-2222-2222-2222-222222222222', email: 'resp@example.com', name: 'Responder' };

  const createRes = await wsHandler(makeEvent('POST', '/api/workspaces', owner, { name: 'Core Platform', slug: 'core-platform' }));
  assert.equal(createRes.statusCode, 201);
  const { workspace } = JSON.parse(createRes.body!);
  assert.equal(workspace.owner_id, owner.sub);
  assert.equal(state.members.get(`${workspace.workspace_id}:${owner.sub}`)?.role, 'owner');

  // Seed responder into workspace
  state.users.set(responder.sub, { user_id: responder.sub, email: responder.email, display_name: 'Responder' });
  state.members.set(`${workspace.workspace_id}:${responder.sub}`, {
    workspace_id: workspace.workspace_id,
    user_id: responder.sub,
    role: 'responder',
    joined_at: new Date().toISOString(),
  });

  // Responder cannot transfer ownership
  const denied = await wsHandler(
    makeEvent('POST', `/api/workspaces/${workspace.workspace_id}/transfer-ownership`, responder, { newOwnerId: responder.sub }, { workspaceId: workspace.workspace_id }),
  );
  assert.equal(denied.statusCode, 403);

  // Owner transfers ownership atomically
  const transferred = await wsHandler(
    makeEvent('POST', `/api/workspaces/${workspace.workspace_id}/transfer-ownership`, owner, { newOwnerId: responder.sub }, { workspaceId: workspace.workspace_id }),
  );
  assert.equal(transferred.statusCode, 200);
  assert.equal(state.workspaces.get(workspace.workspace_id)?.owner_id, responder.sub);
  assert.equal(state.members.get(`${workspace.workspace_id}:${responder.sub}`)?.role, 'owner');
  assert.equal(state.members.get(`${workspace.workspace_id}:${owner.sub}`)?.role, 'admin');
});

test('invitation stores only sha256 token_hash, cancels on SES failure, and accepts atomically with email match', async () => {
  const { pool, state } = createMockPool();
  const wsHandler = createWorkspaceHandler(async () => pool);
  const owner = { sub: '11111111-1111-1111-1111-111111111111', email: 'owner@example.com' };
  const invitee = { sub: '33333333-3333-3333-3333-333333333333', email: 'alice@example.com' };
  const wrongUser = { sub: '44444444-4444-4444-4444-444444444444', email: 'bob@example.com' };

  const createRes = await wsHandler(makeEvent('POST', '/api/workspaces', owner, { name: 'Ops Team', slug: 'ops-team' }));
  const wsId = JSON.parse(createRes.body!).workspace.workspace_id as string;

  // 1) SES failure cancels pending invite
  const failingInvHandler = createInvitationHandler(async () => pool, async () => {
    throw new Error('SES Sandbox rejected');
  });
  const failRes = await failingInvHandler(
    makeEvent('POST', `/api/workspaces/${wsId}/invite`, owner, { email: 'alice@example.com', role: 'responder' }, { workspaceId: wsId }),
  );
  assert.equal(failRes.statusCode, 502);
  assert.equal([...state.invitations.values()][0].status, 'cancelled');

  // 2) Successful invite stores sha256 hash (not rawToken)
  let capturedRawToken = '';
  const okInvHandler = createInvitationHandler(async () => pool, async ({ rawToken }) => {
    capturedRawToken = rawToken;
  });
  const okRes = await okInvHandler(
    makeEvent('POST', `/api/workspaces/${wsId}/invite`, owner, { email: 'alice@example.com', role: 'responder' }, { workspaceId: wsId }),
  );
  assert.equal(okRes.statusCode, 201);
  assert.ok(capturedRawToken.length === 64);
  const stored = [...state.invitations.values()].find((i) => i.status === 'pending')!;
  assert.notEqual(stored.token_hash, capturedRawToken);
  assert.equal(stored.token_hash, crypto.createHash('sha256').update(capturedRawToken).digest('hex'));

  // 3) Wrong user email is rejected with 403
  const wrongRes = await okInvHandler(makeEvent('POST', '/api/invitations/accept', wrongUser, { token: capturedRawToken }));
  assert.equal(wrongRes.statusCode, 403);

  // 4) Correct user accepts and joins workspace
  const acceptRes = await okInvHandler(makeEvent('POST', '/api/invitations/accept', invitee, { token: capturedRawToken }));
  assert.equal(acceptRes.statusCode, 200);
  assert.equal(state.members.get(`${wsId}:${invitee.sub}`)?.role, 'responder');
});
