/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-068 (#69): data & security review evidence — key handling,
 * log redaction, TTL expiry and operation permissions. All data is
 * fake; no real secret/PII/PNR/OTP anywhere in this file.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";
import { assertPiiKeyConfigured, decryptPiiField, encryptPiiField } from "../src/pii.js";
import { redactForLog, redactText, REDACTED } from "../src/observability.js";
import { hashLookupGrant, hashLookupOtp } from "../src/order-lookup.js";

const FAKE_KEY_B64 = Buffer.alloc(32, 7).toString("base64");

describe("PII key handling (OTA-068)", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ["NODE_ENV", "PII_ENCRYPTION_KEY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.restoreAllMocks();
  });

  it("production without PII_ENCRYPTION_KEY fails closed (no public dev key)", () => {
    process.env.NODE_ENV = "production";
    delete process.env.PII_ENCRYPTION_KEY;
    expect(() => assertPiiKeyConfigured()).toThrow(/PII_ENCRYPTION_KEY/);
    expect(() => encryptPiiField("fake-passenger")).toThrow(/PII_ENCRYPTION_KEY/);
    process.env.PII_ENCRYPTION_KEY = "   ";
    expect(() => assertPiiKeyConfigured()).toThrow(/PII_ENCRYPTION_KEY/);
  });

  it("production with a valid key encrypts/decrypts; wrong key fails closed", () => {
    process.env.NODE_ENV = "production";
    process.env.PII_ENCRYPTION_KEY = FAKE_KEY_B64;
    const cipher = encryptPiiField("fake-passenger");
    expect(cipher.startsWith("enc:v1:")).toBe(true);
    expect(cipher).not.toContain("fake-passenger");
    expect(decryptPiiField(cipher)).toBe("fake-passenger");
    process.env.PII_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    expect(() => decryptPiiField(cipher)).toThrow();
  });

  it("an invalid key keeps failing — the cache must not resurrect the old key", () => {
    delete process.env.NODE_ENV;
    process.env.PII_ENCRYPTION_KEY = FAKE_KEY_B64;
    expect(encryptPiiField("fake")).toContain("enc:v1:");
    process.env.PII_ENCRYPTION_KEY = Buffer.alloc(4).toString("base64");
    expect(() => encryptPiiField("fake")).toThrow(/32 bytes/);
    // Second call with the same invalid value must throw again, not
    // silently reuse the previously cached valid key.
    expect(() => encryptPiiField("fake")).toThrow(/32 bytes/);
  });

  it("non-production keeps the documented dev fallback (demo only)", () => {
    delete process.env.NODE_ENV;
    delete process.env.PII_ENCRYPTION_KEY;
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(() => assertPiiKeyConfigured()).not.toThrow();
    expect(decryptPiiField(encryptPiiField("fake"))).toBe("fake");
  });
});

