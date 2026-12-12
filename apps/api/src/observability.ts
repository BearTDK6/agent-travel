/**
 * OTA-027 (#28): observability for the search flow — traceId, per-route
 * latency (p50/p95/p99), provider-error counters, search-quota watch and
 * sensitive-data redaction for logs.
 *
 * Design constraints (AGENTS.md: "Log phải che liên hệ/PNR; không log OTP,
 * giấy tờ, dữ liệu thanh toán"):
 * - The access log carries exactly one JSON line per request: traceId,
 *   method, route, status, durationMs. Never query strings, never bodies.
 * - `redactForLog` is a denylist applied to every value before it is
 *   logged; anything that looks like passenger/contact/payment data is
 *   replaced with "[REDACTED]". When in doubt, redact.
 * - A slow request is located by its traceId alone: the client receives
 *   the same traceId in the `x-trace-id` response header and in every
 *   error body `{code, message, traceId, ...}`, and the access log is
 *   keyed by that same id. No passenger data is needed to find it.
 * - Quota is observed, not enforced: exceeding SEARCH_QUOTA_PER_MIN
 *   raises an alert in the snapshot; searches are never rejected for it
 *   (rate limiting is a separate decision, OTA-049).
 */
import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export const REDACTED = "[REDACTED]";

/** Keys whose value must never reach a log, matched case-insensitively. */
const SENSITIVE_KEYS = new Set([
  // Guest identity / contact
  "contact", "email", "phone", "phonenumber", "firstname", "lastname",
  "fullname", "name", "dateofbirth", "dob", "passengers", "passenger",
  "passport", "idnumber", "identitynumber", "nationalid",
  // Session / auth / provider secrets
  "sessionid", "ota_session", "csrftoken", "x-csrf-token", "apikey",
  "ad-api-key", "authorization", "token", "password", "secret",
  // Booking / payment artefacts
  "otp", "pnr", "holdcode", "bookingcode", "ordercode", "card",
  "cardnumber", "cvv", "expiry", "payment", "billing",
]);

/**
 * Recursively replace sensitive values with "[REDACTED]". Objects and
 * arrays are copied (never mutated); primitives pass through unchanged.
 * Depth is capped so a pathological payload cannot blow the stack.
 */
