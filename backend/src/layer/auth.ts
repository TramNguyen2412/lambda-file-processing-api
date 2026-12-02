import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import type { DbLike } from './pgHelper';

export type WorkspaceRole = 'owner' | 'admin' | 'responder' | 'viewer';

const ROLE_RANK: Record<WorkspaceRole, number> = {
  viewer: 1,
  responder: 2,
  admin: 3,
  owner: 4,
};

export interface AuthUser {
  userId: string;
  email: string;
  displayName: string;
}

export function extractAuthUser(event: APIGatewayProxyEventV2WithJWTAuthorizer): AuthUser | null {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  if (!claims) {
    return null;
  }
  const sub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  const name = typeof claims.name === 'string' && claims.name.trim() ? claims.name.trim() : email.split('@')[0] || 'User';
  if (!sub || !email) {
    return null;
  }
  return { userId: sub, email, displayName: name };
}

const ensuredUserCache = new Map<string, { email: string; displayName: string; cachedAt: number }>();
const ENSURE_USER_TTL_MS = 5 * 60_000;

/**
 * Idempotently ensures the authenticated Cognito user exists in Aurora `users`.
 * Skips redundant DB writes on warm invocations when user metadata has not changed.
 */
export async function ensureUser(db: DbLike, user: AuthUser): Promise<void> {
  const now = Date.now();
  const cached = ensuredUserCache.get(user.userId);
  if (
    cached &&
    cached.email === user.email &&
    cached.displayName === user.displayName &&
    now - cached.cachedAt < ENSURE_USER_TTL_MS
  ) {
    return;
  }
  await db.query(
    `INSERT INTO users (user_id, email, display_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE
       SET email = EXCLUDED.email,
           display_name = COALESCE(NULLIF(users.display_name, ''), EXCLUDED.display_name),
           updated_at = NOW()`,
    [user.userId, user.email, user.displayName],
  );
  ensuredUserCache.set(user.userId, { email: user.email, displayName: user.displayName, cachedAt: now });
}

export async function getWorkspaceRole(
  db: DbLike,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceRole | null> {
  const res = await db.query<{ role: WorkspaceRole }>(
    `SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
    [workspaceId, userId],
  );
  return res.rows[0]?.role ?? null;
}

export function hasMinimumRole(actual: WorkspaceRole | null, required: WorkspaceRole): boolean {
  if (!actual) return false;
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export function getCorrelationId(event: { headers?: Record<string, string | undefined>; requestContext?: { requestId?: string } }): string {
  const headerVal = event.headers?.['x-correlation-id'] || event.headers?.['X-Correlation-Id'];
  return (headerVal && headerVal.trim()) || event.requestContext?.requestId || 'unknown';
}
