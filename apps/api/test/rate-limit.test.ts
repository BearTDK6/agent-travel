/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-049 (#50): per-IP rate limits. Search spam gets a hard 429;
 * OTP challenge/verify spam keeps the generic decoy answers but stops
 * sending/verifying. X-Forwarded-For is only honoured with
 * TRUST_PROXY, and only its last (proxy-appended) entry.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { Request } from "express";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";
import {
  clientIp,
  FixedWindowRateLimiter,
  rateLimitConfigFromEnv,
} from "../src/rate-limit.js";

describe("FixedWindowRateLimiter", () => {
  it("allows up to the limit, then blocks with retry-after, resets after window", () => {
    let now = 1_000_000;
    const limiter = new FixedWindowRateLimiter(3, 60_000, () => now);
    expect(limiter.hit("1.2.3.4").allowed).toBe(true);
    expect(limiter.hit("1.2.3.4").allowed).toBe(true);
    expect(limiter.hit("1.2.3.4").allowed).toBe(true);
    const blocked = limiter.hit("1.2.3.4");
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(limiter.hit("5.6.7.8").allowed).toBe(true); // other key unaffected
    now += 60_001;
    expect(limiter.hit("1.2.3.4").allowed).toBe(true);
  });

  it("limit 0 disables the limiter", () => {
    const limiter = new FixedWindowRateLimiter(0, 60_000);
    for (let i = 0; i < 100; i++) expect(limiter.hit("1.2.3.4").allowed).toBe(true);
  });
});

describe("clientIp", () => {
  const req = (xff: string | undefined, remote = "10.0.0.9") => ({
    header: (name: string) => (name === "x-forwarded-for" ? xff : undefined),
    socket: { remoteAddress: remote },
  }) as unknown as Request;

  it("ignores X-Forwarded-For unless trustProxy (no spoofing)", () => {
    expect(clientIp(req("1.1.1.1"), false)).toBe("10.0.0.9");
  });

  it("with trustProxy uses the last XFF entry (proxy-appended)", () => {
    expect(clientIp(req("1.1.1.1, 2.2.2.2"), true)).toBe("2.2.2.2");
    expect(clientIp(req(undefined), true)).toBe("10.0.0.9");
  });

  it("folds IPv4-mapped IPv6", () => {
    expect(clientIp(req(undefined, "::ffff:127.0.0.1"), false)).toBe("127.0.0.1");
  });

  it("env config: defaults, overrides, 0 disables, garbage falls back", () => {
    expect(rateLimitConfigFromEnv({}).searchPerMin).toBe(60);
    expect(rateLimitConfigFromEnv({ SEARCH_RATE_LIMIT_PER_MIN: "0" }).searchPerMin).toBe(0);
    expect(rateLimitConfigFromEnv({ SEARCH_RATE_LIMIT_PER_MIN: "abc" }).searchPerMin).toBe(60);
    expect(rateLimitConfigFromEnv({ TRUST_PROXY: "true" }).trustProxy).toBe(true);
    expect(rateLimitConfigFromEnv({ TRUST_PROXY: "1" }).trustProxy).toBe(false);
  });
});

describe("HTTP rate limits", () => {
  let server: Server;
  let base: string;
  const sent: { otp: string; destination: string }[] = [];

  beforeAll(async () => {
    server = createApp(new InMemoryStore(), undefined, {
      otpSender: { async send(input) { sent.push(input); } },
      rateLimit: {
        searchPerMin: 3,
        lookupChallengesPerIp: 2,
        lookupVerifiesPerIp: 2,
        trustProxy: true,
      },
    }).listen(0);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(() => server.close());

  async function client(ip: string) {
    const res = await fetch(`${base}/api/v1/session`, { headers: { "x-forwarded-for": ip } });
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await res.json();
    return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie, "x-forwarded-for": ip,
          ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) as any };
    };
  }

  const searchBody = () => ({
    origin: "HAN", destination: "SGN",
    departureDate: new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10),
    passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
  });

  it("search: 429 RATE_LIMITED + Retry-After over the per-IP cap; other IP unaffected", async () => {
    const a = await client("203.0.113.1");
    for (let i = 0; i < 3; i++) {
      expect((await a("POST", "/api/v1/flight-searches", searchBody())).status).toBe(202);
    }
    const blocked = await a("POST", "/api/v1/flight-searches", searchBody());
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe("RATE_LIMITED");
    expect(blocked.body.retryable).toBe(true);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    // Rotating the session does not dodge the IP cap.
    const a2 = await client("203.0.113.1");
    expect((await a2("POST", "/api/v1/flight-searches", searchBody())).status).toBe(429);
    // A different client IP still searches fine.
    const b = await client("203.0.113.2");
    expect((await b("POST", "/api/v1/flight-searches", searchBody())).status).toBe(202);
  });

  it("lookup challenges: over IP cap stays generic 202 and sends nothing more", async () => {
    // Seed one order from a fresh IP (search budget separate).
    const owner = await client("203.0.113.3");
    const created = await owner("POST", "/api/v1/flight-searches", searchBody());
    const search = await owner("GET", `/api/v1/flight-searches/${created.body.searchId}`);
    const offer = search.body.offers[0];
    const quote = await owner("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId, offerId: offer.offerId,
      packageId: offer.farePackages[0].packageId,
    });
    const order = await owner("POST", "/api/v1/orders", {
      quoteId: quote.body.quoteId,
      passengers: [{ type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" }],
      contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
      acceptedTerms: true,
    }, { "Idempotency-Key": "rate-limit-test-1" });
    expect(order.status).toBe(201);

    const ip = "203.0.113.4";
    const answers: any[] = [];
    for (let i = 0; i < 4; i++) {
      const c = await client(ip); // rotate session every time
      answers.push(await c("POST", "/api/v1/order-lookup/challenges", {
        code: order.body.orderCode, contact: "a@example.com",
      }));
    }
    // All four answers are the same generic 202 shape...
    for (const a of answers) {
      expect(a.status).toBe(202);
      expect(Object.keys(a.body).sort()).toEqual(["challengeId", "expiresAt", "message"]);
      expect(a.body.message).toBe(answers[0].body.message);
    }
    // ...but only the first 2 (IP cap) actually sent an OTP.
    expect(sent).toHaveLength(2);
  });

  it("lookup verify: over IP cap the generic 401 wins even for a correct OTP", async () => {
    const ip = "203.0.113.5";
    const c = await client(ip);
    // Two verifies burn the IP budget (decoy challenge ids).
    for (let i = 0; i < 2; i++) {
      const r = await c("POST", "/api/v1/order-lookup/verify", {
        challengeId: crypto.randomUUID(), otp: "123456",
      });
      expect(r.status).toBe(401);
      expect(r.body.code).toBe("LOOKUP_FAILED");
    }
    const third = await c("POST", "/api/v1/order-lookup/verify", {
      challengeId: crypto.randomUUID(), otp: "123456",
    });
    expect(third.status).toBe(401);
    expect(third.body.code).toBe("LOOKUP_FAILED");
    expect(third.body.message).toContain("không đúng hoặc đã hết hạn");
  });
});
