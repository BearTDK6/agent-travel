/**
 * OTA-067 (#68): performance/quota measurement helpers (mock phase).
 *
 * Pure latency statistics for the load script's in-process checks and
 * tests, plus explicit, fail-safe configuration for the two knobs the
 * measurement covers:
 * - PostgreSQL pool sizing for the API process (previously pg defaults
 *   were implicit: max 10, idleTimeoutMillis 30s, no connection
 *   timeout — a hung database could queue acquires forever).
 * - Artificial fake-provider latency, so load runs can separate
 *   "source time" from application time. Default 0 = no behaviour
 *   change; only the fake search path honours it. This never touches
 *   a real provider (OTA-050 acceptance is still pending).
 */

export interface LatencySummary {
  count: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

/** Nearest-rank percentile; `p` in (0, 100]. Empty input -> 0. */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

export function summarizeLatencies(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sum = samples.reduce((acc, v) => acc + v, 0);
  return {
    count: samples.length,
    minMs: Math.min(...samples),
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p99Ms: percentile(samples, 99),
    maxMs: Math.max(...samples),
    meanMs: sum / samples.length,
  };
}

export interface PoolConfig {
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
}

export const DEFAULT_POOL_CONFIG: PoolConfig = {
  // pg defaults made explicit, except connectionTimeoutMillis: pg's
  // default 0 waits forever for a free client; 5s bounds queueing so
  // overload surfaces as a fast error instead of unbounded latency.
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
};

function clampedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * DB_POOL_MAX (1..50), DB_POOL_IDLE_TIMEOUT_MS (0..300000),
 * DB_POOL_CONNECTION_TIMEOUT_MS (100..60000). Invalid values fall
 * back to the defaults — a typo must not take the API down or
 * silently unbound the pool.
 */
export function poolConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  return {
    max: clampedInt(env.DB_POOL_MAX, DEFAULT_POOL_CONFIG.max, 1, 50),
    idleTimeoutMillis: clampedInt(
      env.DB_POOL_IDLE_TIMEOUT_MS, DEFAULT_POOL_CONFIG.idleTimeoutMillis, 0, 300_000,
    ),
    connectionTimeoutMillis: clampedInt(
      env.DB_POOL_CONNECTION_TIMEOUT_MS, DEFAULT_POOL_CONFIG.connectionTimeoutMillis, 100, 60_000,
    ),
  };
}

/**
 * FAKE_PROVIDER_LATENCY_MS (0..10000, default 0): artificial source
 * latency injected into the fake search path for OTA-067 load runs.
 * Invalid/negative values mean 0 (off).
 */
export function fakeProviderLatencyMsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return clampedInt(env.FAKE_PROVIDER_LATENCY_MS, 0, 0, 10_000);
}
