export interface LogContext {
  correlationId?: string;
  requestId?: string;
  workspaceId?: string;
  userId?: string;
  [key: string]: unknown;
}

const REDACTED_KEYS = new Set([
  'authorization',
  'token',
  'rawtoken',
  'ticket',
  'ticketid',
  'password',
  'secret',
  'querystringparameters',
  'jwt',
]);

export function scrubSensitiveString(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:token|ticket|password|secret|key|auth)=)[^&\s]+/gi, '$1[REDACTED]');
}

function sanitizeValue(val: unknown, depth = 0): unknown {
  if (depth > 4 || val === null || val === undefined) return val;
  if (typeof val === 'string') return scrubSensitiveString(val);
  if (Array.isArray(val)) return val.map((item) => sanitizeValue(item, depth + 1));
  if (typeof val === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        clean[k] = '[REDACTED]';
      } else {
        clean[k] = sanitizeValue(v, depth + 1);
      }
    }
    return clean;
  }
  return val;
}

export function sanitizeLogContext(obj: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValue(obj, 0) as Record<string, unknown>;
}

export function logInfo(message: string, ctx: LogContext = {}): void {
  console.log(JSON.stringify({ level: 'INFO', message: scrubSensitiveString(message), ts: new Date().toISOString(), ...sanitizeLogContext(ctx) }));
}

export function logWarn(message: string, ctx: LogContext = {}): void {
  console.warn(JSON.stringify({ level: 'WARN', message: scrubSensitiveString(message), ts: new Date().toISOString(), ...sanitizeLogContext(ctx) }));
}

export function logError(message: string, err: unknown, ctx: LogContext = {}): void {
  const errorInfo = err instanceof Error
    ? { errorName: err.name, errorMessage: scrubSensitiveString(err.message) }
    : { errorMessage: scrubSensitiveString(String(err)) };
  console.error(JSON.stringify({ level: 'ERROR', message: scrubSensitiveString(message), ts: new Date().toISOString(), ...errorInfo, ...sanitizeLogContext(ctx) }));
}

/**
 * Emits a CloudWatch Embedded Metric Format (EMF) log line for zero-API-call custom metrics.
 */
export function emitMetric(
  metricName: string,
  value: number,
  unit: 'Count' | 'Milliseconds' | 'None' = 'Count',
  dimensions: Record<string, string> = {},
): void {
  const dimKeys = Object.keys(dimensions);
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [
          {
            Namespace: 'SHM/Platform',
            Dimensions: dimKeys.length > 0 ? [dimKeys] : [[]],
            Metrics: [{ Name: metricName, Unit: unit }],
          },
        ],
      },
      ...dimensions,
      [metricName]: value,
    }),
  );
}
