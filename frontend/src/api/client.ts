export interface ApiOptions extends RequestInit {
  token?: string | null;
  onColdResume?: (retrying: boolean) => void;
}

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Calls the HTTP API with automatic retry + Aurora Serverless v2 cold-resume banner notification
 * when a 503/504 or gateway timeout occurs while Aurora resumes from 0 ACU (~15-30s).
 */
export async function apiFetch<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const { token, onColdResume, headers, ...rest } = options;
  const correlationId = crypto.randomUUID();
  const maxAttempts = 2;
  const t0 = performance.now();

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        ...rest,
        headers: {
          'Content-Type': 'application/json',
          'X-Correlation-Id': correlationId,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(headers || {}),
        },
      });

      if ((res.status === 503 || res.status === 504) && attempt < maxAttempts) {
        onColdResume?.(true);
        await sleep(3000);
        continue;
      }

      onColdResume?.(false);
      const data = await res.json().catch(() => ({}));
      if (import.meta.env.DEV) {
        console.debug(`[SHM API] ${rest.method || 'GET'} ${path} -> ${res.status} (${Math.round(performance.now() - t0)} ms)`);
      }
      if (!res.ok) {
        const msg = (data as { error?: { message?: string } })?.error?.message || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return data as T;
    } catch (err) {
      if (attempt < maxAttempts && err instanceof TypeError) {
        onColdResume?.(true);
        await sleep(3000);
        continue;
      }
      onColdResume?.(false);
      throw err;
    }
  }
  throw new Error('Request failed after retry');
}