export function redactForLog(value: unknown, depth = 0): unknown {
  if (depth > 10) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactForLog(v, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? REDACTED : redactForLog(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Mask emails and long digit runs inside free-form text (error messages). */
export function redactText(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, REDACTED)
    .replace(/\b\d{9,}\b/g, REDACTED);
}

const TRACE_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

/** Trace id carried by this request (set by the middleware). */
export function traceIdOf(res: Response): string {
  const existing = (res.locals as Record<string, unknown>).traceId;
  return typeof existing === "string" && existing ? existing : randomUUID();
}

/** Route label with ids collapsed so stats stay low-cardinality. */
export function normalizeRoute(method: string, path: string): string {
  const collapsed = path
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")
    .replace(/\/[A-Za-z0-9_-]{20,}/g, "/:id");
  return `${method} ${collapsed}`;
}

export interface ObservabilityConfig {
  /** Searches/minute above which an alert is raised (observed, not enforced). */
  searchQuotaPerMin: number;
  /** p95 above this (ms) raises a slow-route alert. */
  slowMs: number;
  /** Error rate above this raises an alert. */
  errorRate: number;
  /** Minimum samples before p95/error-rate alerts fire (avoids noise). */
  minSamples: number;
}

export const DEFAULT_OBSERVABILITY_CONFIG: ObservabilityConfig = {
  searchQuotaPerMin: 120,
  slowMs: 1000,
  errorRate: 0.05,
  minSamples: 5,
};

export function observabilityConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ObservabilityConfig {
  const num = (key: string, fallback: number): number => {
    const raw = Number(env[key]);
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
  };
  return {
    searchQuotaPerMin: num("SEARCH_QUOTA_PER_MIN", DEFAULT_OBSERVABILITY_CONFIG.searchQuotaPerMin),
    slowMs: num("OBSERVABILITY_SLOW_MS", DEFAULT_OBSERVABILITY_CONFIG.slowMs),
    errorRate: (() => {
      const raw = Number(env.OBSERVABILITY_ERROR_RATE);
      return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : DEFAULT_OBSERVABILITY_CONFIG.errorRate;
    })(),
    minSamples: DEFAULT_OBSERVABILITY_CONFIG.minSamples,
  };
}

export interface RouteStats {
  route: string;
  count: number;
  errors: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

export interface ObservabilityAlert {
  type: "SLOW_P95" | "HIGH_ERROR_RATE" | "SEARCH_QUOTA_EXCEEDED";
  route?: string;
  p95Ms?: number;
  thresholdMs?: number;
  errorRate?: number;
  threshold?: number;
  searchesLastMinute?: number;
  limit?: number;
  message: string;
}

export interface ObservabilitySnapshot {
  uptimeMs: number;
  routes: RouteStats[];
  providerErrors: Record<string, number>;
  quota: { searchesLastMinute: number; limit: number; remaining: number };
  alerts: ObservabilityAlert[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/** In-memory request statistics. One instance per API process. */
export class RequestStats {
  private readonly startedAt = Date.now();
  private readonly latencies = new Map<string, number[]>();
  private readonly errorCounts = new Map<string, number>();
  private readonly providerErrors = new Map<string, number>();
  private readonly searchTimestamps: number[] = [];

  constructor(private readonly config: ObservabilityConfig = DEFAULT_OBSERVABILITY_CONFIG) {}

  /** p95 threshold (ms) above which a request counts as slow. */
  get slowMs(): number {
    return this.config.slowMs;
  }

  record(route: string, durationMs: number, status: number): void {
    const list = this.latencies.get(route) ?? [];
    list.push(Math.max(0, Math.round(durationMs)));
    if (list.length > 1000) list.splice(0, list.length - 1000);
    this.latencies.set(route, list);
    if (status >= 400) this.errorCounts.set(route, (this.errorCounts.get(route) ?? 0) + 1);
  }

  /** Provider-side failure (SOLD_OUT, PRICE_CHANGED, lost-response, ...). */
  recordProviderError(code: string): void {
    this.providerErrors.set(code, (this.providerErrors.get(code) ?? 0) + 1);
  }

  /** A completed search, for the per-minute quota watch. */
  recordSearch(now = Date.now()): void {
    this.searchTimestamps.push(now);
    this.pruneSearches(now);
  }

  private pruneSearches(now = Date.now()): void {
    const cutoff = now - 60_000;
    while (this.searchTimestamps.length > 0 && this.searchTimestamps[0] < cutoff) {
      this.searchTimestamps.shift();
    }
  }

  searchesLastMinute(now = Date.now()): number {
    this.pruneSearches(now);
    return this.searchTimestamps.length;
  }

  snapshot(): ObservabilitySnapshot {
    const routes: RouteStats[] = [];
    const alerts: ObservabilityAlert[] = [];
    for (const [route, samples] of this.latencies) {
      const sorted = [...samples].sort((a, b) => a - b);
      const errors = this.errorCounts.get(route) ?? 0;
      const stat: RouteStats = {
        route,
        count: samples.length,
        errors,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
      };
      routes.push(stat);
      if (samples.length >= this.config.minSamples) {
        if (stat.p95Ms > this.config.slowMs) {
          alerts.push({
            type: "SLOW_P95", route, p95Ms: stat.p95Ms, thresholdMs: this.config.slowMs,
            message: `${route}: p95 ${stat.p95Ms}ms vượt ngưỡng ${this.config.slowMs}ms.`,
          });
        }
        const rate = errors / samples.length;
        if (rate > this.config.errorRate) {
          alerts.push({
            type: "HIGH_ERROR_RATE", route, errorRate: rate, threshold: this.config.errorRate,
            message: `${route}: tỉ lệ lỗi ${(rate * 100).toFixed(1)}% vượt ngưỡng ${(this.config.errorRate * 100).toFixed(1)}%.`,
          });
        }
      }
    }
    routes.sort((a, b) => b.count - a.count);
    const searches = this.searchesLastMinute();
    const remaining = Math.max(0, this.config.searchQuotaPerMin - searches);
    if (searches >= this.config.searchQuotaPerMin) {
      alerts.push({
        type: "SEARCH_QUOTA_EXCEEDED",
        searchesLastMinute: searches,
        limit: this.config.searchQuotaPerMin,
        message: `Tìm kiếm ${searches}/phút đạt ngưỡng quota ${this.config.searchQuotaPerMin}/phút.`,
      });
    }
    return {
      uptimeMs: Date.now() - this.startedAt,
      routes,
      providerErrors: Object.fromEntries(this.providerErrors),
      quota: { searchesLastMinute: searches, limit: this.config.searchQuotaPerMin, remaining },
      alerts,
    };
  }
}

export interface AccessLogLine {
  level: "info" | "warn";
  msg: string;
  traceId: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

/**
 * Trace + timing middleware. Must be mounted first so every request —
 * including malformed JSON and CSRF rejections — gets a traceId and an
 * access-log line. The log line carries no query string and no body.
 */
export function observabilityMiddleware(stats: RequestStats) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const incoming = req.header("x-trace-id");
    const traceId = incoming && TRACE_ID_PATTERN.test(incoming) ? incoming : randomUUID();
    (res.locals as Record<string, unknown>).traceId = traceId;
    res.setHeader("x-trace-id", traceId);
    const started = Date.now();
    res.on("finish", () => {
      const durationMs = Date.now() - started;
      const routePath =
        (req as unknown as { route?: { path?: string } }).route?.path
          ? `${req.baseUrl}${(req as unknown as { route: { path: string } }).route.path}`
          : req.path;
      const route = normalizeRoute(req.method, routePath);
      stats.record(route, durationMs, res.statusCode);
      const slow = durationMs > stats.slowMs;
      const line: AccessLogLine = {
        level: slow ? "warn" : "info",
        msg: slow ? "slow-request" : "request",
        traceId,
        method: req.method,
        route,
        status: res.statusCode,
        durationMs,
      };
      // Structured JSON, fixed fields only — nothing customer-identifying.
      if (slow) console.warn(JSON.stringify(line));
      else console.log(JSON.stringify(line));
    });
    next();
  };
}
