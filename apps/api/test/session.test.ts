/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import {
  assertSessionSecretConfigured,
  sessionSecret,
  signedSessionCookieValue,
  verifiedSessionId,
} from "../src/session.js";
import { InMemoryStore } from "../src/store.js";

describe("#110 signed guest session cookie", () => {
  it("round-trips a signed value and rejects unsigned/tampered ones", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    const value = signedSessionCookieValue(id, { SESSION_SECRET: "test-secret" });
    expect(value.startsWith(`${id}.`)).toBe(true);
    expect(verifiedSessionId(value, { SESSION_SECRET: "test-secret" })).toBe(id);
    // Unsigned (pre-#110 cookie / hand-made id) is not a session.
    expect(verifiedSessionId(id, { SESSION_SECRET: "test-secret" })).toBeNull();
    // One flipped signature character.
    const flipped = value.slice(0, -1) + (value.endsWith("A") ? "B" : "A");
    expect(verifiedSessionId(flipped, { SESSION_SECRET: "test-secret" })).toBeNull();
    // Signed under another secret.
    expect(verifiedSessionId(value, { SESSION_SECRET: "other-secret" })).toBeNull();
    expect(verifiedSessionId(undefined)).toBeNull();
    expect(verifiedSessionId("")).toBeNull();
    expect(verifiedSessionId(".abc")).toBeNull();
    expect(verifiedSessionId("short.abc")).toBeNull();
  });

  it("production without SESSION_SECRET fails fast; dev keeps placeholder", () => {
    expect(() => sessionSecret({ NODE_ENV: "production" })).toThrow(/SESSION_SECRET/);
    expect(() => assertSessionSecretConfigured({ NODE_ENV: "production", SESSION_SECRET: "  " }))
      .toThrow(/SESSION_SECRET/);
    expect(sessionSecret({ NODE_ENV: "production", SESSION_SECRET: "real" })).toBe("real");
    expect(sessionSecret({})).toBeTruthy();
    expect(sessionSecret({ NODE_ENV: "development" })).toBeTruthy();
  });
});

describe("#110 session cookie over HTTP", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createApp(new InMemoryStore()).listen(0);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(() => server.close());

  it("forged cookie cannot adopt the victim session or read its order", async () => {
    const victimRes = await fetch(`${base}/api/v1/session`);
    const victimCookie = (victimRes.headers.get("set-cookie") ?? "").split(";")[0];
    const victim = await victimRes.json();
    expect(victimCookie).toContain(`ota_session=${victim.sessionId}.`);

    // Create an order as the victim.
    const call = async (method: string, path: string, body?: unknown, key?: string) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie: victimCookie,
          "x-csrf-token": victim.csrfToken, ...(key ? { "Idempotency-Key": key } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    const date = new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);
    const search = await call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: date,
      passengers: { adults: 1, children: 0, infants: 0 },
    });
    const offers = (await call("GET", `/api/v1/flight-searches/${search.body.searchId}`)).body.offers;
    const quote = await call("POST", "/api/v1/flight-quotes", {
      searchId: search.body.searchId, offerId: offers[0].offerId,
      packageId: offers[0].farePackages[0].packageId,
    });
    const order = await call("POST", "/api/v1/orders", {
      quoteId: quote.body.quoteId,
      contact: { name: "Khach Gia", email: "gia@example.com", phone: "0900000000" },
      passengers: [{ type: "ADT", firstName: "Gia", lastName: "Khach", dateOfBirth: "1990-01-01" }],
      acceptedTerms: true,
    }, "k-session-110");
    expect(order.status).toBe(201);

    const forgedValues = [
      victim.sessionId, // unsigned: knowing the id is not enough
      `${victim.sessionId}.${"A".repeat(43)}`, // made-up signature
      victimCookie.split("=")[1].slice(0, -1) +
        (victimCookie.endsWith("A") ? "B" : "A"), // one flipped char
    ];
    for (const forged of forgedValues) {
      const read = await fetch(`${base}/api/v1/orders/${order.body.orderId}`, {
        headers: { cookie: `ota_session=${forged}` },
      });
      expect(read.status).toBe(404);
      // GET /session mints a different session instead of adopting it.
      const sess = await fetch(`${base}/api/v1/session`, {
        headers: { cookie: `ota_session=${forged}` },
      });
      const body = await sess.json();
      expect(body.sessionId).not.toBe(victim.sessionId);
      expect(sess.headers.get("set-cookie")).toContain(`ota_session=${body.sessionId}.`);
    }
    // The real signed cookie still works and is not re-minted.
    const again = await fetch(`${base}/api/v1/session`, { headers: { cookie: victimCookie } });
    expect((await again.json()).sessionId).toBe(victim.sessionId);
    expect(again.headers.get("set-cookie")).toBeNull();
    expect((await call("GET", `/api/v1/orders/${order.body.orderId}`)).status).toBe(200);
  });

  it("createApp refuses to start in production without SESSION_SECRET", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSecret = process.env.SESSION_SECRET;
    const prevPiiKey = process.env.PII_ENCRYPTION_KEY;
    const prevDemo = process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO;
    try {
      process.env.NODE_ENV = "production";
      process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO = "true"; // OTA-006 demo opt-in
      delete process.env.SESSION_SECRET;
      expect(() => createApp(new InMemoryStore())).toThrow(/SESSION_SECRET/);
      process.env.SESSION_SECRET = "test-only-secret";
      process.env.PII_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64"); // OTA-068
      expect(() => createApp(new InMemoryStore())).not.toThrow();
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevPiiKey === undefined) delete process.env.PII_ENCRYPTION_KEY;
      else process.env.PII_ENCRYPTION_KEY = prevPiiKey;
      if (prevDemo === undefined) delete process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO;
      else process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO = prevDemo;
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
    }
  });
});