describe("log redaction hardening (OTA-068)", () => {
  it("redacts compound sensitive keys, not only exact denylist names", () => {
    const out = redactForLog({
      supportToken: "fake-support-token",
      accessToken: "fake-access",
      clientSecret: "fake-secret",
      api_key: "fake-api-key",
      contactEmail: "khach@example.com",
      customerPhone: "0901234567",
      otpCode: "123456",
      destination: "khach@example.com",
      grant: "fake-grant",
      cookie: "ota_session=fake",
      brandName: "Muse Travel",
      route: "HAN-SGN",
    }) as any;
    for (const k of [
      "supportToken", "accessToken", "clientSecret", "api_key", "contactEmail",
      "customerPhone", "otpCode", "destination", "grant", "cookie",
    ]) {
      expect(out[k], k).toBe(REDACTED);
    }
    expect(out.brandName).toBe("Muse Travel");
    expect(out.route).toBe("HAN-SGN");
  });

  it("redacts sensitive values hiding under innocuous keys / in free text", () => {
    const out = redactForLog({
      detail: "failed for khach@example.com",
      note: "Bearer fake-bearer-token-value",
    }) as any;
    expect(out.detail).not.toContain("khach@example.com");
    expect(out.note).not.toContain("fake-bearer-token-value");

    expect(redactText("otp=123456 for challenge")).not.toContain("123456");
    expect(redactText("card 4111 1111 1111 1111 declined")).not.toContain("4111");
    expect(redactText("call +84 901 234 567")).not.toContain("901");
    expect(redactText("stored enc:v1:Zm9vYmFyYmF6cXV4")).not.toContain("Zm9v");
    expect(redactText("link /api/v1/itinerary/v1.abc.def.123.sig")).not.toContain("v1.abc");
    expect(redactText("connect mongodb://ota:fake-pass@mongo:27017/db failed"))
      .not.toContain("fake-pass");
    expect(redactText("plain message, no PII")).toBe("plain message, no PII");
  });

  it("QA #129: compound keys beyond the first pass stay redacted", () => {
    const out = redactForLog({
      secretKey: "fake-secret-key",
      accessKey: "fake-access-key",
      encryptionKey: "fake-encryption-key",
      passwordHash: "fake-hash",
      verificationCode: "654321",
      cvvCode: "987",
      pinCode: "1357",
      passengerName: "Fake Passenger",
      customerName: "Fake Customer",
      holderName: "Fake Holder",
      dobValue: "1990-01-01",
      birthDateValue: "1990-01-01",
      authHeader: "fake-raw-token",
      sessionCookie: "fake-cookie",
      refreshTokenValue: "fake-refresh",
      privateKeyPem: "fake-pem",
      brandName: "Muse Travel",
      fileName: "report.pdf",
    }) as any;
    for (const k of [
      "secretKey", "accessKey", "encryptionKey", "passwordHash",
      "verificationCode", "cvvCode", "pinCode", "passengerName",
      "customerName", "holderName", "dobValue", "birthDateValue",
      "authHeader", "sessionCookie", "refreshTokenValue", "privateKeyPem",
    ]) {
      expect(out[k], k).toBe(REDACTED);
    }
    expect(out.brandName).toBe("Muse Travel");
    expect(out.fileName).toBe("report.pdf");
    // Labelled codes without a separator, and pin/secretKey labels.
    expect(redactText("OTP 654321 sent")).not.toContain("654321");
    expect(redactText("verification code 654321")).not.toContain("654321");
    expect(redactText("pin=1357")).not.toContain("1357");
    expect(redactText("secretKey=fake-secret-key")).not.toContain("fake-secret-key");
    expect(redactText("OTP sent to customer")).toBe("OTP sent to customer");
  });
});

describe("lookup OTP/grant TTL + in-memory deletion (OTA-068)", () => {
  const now = new Date("2026-12-12T10:00:00.000Z");
  const iso = (ms: number) => new Date(now.getTime() + ms).toISOString();

  async function seedChallenge(store: InMemoryStore, expiresAt: string) {
    await store.createLookupChallenge(
      {
        challengeId: "ch-1", orderId: "order-1", sessionId: "sess-1",
        requestKeyHash: "rk", contactHash: "ch",
        otpHash: hashLookupOtp("ch-1", "123456"),
        attempts: 0, expiresAt, consumedAt: null, createdAt: iso(-60_000),
      },
      { channel: "email", destination: "khach@example.com", otp: "123456" },
    );
  }

  it("expired OTP challenge never verifies; expired grant never reads", async () => {
    const store = new InMemoryStore();
    await seedChallenge(store, iso(-1_000));
    const verified = await store.verifyLookupChallenge({
      challengeId: "ch-1", sessionId: "sess-1",
      otpHash: hashLookupOtp("ch-1", "123456"), nowIso: iso(0),
      maxAttempts: 5, grantHash: hashLookupGrant("fake-grant"),
      grantExpiresAt: iso(15 * 60_000),
    });
    expect(verified).toBeNull();

    const store2 = new InMemoryStore();
    await seedChallenge(store2, iso(5 * 60_000));
    const ok = await store2.verifyLookupChallenge({
      challengeId: "ch-1", sessionId: "sess-1",
      otpHash: hashLookupOtp("ch-1", "123456"), nowIso: iso(0),
      maxAttempts: 5, grantHash: hashLookupGrant("fake-grant"),
      grantExpiresAt: iso(15 * 60_000),
    });
    expect(ok).toEqual({ orderId: "order-1" });
    // Grant past its TTL (and wrong session) reads nothing.
    expect(await store2.getOrderByLookupGrant(
      hashLookupGrant("fake-grant"), "sess-1", iso(15 * 60_000 + 1),
    )).toBeNull();
    expect(await store2.getOrderByLookupGrant(
      hashLookupGrant("fake-grant"), "other-session", iso(0),
    )).toBeNull();
  });

  it("expired in-memory OTP deliveries are pruned, not kept in plaintext", async () => {
    const store = new InMemoryStore();
    await seedChallenge(store, new Date(Date.now() - 1_000).toISOString());
    expect(store.lookupOutboxCount()).toBe(1);
    // A later challenge creation opportunistically purges expired
    // deliveries (plaintext OTP + destination) from memory.
    await store.createLookupChallenge(
      {
        challengeId: "ch-2", orderId: null, sessionId: "sess-1",
        requestKeyHash: "rk2", contactHash: "ch2", otpHash: "x",
        attempts: 0, expiresAt: new Date(Date.now() + 60_000).toISOString(),
        consumedAt: null, createdAt: new Date().toISOString(),
      },
      null,
    );
    expect(store.lookupOutboxCount()).toBe(0);
  });
});

