import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

export interface DbLike {
  query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
}

let cachedPool: Pool | null = null;
const secretsClient = new SecretsManagerClient({});

async function getDbCredentials(): Promise<{ username: string; password: string }> {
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
  return { username: parsed.username, password: parsed.password };
}

export async function getPool(): Promise<Pool> {
  if (cachedPool) {
    return cachedPool;
  }
  const { username, password } = await getDbCredentials();
  cachedPool = new Pool({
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
