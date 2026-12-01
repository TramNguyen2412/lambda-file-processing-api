import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const ALLOWED_PORTS = new Set([80, 443, 8080, 8443]);
const MAX_RESPONSE_BYTES = 64 * 1024; // 64 KB
const MAX_REDIRECT_HOPS = 3;

export interface LookupResult {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<LookupResult[]>;

export class SsrfValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfValidationError';
  }
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function inCidr4(ipInt: number, base: string, maskBits: number): boolean {
  const baseInt = ipv4ToInt(base);
  const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return (
      inCidr4(n, '0.0.0.0', 8) ||      // Unspecified
      inCidr4(n, '10.0.0.0', 8) ||     // RFC1918
      inCidr4(n, '100.64.0.0', 10) ||  // CGNAT
      inCidr4(n, '127.0.0.0', 8) ||    // Loopback
      inCidr4(n, '169.254.0.0', 16) || // Link-local / AWS IMDS
      inCidr4(n, '172.16.0.0', 12) ||  // RFC1918
      inCidr4(n, '192.0.0.0', 24) ||   // IETF protocol assignments
      inCidr4(n, '192.168.0.0', 16) || // RFC1918
      inCidr4(n, '198.18.0.0', 15) ||  // Benchmarking
      inCidr4(n, '224.0.0.0', 4) ||    // Multicast
      inCidr4(n, '240.0.0.0', 4)       // Reserved / Broadcast
    );
  }

  if (net.isIPv6(ip)) {
    // Handle IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (ip.startsWith('::ffff:')) {
      const suffix = ip.slice('::ffff:'.length);
      if (net.isIPv4(suffix)) {
        return isPrivateOrReservedIp(suffix);
      }
      const hexParts = suffix.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isPrivateOrReservedIp(v4);
        }
      }
    }

    const normalized = ip.replace(/^\[|\]$/g, '');
    if (normalized === '::' || normalized === '::1') return true; // Unspecified / Loopback
    const firstHextet = parseInt(normalized.split(':')[0] || '0', 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
    if ((firstHextet & 0xff00) === 0xff00) return true; // Multicast ff00::/8
    return false;
  }

  return true; // Reject unparseable IP strings defensively
}

async function defaultDnsLookup(hostname: string): Promise<LookupResult[]> {
  const results = await dns.lookup(hostname, { all: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
}

export interface ValidatedTarget {
  url: URL;
  resolvedIp: string;
  family: number;
  port: number;
}

export async function validateMonitorUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup,
): Promise<ValidatedTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfValidationError('Invalid URL format');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SsrfValidationError('Only http:// and https:// URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new SsrfValidationError('URL credentials are not allowed');
  }

  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  if (!ALLOWED_PORTS.has(port)) {
    throw new SsrfValidationError(`Port ${port} is not in allowed ports (80, 443, 8080, 8443)`);
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new SsrfValidationError('Local/internal hostnames are not allowed');
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new SsrfValidationError(`Blocked private/reserved IP address: ${hostname}`);
    }
    return { url: parsed, resolvedIp: hostname, family: net.isIPv6(hostname) ? 6 : 4, port };
  }

  const records = await lookupFn(hostname).catch(() => []);
  if (records.length === 0) {
    throw new SsrfValidationError(`DNS resolution failed for ${hostname}`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new SsrfValidationError(`DNS resolved to blocked private/reserved IP: ${rec.address}`);
    }
  }

  return {
    url: parsed,
    resolvedIp: records[0].address,
    family: records[0].family,
    port,
  };
}

export interface ProbeResult {
  status: 'success' | 'failure' | 'timeout';
  httpStatus: number | null;
  responseMs: number;
  failureReason: string | null;
}

export async function probeHttpEndpoint(params: {
  url: string;
  method: 'GET' | 'HEAD' | 'POST';
  expectedStatusCodes: number[];
  timeoutMs: number;
  lookupFn?: DnsLookupFn;
  followRedirects?: boolean;
}): Promise<ProbeResult> {
  const startedAt = Date.now();
  let currentUrl = params.url;
  const maxHops = params.followRedirects ? MAX_REDIRECT_HOPS : 0;

  try {
    for (let hop = 0; hop <= maxHops; hop++) {
      const target = await validateMonitorUrl(currentUrl, params.lookupFn);
      const isHttps = target.url.protocol === 'https:';
      const transport = isHttps ? https : http;

      const resStatus = await new Promise<{ statusCode: number; location?: string }>((resolve, reject) => {
        const req = transport.request(
          {
            hostname: target.url.hostname,
            port: target.port,
            path: `${target.url.pathname}${target.url.search}`,
            method: params.method,
            timeout: Math.min(Math.max(params.timeoutMs, 1000), 15000),
            servername: isHttps ? target.url.hostname : undefined,
            lookup: (_host, opts, cb) => {
              if (opts && (opts as { all?: boolean }).all) {
                (cb as unknown as (err: null, addresses: Array<{ address: string; family: number }>) => void)(
                  null,
                  [{ address: target.resolvedIp, family: target.family }],
                );
              } else {
                cb(null, target.resolvedIp, target.family);
              }
            },
            headers: {
              'User-Agent': 'SHM-HealthCheck/1.0',
              Accept: '*/*',
            },
          },
          (res) => {
            let received = 0;
            res.on('data', (chunk: Buffer) => {
              received += chunk.length;
              if (received > MAX_RESPONSE_BYTES) {
                res.destroy();
              }
            });
            res.on('end', () => {
              resolve({
                statusCode: res.statusCode || 0,
                location: typeof res.headers.location === 'string' ? res.headers.location : undefined,
              });
            });
            res.on('close', () => {
              resolve({
                statusCode: res.statusCode || 0,
                location: typeof res.headers.location === 'string' ? res.headers.location : undefined,
              });
            });
          },
        );

        req.on('timeout', () => {
          req.destroy(new Error('REQUEST_TIMEOUT'));
        });
        req.on('error', reject);
        req.end();
      });

      const isRedirect = [301, 302, 303, 307, 308].includes(resStatus.statusCode);
      if (isRedirect && params.followRedirects && resStatus.location && hop < maxHops) {
        currentUrl = new URL(resStatus.location, target.url).toString();
        continue;
      }

      const elapsed = Date.now() - startedAt;
      const ok = params.expectedStatusCodes.includes(resStatus.statusCode);
      return {
        status: ok ? 'success' : 'failure',
        httpStatus: resStatus.statusCode,
        responseMs: elapsed,
        failureReason: ok ? null : `Unexpected HTTP status ${resStatus.statusCode}`,
      };
    }

    return {
      status: 'failure',
      httpStatus: null,
      responseMs: Date.now() - startedAt,
      failureReason: 'Too many redirects',
    };
  } catch (err) {
    const elapsed = Date.now() - startedAt;
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout = msg === 'REQUEST_TIMEOUT';
    return {
      status: isTimeout ? 'timeout' : 'failure',
      httpStatus: null,
      responseMs: elapsed,
      failureReason: err instanceof SsrfValidationError ? `SSRF_BLOCKED: ${msg}` : msg.slice(0, 240),
    };
  }
}
