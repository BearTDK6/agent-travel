/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-004 (#5) acceptance: the built API controller receives a nested
 * DTO, validates it (including the nested levels), writes to the store
 * and returns a traceId on every error. Express route handlers in
 * app.ts are the controllers; DTO types come from @ota/contracts, the
 * module shared with the worker and the web app (see
 * docs/api-worker-architecture.md). All data here is fake.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp(new InMemoryStore()).listen(0);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => server.close());

interface Client {
  cookie: string;
  csrfToken: string;
  sessionId: string;
}

async function newClient(): Promise<Client> {
  const res = await fetch(`${base}/api/v1/session`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await res.json();
  return { cookie, csrfToken: session.csrfToken, sessionId: session.sessionId };
}

async function call(
  client: Client,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      cookie: client.cookie,
      ...(method === "POST" ? { "x-csrf-token": client.csrfToken } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
}

const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);
const dobYearsAgo = (years: number) => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().slice(0, 10);
};

async function quoteFor(client: Client): Promise<string> {
  const created = await call(client, "POST", "/api/v1/flight-searches", {
    origin: "HAN",
    destination: "SGN",
    departureDate: futureDate(),
    passengers: { adults: 1, children: 1, infants: 1 },
    scenario: "success",
  });
  expect(created.status).toBe(202);
  const search = await call(client, "GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const quote = await call(client, "POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId,
    offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  expect(quote.status).toBe(201);
  return quote.body.quoteId;
}

const nestedOrderBody = (quoteId: string) => ({
  quoteId,
  passengers: [
    { type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: dobYearsAgo(30) },
    { type: "CHD", firstName: "Van C", lastName: "Nguyen", dateOfBirth: dobYearsAgo(5) },
    {
      type: "INF",
      firstName: "Thi D",
      lastName: "Nguyen",
      dateOfBirth: dobYearsAgo(1),
      associatedAdultIndex: 0,
    },
  ],
  contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
  acceptedTerms: true,
});

function expectTraceableError(res: { body: any; headers: Headers }, code: string) {
  expect(res.body.code).toBe(code);
  expect(typeof res.body.message).toBe("string");
  expect(res.body.traceId).toBeTruthy();
  // The traceId in the body is the same id the access log carries.
  expect(res.headers.get("x-trace-id")).toBe(res.body.traceId);
  expect(res.body).toHaveProperty("action");
  expect(res.body).toHaveProperty("retryable");
}

describe("OTA-004 controller: nested DTO, validation, store write, traceId", () => {
  it("accepts a valid nested DTO, writes the order and reads it back", async () => {
    const client = await newClient();
    const quoteId = await quoteFor(client);
    const created = await call(client, "POST", "/api/v1/orders", nestedOrderBody(quoteId), {
      "Idempotency-Key": "ota004-valid-1",
    });
    expect(created.status).toBe(201);
    expect(created.body.orderId).toBeTruthy();
    expect(created.body.passengers).toHaveLength(3);
    expect(created.body.contact.email).toBe("a@example.com");

    // The write landed in the store: a fresh read returns the same order.
    const read = await call(client, "GET", `/api/v1/orders/${created.body.orderId}`);
    expect(read.status).toBe(200);
    expect(read.body.orderId).toBe(created.body.orderId);
    expect(read.body.passengers.map((p: any) => p.type)).toEqual(["ADT", "CHD", "INF"]);
  });

  it("rejects nested DTO defects with 400 + traceId and writes nothing", async () => {
    const client = await newClient();
    const quoteId = await quoteFor(client);
    const defects: Array<[string, (b: any) => void]> = [
      ["passenger is not an object", (b) => { b.passengers[0] = "Nguyen Van A"; }],
      ["passenger type outside ADT/CHD/INF", (b) => { b.passengers[0].type = "ADULT"; }],
      ["passenger dateOfBirth wrong type", (b) => { b.passengers[1].dateOfBirth = 20200101; }],
      ["infant without linked adult", (b) => { delete b.passengers[2].associatedAdultIndex; }],
      ["contact email malformed", (b) => { b.contact.email = "not-an-email"; }],
      ["contact phone wrong type", (b) => { b.contact.phone = 901234567; }],
      ["passengers not an array", (b) => { b.passengers = { type: "ADT" }; }],
    ];
    for (const [label, mutate] of defects) {
      const body: any = nestedOrderBody(quoteId);
      mutate(body);
      const res = await call(client, "POST", "/api/v1/orders", body, {
        "Idempotency-Key": `ota004-defect-${label}`,
      });
      expect(res.status, label).toBe(400);
      expectTraceableError(res, "VALIDATION_ERROR");
    }
    // Nothing was written under any defect key: the same quote still
    // accepts a valid order afterwards.
    const created = await call(client, "POST", "/api/v1/orders", nestedOrderBody(quoteId), {
      "Idempotency-Key": "ota004-after-defects",
    });
    expect(created.status).toBe(201);
  });

  it("central error handling: malformed JSON and unknown route carry traceId", async () => {
    const client = await newClient();
    const malformed = await fetch(`${base}/api/v1/orders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: client.cookie,
        "x-csrf-token": client.csrfToken,
      },
      body: "{not json",
    });
    expect(malformed.status).toBe(400);
    expectTraceableError(
      { body: await malformed.json(), headers: malformed.headers },
      "VALIDATION_ERROR",
    );

    const missing = await call(client, "GET", "/api/v1/khong-ton-tai");
    expect(missing.status).toBe(404);
    expectTraceableError(missing, "NOT_FOUND");
  });
});
