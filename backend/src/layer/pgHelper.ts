import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { logWarn } from './logger';

export interface DbLike {
  query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
}

let cachedPool: Pool | null = null;
let cachedCredentials: { username: string; password: string } | null = null;
let isColdStart = true;
const secretsClient = new SecretsManagerClient({});

export function consumeColdStartFlag(): boolean {
  const current = isColdStart;
  isColdStart = false;
  return current;
}

async function getDbCredentials(): Promise<{ username: string; password: string }> {
  if (cachedCredentials) {
    return cachedCredentials;
  }
  const secretArn = process.env.DB_SECRET_ARN;
  if (!secretArn) {
    throw new Error('DB_SECRET_ARN environment variable is required');
  }
  const res = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretArn }));
  if (!res.SecretString) {
    throw new Error('DB secret has no SecretString');
  }
  const parsed = JSON.parse(res.SecretString) as { username?: string; password?: string };
  if (!parsed.username || !parsed.password) {
    throw new Error('DB secret missing username or password');
  }
  cachedCredentials = { username: parsed.username, password: parsed.password };
  return cachedCredentials;
}

export async function getPool(): Promise<Pool> {
  if (cachedPool) {
    return cachedPool;
  }
  const cold = consumeColdStartFlag();
  const startMs = Date.now();
  const { username, password } = await getDbCredentials();
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'service_health_monitor',
    user: username,
    password,
    max: Number(process.env.PG_POOL_MAX || '2'),
    idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS || '30000'),
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || '22000'),
    ssl: process.env.DB_SSL === 'false' ? false : { rejectUnauthorized: false },
  });
  const origQuery = pool.query.bind(pool) as Pool['query'];
  pool.query = (async (...args: unknown[]) => {
    const qStart = Date.now();
    try {
      return await (origQuery as (...a: unknown[]) => Promise<unknown>)(...args);
    } finally {
      const qMs = Date.now() - qStart;
      if (qMs >= 150) {
        const sqlText = typeof args[0] === 'string' ? args[0].replace(/\s+/g, ' ').trim().slice(0, 80) : 'query';
        logWarn('Slow DB query', { queryMs: qMs, sqlTag: sqlText, coldStart: cold });
      }
    }
  }) as Pool['query'];
  if (cold && process.env.AWS_LAMBDA_FUNCTION_NAME) {
    logWarn('DB pool initialized on cold start', { initMs: Date.now() - startMs, coldStart: true });
  }
  cachedPool = pool;
  return cachedPool;
}

export async function withTransaction<T>(
  pool: { connect(): Promise<PoolClient> },
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
