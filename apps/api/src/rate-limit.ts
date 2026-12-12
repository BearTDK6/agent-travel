/**
 * OTA-049 (#50): per-IP rate limits for the abuse-prone guest endpoints.
 *
 * Before this, search quota was only observed (OTA-027 alert) and OTP
 * challenges were capped per code+contact and per session — both
 * dodgeable by rotating sessions/contacts. These fixed-window limits
 * key on the client IP instead:
 * - POST /flight-searches: hard 429 once over the limit (protects the
 *   provider search quota once a real provider is connected).
 * - POST /order-lookup/challenges: over the limit the answer stays the
 *   same generic 202 decoy and nothing is sent (anti-enumeration is
 *   preserved; this only stops OTP email/SMS bombing across many
 *   orders/contacts from one IP).
 * - POST /order-lookup/verify: over the limit the answer stays the
 *   same generic 401 as a wrong OTP.
 *
 * Buckets live in this process: correct for the single API instance
 * demo; a multi-instance deployment needs a shared store (Redis)
 * before relying on the exact numbers. A limit of 0 disables that
 * limiter (local load testing only).
 */
import type { Request } from "express";

export interface RateLimitConfig {
  /** POST /flight-searches per IP per minute. */
  searchPerMin: number;
  /** POST /order-lookup/challenges per IP per lookup window (15 min). */
  lookupChallengesPerIp: number;
  /** POST /order-lookup/verify per IP per lookup window (15 min). */
  lookupVerifiesPerIp: number;
  /**
   * Trust X-Forwarded-For for the client IP. Only enable when the API
   * is reachable solely through our own reverse proxy (the compose
   * stack: nginx appends the real client IP, API port is loopback).
   * The LAST entry is used — the one the trusted proxy appended — so
   * a client-supplied prefix cannot spoof another IP.
   */
  trustProxy: boolean;
}

export const DEFAULT_RATE_LIMIT_CONFIG: RateLimitConfig = {
  searchPerMin: 60,
  lookupChallengesPerIp: 30,
  lookupVerifiesPerIp: 60,
  trustProxy: false,
};

export function rateLimitConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RateLimitConfig {
  const num = (key: string, fallback: number): number => {
    if (env[key] === undefined) return fallback;
    const raw = Number(env[key]);
    return Number.isInteger(raw) && raw >= 0 ? raw : fallback;
  };
  return {
    searchPerMin: num("SEARCH_RATE_LIMIT_PER_MIN", DEFAULT_RATE_LIMIT_CONFIG.searchPerMin),
    lookupChallengesPerIp: num(
      "LOOKUP_MAX_CHALLENGES_PER_IP", DEFAULT_RATE_LIMIT_CONFIG.lookupChallengesPerIp,
    ),
    lookupVerifiesPerIp: num(
      "LOOKUP_MAX_VERIFIES_PER_IP", DEFAULT_RATE_LIMIT_CONFIG.lookupVerifiesPerIp,
    ),
    trustProxy: env.TRUST_PROXY === "true",
  };
}

/** Client IP for rate-limit keying; never logged with customer data. */
export function clientIp(req: Request, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.header("x-forwarded-for");
    if (forwarded) {
      const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return normalizeIp(last);
    }
  }
  return normalizeIp(req.socket?.remoteAddress ?? "unknown");
}

function normalizeIp(ip: string): string {
  // Fold IPv4-mapped IPv6 so the same client keys one bucket.
  return ip.startsWith("::ffff:") ? ip.slice("::ffff:".length) : ip;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
}

const MAX_KEYS = 10_000;

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  hit(key: string): RateLimitDecision {
    if (this.limit <= 0) return { allowed: true, retryAfterSeconds: 0 };
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (this.buckets.size >= MAX_KEYS) this.prune(now);
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count <= this.limit) return { allowed: true, retryAfterSeconds: 0 };
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    // Still full of live buckets (key-rotation flood): drop oldest
    // windows so memory stays bounded; those clients just restart
    // their window early, which only loosens the limit under attack.
    while (this.buckets.size >= MAX_KEYS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }
}
