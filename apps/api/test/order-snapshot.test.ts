/* OTA-028 (TC-15): order price snapshot + PII encryption at rest +
 * one order per quote + browser price tampering is ineffective.
 * API-level tests run against InMemoryStore (no DB); the Pg at-rest
 * ciphertext check is a probe (docs/order-snapshot.md §TC-15), because
 * the in-memory store is ephemeral and keeps plaintext by design.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";
import {
  decryptPiiField,
  encryptPiiField,
  isEncryptedPii,
} from "../src/pii.js";

let server: Server;
let base: string;
let store: InMemoryStore;

beforeAll(async () => {
  store = new InMemoryStore();
  server = createApp(store).listen(0);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => server.close());

interface Client {
  cookie: string;
  csrfToken: string;
  call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    Promise<{ status: number; body: any; headers: Headers }>;
}

async function newClient(): Promise<Client> {
  const res = await fetch(`${base}/api/v1/session`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0];
  const session = await res.json();
  return {
    cookie,
    csrfToken: session.csrfToken,
    call: async (method, path, body, headers = {}) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie,
          ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
    },
  };
}

const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

async function searchAndQuote(client: Client, scenario = "success") {
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults: 2, children: 1, infants: 1 }, scenario,
  });
  expect(created.status).toBe(202);
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  expect(search.status).toBe(200);
  const offer = search.body.offers[0];
  const pkg = offer.farePackages[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId, packageId: pkg.packageId,
  });
  expect(quote.status).toBe(201);
  return { search: search.body, offer, pkg, quote: quote.body };
}

const orderBody = (quoteId: string) => ({
  quoteId,
  passengers: [
    { type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" },
    { type: "ADT", firstName: "Thi B", lastName: "Tran", dateOfBirth: "1992-02-02" },
    { type: "CHD", firstName: "Van C", lastName: "Nguyen", dateOfBirth: "2018-03-03" },
    { type: "INF", firstName: "Thi D", lastName: "Nguyen", dateOfBirth: "2025-04-04", associatedAdultIndex: 0 },
  ],
  contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
  acceptedTerms: true,
});

const TEST_KEY_B64 = Buffer.alloc(32, 7).toString("base64");
const OTHER_KEY_B64 = Buffer.alloc(32, 9).toString("base64");

describe("OTA-028 pii encryption (TC-15)", () => {
  const savedKey = process.env.PII_ENCRYPTION_KEY;
  beforeAll(() => { process.env.PII_ENCRYPTION_KEY = TEST_KEY_B64; });
  afterAll(() => {
    if (savedKey === undefined) delete process.env.PII_ENCRYPTION_KEY;
    else process.env.PII_ENCRYPTION_KEY = savedKey;
  });

  it("round-trips PII and never leaks plaintext in the ciphertext", () => {
    for (const plain of ["Nguyen Van A", "a@example.com", "0901234567", "1990-01-01"]) {
      const enc = encryptPiiField(plain);
      expect(isEncryptedPii(enc)).toBe(true);
      expect(enc).not.toContain(plain);
      expect(decryptPiiField(enc)).toBe(plain);
    }
  });

  it("same plaintext encrypts differently every time (random IV)", () => {
    expect(encryptPiiField("Nguyen Van A")).not.toBe(encryptPiiField("Nguyen Van A"));
  });

  it("tampered ciphertext and wrong key fail closed", () => {
    const enc = encryptPiiField("Nguyen Van A");
    const tampered = enc.slice(0, -2) + (enc.endsWith("A") ? "BB" : "AA");
    expect(() => decryptPiiField(tampered)).toThrow();
    process.env.PII_ENCRYPTION_KEY = OTHER_KEY_B64;
    expect(() => decryptPiiField(enc)).toThrow();
    process.env.PII_ENCRYPTION_KEY = TEST_KEY_B64;
  });

  it("plaintext at rest and empty values are rejected / pass through", () => {
    expect(() => decryptPiiField("Nguyen Van A")).toThrow(/not in enc:v1 format/);
    expect(encryptPiiField("")).toBe("");
    expect(decryptPiiField("")).toBe("");
  });

  it("a non-32-byte key is rejected", () => {
    process.env.PII_ENCRYPTION_KEY = Buffer.alloc(4).toString("base64");
    expect(() => encryptPiiField("x")).toThrow(/32 bytes/);
    process.env.PII_ENCRYPTION_KEY = TEST_KEY_B64;
  });
});

describe("OTA-028 order snapshot + tamper resistance (TC-15)", () => {
  it("stores a price snapshot frozen from the quote (versions + conditions)", async () => {
    const client = await newClient();
    const { pkg, quote } = await searchAndQuote(client);
    const created = await client.call(
      "POST", "/api/v1/orders", orderBody(quote.quoteId),
      { "Idempotency-Key": "tc15-snapshot-1" },
    );
    expect(created.status).toBe(201);
    const sessionId = client.cookie.split("=")[1].split(".")[0];
    const rec = await store.getOrder(created.body.orderId, sessionId);
    expect(rec).toBeTruthy();
    const snap = rec!.priceSnapshot;
    expect(snap.quoteId).toBe(quote.quoteId);
    expect(snap.offerId).toBe(quote.offer.offerId);
    expect(snap.packageId).toBe(pkg.packageId);
    expect(snap.fareGroup).toBe(pkg.fareGroup);
    expect(snap.totalPriceVnd).toBe(quote.totalPriceVnd);
    expect(snap.serviceFeeVnd).toBe(quote.serviceFeeVnd);
    expect(snap.priceBreakdown).toEqual(pkg.priceBreakdown);
    expect(snap.conditions).toEqual(pkg.conditions);
    expect(snap.baggageKg).toBe(pkg.baggageKg);
    // feeVersion captured at search time (SystemConfig v1 seed);
    // termsVersion from SystemConfig in force at order time.
    expect(snap.feeVersion).toBe(1);
    expect(snap.termsVersion).toBe("2026-12-10");
    expect(snap.acceptedAt).toBeTruthy();
    expect(rec!.totalPriceVnd).toBe(quote.totalPriceVnd);
  });

  it("snapshot is immutable: mutating the quote afterwards does not rewrite the order", async () => {
    const client = await newClient();
    const { quote } = await searchAndQuote(client);
    const created = await client.call(
      "POST", "/api/v1/orders", orderBody(quote.quoteId),
      { "Idempotency-Key": "tc15-immutable-1" },
    );
    expect(created.status).toBe(201);
    const sessionId = client.cookie.split("=")[1].split(".")[0];
    const rec = await store.getOrder(created.body.orderId, sessionId);
    expect(rec).toBeTruthy();
    const before = JSON.stringify(rec!.priceSnapshot);
    const storedQuote = await store.getQuote(quote.quoteId, sessionId);
    (storedQuote as any).offer.selectedPackage.priceBreakdown[0].unitPriceVnd = 1;
    (storedQuote as any).totalPriceVnd = 1;
    const reread = await store.getOrder(created.body.orderId, sessionId);
    expect(JSON.stringify(reread!.priceSnapshot)).toBe(before);
    expect(reread!.priceSnapshot.totalPriceVnd).toBe(quote.totalPriceVnd);
  });

  it("a client-sent totalPriceVnd is ignored; a wrong expectedTotal is 422", async () => {
    const client = await newClient();
    const { quote } = await searchAndQuote(client);
    const tampered = await client.call(
      "POST", "/api/v1/orders",
      { ...orderBody(quote.quoteId), totalPriceVnd: 1, priceSnapshot: { totalPriceVnd: 1 } },
      { "Idempotency-Key": "tc15-tamper-1" },
    );
    expect(tampered.status).toBe(201);
    expect(tampered.body.totalPriceVnd).toBe(quote.totalPriceVnd);
    const wrongExpected = await client.call(
      "POST", "/api/v1/orders",
      { ...orderBody(quote.quoteId), expectedTotalPriceVnd: quote.totalPriceVnd - 1000 },
      { "Idempotency-Key": "tc15-tamper-2" },
    );
    expect(wrongExpected.status).toBe(422);
    expect(wrongExpected.body.code).toBe("TOTAL_MISMATCH");
  });

  it("one order per quote: second order with a different key is 409; same key replays", async () => {
    const client = await newClient();
    const { quote } = await searchAndQuote(client);
    const first = await client.call(
      "POST", "/api/v1/orders", orderBody(quote.quoteId),
      { "Idempotency-Key": "tc15-one-1" },
    );
    expect(first.status).toBe(201);
    const second = await client.call(
      "POST", "/api/v1/orders", orderBody(quote.quoteId),
      { "Idempotency-Key": "tc15-one-2" },
    );
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("QUOTE_ALREADY_USED");
    const replay = await client.call(
      "POST", "/api/v1/orders", orderBody(quote.quoteId),
      { "Idempotency-Key": "tc15-one-1" },
    );
    expect(replay.status).toBe(201);
    expect(replay.body.orderId).toBe(first.body.orderId);
    const conflictBody = orderBody(quote.quoteId);
    conflictBody.passengers[0].firstName = "Khac";
    const conflict = await client.call(
      "POST", "/api/v1/orders", conflictBody,
      { "Idempotency-Key": "tc15-one-1" },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("price-change quote accepted first: snapshot keeps the changed total", async () => {
    const client = await newClient();
    const { quote } = await searchAndQuote(client, "price-change");
    expect(quote.status).toBe("PRICE_CHANGED");
    const accepted = await client.call("POST", `/api/v1/flight-quotes/${quote.quoteId}/accept`);
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe("ACTIVE");
    const created = await client.call(
      "POST", "/api/v1/orders",
      { ...orderBody(quote.quoteId), expectedTotalPriceVnd: accepted.body.totalPriceVnd },
      { "Idempotency-Key": "tc15-pricechange-1" },
    );
    expect(created.status).toBe(201);
    const sessionId = client.cookie.split("=")[1].split(".")[0];
    const rec = await store.getOrder(created.body.orderId, sessionId);
    expect(rec!.priceSnapshot.totalPriceVnd).toBe(accepted.body.totalPriceVnd);
    expect(rec!.priceSnapshot.totalPriceVnd).toBeGreaterThan(quote.previousTotalPriceVnd ?? 0);
  });
});