describe("operation permissions (OTA-068): 503/401/403 + role scope", () => {
  const LEAD = "fake-lead-token-0000000001";
  const AGENT1 = "fake-agent1-token-00000001";
  const AGENT2 = "fake-agent2-token-00000001";
  let server: Server;
  let base: string;
  let savedStaff: string | undefined;
  let orderId: string;

  beforeAll(async () => {
    savedStaff = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF =
      `lead1:support_lead:${LEAD},agent1:support:${AGENT1},agent2:support:${AGENT2}`;
    server = createApp(new InMemoryStore()).listen(0);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;

    const sessionRes = await fetch(`${base}/api/v1/session`);
    const cookie = (sessionRes.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await sessionRes.json();
    const call = async (method: string, path: string, body?: unknown,
      headers: Record<string, string> = {}) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie,
          ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const future = new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);
    const created = await call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: future,
      passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
    });
    const search = await call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
    const offer = search.body.offers[0];
    const quote = await call("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId, offerId: offer.offerId,
      packageId: offer.farePackages[0].packageId,
    });
    const order = await call("POST", "/api/v1/orders", {
      quoteId: quote.body.quoteId,
      passengers: [{ type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" }],
      contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
      acceptedTerms: true,
    }, { "Idempotency-Key": "ota068-order-1" });
    expect(order.status).toBe(201);
    orderId = order.body.orderId;
  });
  afterAll(() => {
    server.close();
    if (savedStaff === undefined) delete process.env.SUPPORT_STAFF;
    else process.env.SUPPORT_STAFF = savedStaff;
  });

  const support = async (method: string, path: string, token?: string, body?: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  it("unconfigured support -> 503; missing/wrong token -> 401", async () => {
    delete process.env.SUPPORT_STAFF;
    expect((await support("GET", "/api/v1/support/orders?status=DRAFT", LEAD)).status).toBe(503);
    process.env.SUPPORT_STAFF =
      `lead1:support_lead:${LEAD},agent1:support:${AGENT1},agent2:support:${AGENT2}`;
    expect((await support("GET", "/api/v1/support/orders?status=DRAFT")).status).toBe(401);
    expect((await support("GET", "/api/v1/support/orders?status=DRAFT", "wrong-token-000000000")).status).toBe(401);
    expect((await support("GET", "/api/v1/support/orders?status=DRAFT", AGENT1)).status).toBe(200);
  });

  it("assignee scope: other support gets 403 on write, lead may act", async () => {
    expect((await support("POST", `/api/v1/support/orders/${orderId}/claim`, AGENT1, {})).status)
      .toBe(200);
    const denied = await support(
      "POST", `/api/v1/support/orders/${orderId}/notes`, AGENT2, { body: "fake note" });
    expect(denied.status).toBe(403);
    const leadNote = await support(
      "POST", `/api/v1/support/orders/${orderId}/notes`, LEAD, { body: "fake lead note" });
    expect(leadNote.status).toBe(201);
  });

  it("guest writes need signed session + CSRF (403 otherwise)", async () => {
    const noCookie = await fetch(`${base}/api/v1/flight-searches`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    expect(noCookie.status).toBe(403);
    const tampered = await fetch(`${base}/api/v1/flight-searches`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "ota_session=planted-session-id.forged",
        "x-csrf-token": "forged",
      },
      body: "{}",
    });
    expect(tampered.status).toBe(403);
  });
});
