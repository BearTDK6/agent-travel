/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-031 (TC-25): POST /api/v1/orders/:orderId/retrieve — queue a
 * re-read of the order from the provider. The in-memory store has no
 * worker, so requests stay PENDING here; the worker apply (version
 * guard, stale skip, UNKNOWN -> HELD) is covered in worker.test.ts
 * and by the live Postgres probe. These tests cover the API contract:
 * ownership (wrong session 404), DRAFT 409, queueing + idempotency,
 * and the new order-view sync fields.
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

async function makeOrder(client: Client, scenario = "success") {
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults: 1, children: 0, infants: 0 }, scenario,
  });
  expect(created.status).toBe(202);
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const pkg = offer.farePackages[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId, packageId: pkg.packageId,
  });
  expect(quote.status).toBe(201);
  const order = await client.call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId,
    passengers: [{ type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" }],
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    acceptedTerms: true,
  }, { "Idempotency-Key": `qa031-order-${Math.random()}` });
  expect(order.status).toBe(201);
  return order.body;
}

async function bookOrder(client: Client, orderId: string) {
  const booked = await client.call(
    "POST", `/api/v1/orders/${orderId}/book`, {},
    { "Idempotency-Key": `qa031-book-${Math.random()}` },
  );
  expect(booked.status).toBe(202);
  expect(booked.body.status).toBe("PENDING");
  return booked.body;
}

describe("OTA-031 retrieve endpoint (TC-25)", () => {
  it("GET order exposes the versioned sync state: 0 / null before any retrieve", async () => {
    const client = await newClient();
    const order = await makeOrder(client);
    const got = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(got.status).toBe(200);
    // OTA-031: stored data vs source sync — never synced yet.
    expect(got.body.retrieveVersion).toBe(0);
    expect(got.body.lastRetrievedAt).toBeNull();
  });

  it("DRAFT order has no provider booking to read back -> 409 NOT_BOOKED", async () => {
    const client = await newClient();
    const order = await makeOrder(client);
    const res = await client.call("POST", `/api/v1/orders/${order.orderId}/retrieve`, {});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("NOT_BOOKED");
  });

  it("booked order queues a retrieve (202) and a second call returns the same pending request", async () => {
    const client = await newClient();
    const order = await makeOrder(client);
    await bookOrder(client, order.orderId);
    const first = await client.call("POST", `/api/v1/orders/${order.orderId}/retrieve`, {});
    expect(first.status).toBe(202);
    expect(first.body.retrieveId).toBeTruthy();
    expect(first.body.orderId).toBe(order.orderId);
    expect(first.body.status).toBe("PENDING");
    // Idempotent per order: one PENDING request, not two.
    const second = await client.call("POST", `/api/v1/orders/${order.orderId}/retrieve`, {});
    expect(second.status).toBe(202);
    expect(second.body.retrieveId).toBe(first.body.retrieveId);
  });

  it("wrong session cannot queue a retrieve for someone else's order -> 404", async () => {
    const owner = await newClient();
    const stranger = await newClient();
    const order = await makeOrder(owner);
    await bookOrder(owner, order.orderId);
    const res = await stranger.call("POST", `/api/v1/orders/${order.orderId}/retrieve`, {});
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
  });

  it("unknown order -> 404", async () => {
    const client = await newClient();
    const res = await client.call("POST", "/api/v1/orders/00000000-0000-0000-0000-000000000000/retrieve", {});
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
  });
});
