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
 * - Quota is observed, not enforced here: exceeding
 *   SEARCH_QUOTA_PER_MIN raises an alert in the snapshot. Enforcement
 *   is the per-IP rate limit in rate-limit.ts (OTA-049).
 */
import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export const REDACTED = "[REDACTED]";

/** Keys whose value must never reach a log (normalized: lowercase,
 *  non-alphanumerics stripped, so `api_key`/`apiKey`/`x-api-key`
 *  all collapse to the same form). */
const SENSITIVE_KEYS = new Set([
  // Guest identity / contact
  "contact", "email", "phone", "phonenumber", "firstname", "lastname",
  "fullname", "name", "dateofbirth", "dob", "passengers", "passenger",
  "passport", "idnumber", "identitynumber", "nationalid", "destination",
  "mobile", "telephone", "birthdate",
  // Session / auth / provider secrets
  "sessionid", "otasession", "csrftoken", "xcsrftoken", "apikey",
  "adapikey", "authorization", "token", "password", "secret", "cookie",
  "csrf", "grant", "signature", "bearer", "credential", "credentials",
  // Booking / payment artefacts
  "otp", "pnr", "holdcode", "bookingcode", "ordercode", "card",
  "cardnumber", "cvv", "expiry", "payment", "billing",
]);

/**
 * OTA-068 (#69): exact-match denylists miss compound keys
 * (`supportToken`, `contactEmail`, `otpCode`, `clientSecret`).
 * A normalized key is also sensitive when it ends with a secret
 * suffix or contains an identity/contact fragment. `name` stays
 * exact-only so `brandName`/`fileName` remain loggable.
 */
const SENSITIVE_SUFFIXES = ["token", "secret", "password", "apikey", "privatekey", "key"];
const SENSITIVE_FRAGMENTS = [
  "email", "phone", "passport", "dateofbirth", "cardnumber",
  // QA #129: compound keys the first pass missed — secretKey is
  // caught by the "key" suffix; these catch the value anywhere in
  // the name (passwordHash, refreshTokenValue, sessionCookie,
  // privateKeyPem, verificationCode, birthDateValue, mobileNumber).
  "password", "secret", "token", "cookie", "credential",
  "authorization", "privatekey", "verification", "passcode",
  "birthdate", "mobile", "telephone",
];
/** `*Name` keys are personal (passengerName, holderName) except
 *  these operational labels that stay loggable. */
const LOGGABLE_NAME_KEYS = new Set(["brandname", "filename"]);
function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (SENSITIVE_KEYS.has(normalized)) return true;
  if (SENSITIVE_SUFFIXES.some((s) => normalized.endsWith(s))) return true;
  if (SENSITIVE_FRAGMENTS.some((s) => normalized.includes(s))) return true;
  if (normalized.endsWith("name") && !LOGGABLE_NAME_KEYS.has(normalized)) return true;
  // Short codes as a whole word part: otpCode, pinCode, cvvCode,
  // dobValue, authHeader, codeOtp, pnrValue...
  return ["otp", "pnr", "pin", "cvv", "dob", "auth"].some(
    (p) => normalized.startsWith(p) || normalized.endsWith(p),
  );
}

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
      out[k] = isSensitiveKey(k) ? REDACTED : redactForLog(v, depth + 1);
    }
    return out;
  }
  // OTA-068: a sensitive value under an innocuous key (`detail`,
  // `note`) still gets free-text redaction before it can be logged.
  if (typeof value === "string") return redactText(value);
  return value;
}

/**
 * Mask sensitive values inside free-form text (error messages):
 * emails, phone/card digit runs (with separators), bearer tokens,
 * labelled secrets (`otp=…`, `token: …`), encrypted PII blobs and
 * itinerary-link tokens. When in doubt, redact.
 */