describe("OTA-007 origin control + session lifecycle (#8)", () => {
  let server: Server;
  let base: string;
  let cookie: string;
  let csrf: string;
  beforeAll(async () => {
    server = createApp(new InMemoryStore()).listen(0);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
    const res = await fetch(`${base}/api/v1/session`);
    cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    csrf = (await res.json()).csrfToken;
    // Cookie contract: signed, HttpOnly, SameSite=Lax, 30 days, no
    // Secure on plain HTTP (demo), token response never cached.
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain(`Max-Age=${30 * 24 * 3600}`);
    expect(setCookie).not.toContain("Secure");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  afterAll(() => server.close());

  // Empty body: past the CSRF/origin gate the handler answers 400,
  // blocked at the gate it answers 403 CSRF_FAILED.
  const post = (headers: Record<string, string>) =>
    fetch(`${base}/api/v1/flight-searches`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: "{}",
    });

  it("missing/wrong CSRF token and wrong session are rejected", async () => {
    expect((await post({ cookie })).status).toBe(403);
    expect((await post({ cookie, "x-csrf-token": "wrong" })).status).toBe(403);
    expect((await post({ "x-csrf-token": csrf })).status).toBe(403);
    const other = await fetch(`${base}/api/v1/session`);
    const otherCookie = (other.headers.get("set-cookie") ?? "").split(";")[0];
    // Another session's cookie with this session's token.
    expect((await post({ cookie: otherCookie, "x-csrf-token": csrf })).status).toBe(403);
    expect((await post({ cookie, "x-csrf-token": csrf })).status).toBe(400);
  });

  it("cross-origin POST is rejected even with a valid token", async () => {
    const ok = { cookie, "x-csrf-token": csrf };
    expect((await post({ ...ok, origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ ...ok, origin: "null" })).status).toBe(403);
    expect((await post({ ...ok, origin: "not a url" })).status).toBe(403);
    expect((await post({ ...ok, "sec-fetch-site": "cross-site" })).status).toBe(403);
    // Same host (any port: nginx forwards Host without the public
    // port) and no-Origin non-browser clients still pass the gate.
    expect((await post({ ...ok, origin: "http://127.0.0.1:3000" })).status).toBe(400);
    expect((await post({ ...ok, "sec-fetch-site": "same-origin" })).status).toBe(400);
  });

  it("duplicate differing ota_session cookies are never adopted", async () => {
    const other = await fetch(`${base}/api/v1/session`);
    const otherCookie = (other.headers.get("set-cookie") ?? "").split(";")[0];
    const tossed = `${otherCookie}; ${cookie}`;
    expect((await post({ cookie: tossed, "x-csrf-token": csrf })).status).toBe(403);
    const sess = await fetch(`${base}/api/v1/session`, { headers: { cookie: tossed } });
    const body = await sess.json();
    expect(sess.headers.get("set-cookie")).toContain(`ota_session=${body.sessionId}.`);
    // The same value twice (some proxies) is unambiguous and works.
    expect((await post({ cookie: `${cookie}; ${cookie}`, "x-csrf-token": csrf })).status).toBe(400);
  });

  it("production spelling variants still require SESSION_SECRET", () => {
    for (const nodeEnv of ["Production", "PRODUCTION", " production "]) {
      expect(() => sessionSecret({ NODE_ENV: nodeEnv })).toThrow(/SESSION_SECRET/);
    }
  });
});