export function redactText(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, REDACTED)
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, REDACTED)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    .replace(
      /\b(otp|pnr|pin|cvv|token|secret|password|api[-_ ]?key|secret[-_ ]?key|access[-_ ]?key|private[-_ ]?key|authorization|cookie|grant|signature|verification[-_ ]?code|passcode)\b\s*[:=]\s*[^\s,;]+/gi,
      `$1=${REDACTED}`,
    )
    // QA #129: labelled codes without a separator ("OTP 654321",
    // "verification code 654321") — digits only, so "OTP sent"
    // stays readable.
    .replace(/\b(otp|pin|verification code|passcode)\s+\d{4,8}\b/gi, `$1=${REDACTED}`)
    .replace(/enc:v1:[A-Za-z0-9+/=]+/g, REDACTED)
    .replace(/\/itinerary\/[^\s/]+/g, `/itinerary/${REDACTED}`)
    .replace(/\bv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.\d+\.[A-Za-z0-9_-]+/g, REDACTED)
    // Card-like: 13-19 digits, optionally grouped by spaces/dashes.
    .replace(/\b(?:\d[ -]?){12,18}\d\b/g, REDACTED)
    // VN phone with separators: +84 901 234 567 / 0901.234.567
    .replace(/(?:\+84|0)(?:[ .-]?\d){8,10}\b/g, REDACTED)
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
    // OTA-057: the itinerary link token is a bearer capability —
    // collapse the whole segment first so no part of it (the
    // dotted token survives the generic rules below) can reach
    // stats or the access log, even on an unmatched route.
    .replace(/\/itinerary\/[^/]+/g, "/itinerary/:token")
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

/* ---------------- OTA-039 (#40): worker / outbox health ---------------- */

/**
 * Raw worker/outbox facts read from PostgreSQL by the store. Timestamps
 * are ISO strings (null = none). No order ids, no customer data — counts
 * and ages only, so the snapshot is safe to show to ops.
 */
export interface WorkerHealthInput {
  /** Freshest worker heartbeat, null when no worker has ever run. */
  lastHeartbeatAt: string | null;
  /** Distinct worker ids that have ever heartbeated. */
  workerCount: number;
  outbox: {
    pending: number;
    dispatching: number;
    unknown: number;
    retrievePending: number;
    /** created_at of the oldest PENDING hold command. */
    oldestPendingAt: string | null;
    /** updated_at (claim time) of the oldest DISPATCHING command. */
    oldestDispatchingAt: string | null;
    /** created_at of the oldest PENDING retrieve request. */
    oldestRetrievePendingAt: string | null;
  };
}

export interface WorkerHealthConfig {
  /** Heartbeat older than this (or missing) -> WORKER_DOWN. */
  heartbeatStaleMs: number;
  /** Oldest queued item older than this -> OUTBOX_AGE_EXCEEDED. */
  outboxAgeAlertMs: number;
  /** DISPATCHING older than this is an abandoned lock (matches the
   *  worker's STALE_DISPATCHING_MS reconcile threshold). */
  abandonedLockMs: number;
}

export const DEFAULT_WORKER_HEALTH_CONFIG: WorkerHealthConfig = {
  heartbeatStaleMs: 15_000,
  outboxAgeAlertMs: 30_000,
  abandonedLockMs: 30_000,
};

export function workerHealthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WorkerHealthConfig {
  const num = (key: string, fallback: number): number => {
    const raw = Number(env[key]);
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
  };
  return {
    heartbeatStaleMs: num("WORKER_HEARTBEAT_STALE_MS", DEFAULT_WORKER_HEALTH_CONFIG.heartbeatStaleMs),
    outboxAgeAlertMs: num("OUTBOX_AGE_ALERT_MS", DEFAULT_WORKER_HEALTH_CONFIG.outboxAgeAlertMs),
    abandonedLockMs: num("ABANDONED_LOCK_MS", DEFAULT_WORKER_HEALTH_CONFIG.abandonedLockMs),
  };
}

export type WorkerAlertType = "WORKER_DOWN" | "OUTBOX_AGE_EXCEEDED" | "ABANDONED_LOCK";

export interface WorkerAlert {
  type: WorkerAlertType;
  ageMs: number | null;
  thresholdMs: number;
  message: string;
}

export interface WorkerHealth {
  status: "ok" | "alert";
  lastHeartbeatAt: string | null;
  heartbeatAgeMs: number | null;
  workerCount: number;
  outbox: WorkerHealthInput["outbox"] & {
    oldestPendingAgeMs: number | null;
    oldestDispatchingAgeMs: number | null;
    oldestRetrievePendingAgeMs: number | null;
  };
  thresholds: WorkerHealthConfig;
  alerts: WorkerAlert[];
}

const ageMs = (iso: string | null, nowMs: number): number | null => {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? Math.max(0, nowMs - t) : null;
};

/**
 * Pure alert evaluation (OTA-039 acceptance): stopping the worker raises
 * WORKER_DOWN (and, once queued work ages past the threshold,
 * OUTBOX_AGE_EXCEEDED); when the worker runs again and drains the queue
 * every alert clears — nothing is latched.
 */
export function evaluateWorkerHealth(
  input: WorkerHealthInput,
  config: WorkerHealthConfig = DEFAULT_WORKER_HEALTH_CONFIG,
  nowMs: number = Date.now(),
): WorkerHealth {
  const heartbeatAgeMs = ageMs(input.lastHeartbeatAt, nowMs);
  const oldestPendingAgeMs = ageMs(input.outbox.oldestPendingAt, nowMs);
  const oldestDispatchingAgeMs = ageMs(input.outbox.oldestDispatchingAt, nowMs);
  const oldestRetrievePendingAgeMs = ageMs(input.outbox.oldestRetrievePendingAt, nowMs);
  const alerts: WorkerAlert[] = [];
  if (heartbeatAgeMs === null || heartbeatAgeMs > config.heartbeatStaleMs) {
    alerts.push({
      type: "WORKER_DOWN",
      ageMs: heartbeatAgeMs,
      thresholdMs: config.heartbeatStaleMs,
      message: heartbeatAgeMs === null
        ? "Chưa từng thấy heartbeat của worker — worker có thể chưa chạy."
        : `Heartbeat worker đã cũ ${Math.round(heartbeatAgeMs / 1000)}s (ngưỡng ${Math.round(config.heartbeatStaleMs / 1000)}s) — worker có thể đã dừng.`,
    });
  }
  const queuedAges = [oldestPendingAgeMs, oldestRetrievePendingAgeMs].filter(
    (v): v is number => v !== null,
  );
  const oldestQueuedAgeMs = queuedAges.length ? Math.max(...queuedAges) : null;
  if (oldestQueuedAgeMs !== null && oldestQueuedAgeMs > config.outboxAgeAlertMs) {
    alerts.push({
      type: "OUTBOX_AGE_EXCEEDED",
      ageMs: oldestQueuedAgeMs,
      thresholdMs: config.outboxAgeAlertMs,
      message: `Lệnh outbox cũ nhất đã chờ ${Math.round(oldestQueuedAgeMs / 1000)}s (ngưỡng ${Math.round(config.outboxAgeAlertMs / 1000)}s).`,
    });
  }
  if (oldestDispatchingAgeMs !== null && oldestDispatchingAgeMs > config.abandonedLockMs) {
    alerts.push({
      type: "ABANDONED_LOCK",
      ageMs: oldestDispatchingAgeMs,
      thresholdMs: config.abandonedLockMs,
      message: `Có lệnh DISPATCHING giữ lock ${Math.round(oldestDispatchingAgeMs / 1000)}s (ngưỡng ${Math.round(config.abandonedLockMs / 1000)}s) — worker sẽ đối soát theo client_ref, không gửi lại Book.`,
    });
  }
  return {
    status: alerts.length ? "alert" : "ok",
    lastHeartbeatAt: input.lastHeartbeatAt,
    heartbeatAgeMs,
    workerCount: input.workerCount,
    outbox: { ...input.outbox, oldestPendingAgeMs, oldestDispatchingAgeMs, oldestRetrievePendingAgeMs },
    thresholds: config,
    alerts,
  };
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
