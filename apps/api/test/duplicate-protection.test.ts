/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-029 (#30) — TC-16/TC-17/TC-18: duplicate-booking protection.
 * TC-16: concurrent Book calls (different keys, same order) create exactly
 *   one hold command and one BOOK_INITIATED event.
 * TC-17: idempotency + content hash — same key + same body replays, same
 *   key + changed body is 409 IDEMPOTENCY_CONFLICT, a second key on the
 *   same quote is 409 QUOTE_ALREADY_USED.
 * TC-18: command + event are written in the same transaction — a committed
 *   order always has its ORDER_CREATED event, a failed attempt leaves no
 *   orphan event, and event payloads carry no PII.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { payloadHash } from "../src/domain.js";
import { InMemoryStore } from "../src/store.js";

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
  sessionId: string;
  call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    Promise<{ status: number; body: any; headers: Headers }>;
}

async function newClient(): Promise<Client> {
  const res = await fetch(`${base}/api/v1/session`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0];
  const session = await res.json();
  expect(session.sessionId).toBeTruthy();
  expect(session.csrfToken).toBeTruthy();
  return {
    sessionId: session.sessionId,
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

async function searchAndQuote(client: Client) {
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults: 2, children: 1, infants: 1 }, scenario: "success",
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
  return { quote: quote.body };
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

async function createOrder(client: Client, key = "order-1") {
  const { quote } = await searchAndQuote(client);
  const created = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), {
    "Idempotency-Key": key,
  });
  expect(created.status).toBe(201);
  return { client, quote, order: created.body };
}

describe("TC-16 concurrent Book creates exactly one hold command", () => {
  it("5 parallel bookOrder calls with different keys -> 1 command, 1 BOOK_INITIATED event", async () => {
    const { client, order } = await createOrder(await newClient());
    const before = store.commandCount();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        store.bookOrder({
          orderId: order.orderId,
          sessionId: client.sessionId,
          commandId: `cmd-tc16-${i}-${order.orderId}`,
          clientRef: `ota-tc16-${i}-${order.orderId}`,
          idempotencyKey: `book-tc16-${i}`,
          payloadHash: payloadHash({ orderId: order.orderId, body: {} }),
        }),
      ),
    );
    for (const r of results) expect(r.status).toBe("PENDING");
    expect(store.commandCount()).toBe(before + 1);
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.map((e) => e.type)).toEqual(["ORDER_CREATED", "BOOK_INITIATED"]);
    expect(events[1].payload.commandId).toBeTruthy();
    expect(events[1].payload.clientRef).toBeTruthy();
  });

  it("parallel HTTP POST /book with different keys -> all 202 PENDING, still 1 command", async () => {
    const { client, order } = await createOrder(await newClient(), "order-2");
    const before = store.commandCount();
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        client.call("POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": `http-book-${i}` }),
      ),
    );
    for (const r of results) {
      expect(r.status).toBe(202);
      expect(r.body.status).toBe("PENDING");
    }
    expect(store.commandCount()).toBe(before + 1);
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "BOOK_INITIATED")).toHaveLength(1);
  });

  it("same-key book replay returns the same order without a second command or event", async () => {
    const { client, order } = await createOrder(await newClient(), "order-3");
    const first = await client.call("POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": "book-same" });
    expect(first.status).toBe(202);
    const before = store.commandCount();
    const replay = await client.call("POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": "book-same" });
    expect(replay.status).toBe(202);
    expect(replay.body.orderId).toBe(order.orderId);
    expect(store.commandCount()).toBe(before);
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "BOOK_INITIATED")).toHaveLength(1);
  });
});

describe("TC-17 idempotency key + content hash", () => {
  it("same key + same body replays the same order; same key + changed body is 409", async () => {
    const client = await newClient();
    const { quote } = await searchAndQuote(client);
    const body = orderBody(quote.quoteId);
    const first = await client.call("POST", "/api/v1/orders", body, { "Idempotency-Key": "idem-1" });
    expect(first.status).toBe(201);
    const replay = await client.call("POST", "/api/v1/orders", body, { "Idempotency-Key": "idem-1" });
    expect(replay.status).toBe(201);
    expect(replay.body.orderId).toBe(first.body.orderId);
    const changed = structuredClone(body);
    changed.passengers[0].firstName = "Van X";
    const conflict = await client.call("POST", "/api/v1/orders", changed, { "Idempotency-Key": "idem-1" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("a second key on the same quote is 409 QUOTE_ALREADY_USED", async () => {
    const client = await newClient();
    const { quote } = await searchAndQuote(client);
    const first = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), { "Idempotency-Key": "idem-2a" });
    expect(first.status).toBe(201);
    const second = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), { "Idempotency-Key": "idem-2b" });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("QUOTE_ALREADY_USED");
  });

  it("same book key + changed body is 409 IDEMPOTENCY_CONFLICT", async () => {
    const { client, order } = await createOrder(await newClient(), "order-4");
    const first = await client.call("POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": "book-idem" });
    expect(first.status).toBe(202);
    const conflict = await client.call("POST", `/api/v1/orders/${order.orderId}/book`, { note: "different" }, { "Idempotency-Key": "book-idem" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("payloadHash detects nested/array changes and ignores key order", () => {
    expect(payloadHash({ a: [1, { b: 2 }], c: 3 })).toBe(payloadHash({ c: 3, a: [1, { b: 2 }] }));
    expect(payloadHash({ a: [1, { b: 2 }] })).not.toBe(payloadHash({ a: [1, { b: 3 }] }));
    expect(payloadHash({ a: [1, 2] })).not.toBe(payloadHash({ a: [2, 1] }));
  });
});

describe("TC-18 command + event in the same transaction", () => {
  it("create writes ORDER_CREATED; book appends BOOK_INITIATED in seq order; payloads carry no PII", async () => {
    const { client, order, quote } = await createOrder(await newClient(), "order-5");
    let events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.map((e) => e.type)).toEqual(["ORDER_CREATED"]);
    expect(events[0].payload).toEqual({
      orderCode: order.orderCode,
      quoteId: quote.quoteId,
      totalPriceVnd: order.totalPriceVnd,
      serviceFeeVnd: order.serviceFeeVnd,
    });
    const booked = await client.call("POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": "book-5" });
    expect(booked.status).toBe(202);
    events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.map((e) => e.type)).toEqual(["ORDER_CREATED", "BOOK_INITIATED"]);
    expect(events[1].seq).toBeGreaterThan(events[0].seq);
    // No PII anywhere in the event log (names, email, phone, DOB).
    const dump = JSON.stringify(events);
    for (const secret of ["a@example.com", "0901234567", "1990-01-01", "Van A", "Thi B", "Nguyen Van A"]) {
      expect(dump).not.toContain(secret);
    }
  });

  it("re-book with a new key adds no event; failed attempts leave no orphan event", async () => {
    const { client, order, quote } = await createOrder(await newClient(), "order-6");
    await client.call("POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": "book-6a" });
    const rebook = await client.call("POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": "book-6b" });
    expect(rebook.status).toBe(202);
    let events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events).toHaveLength(2);
    // Failed create on the same quote (different key) -> 409, no new event.
    const failedCreate = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), { "Idempotency-Key": "order-6x" });
    expect(failedCreate.status).toBe(409);
    events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events).toHaveLength(2);
    // Failed book from another session -> 404, no new event.
    const mallory = await newClient();
    const failedBook = await mallory.call("POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": "book-6m" });
    expect(failedBook.status).toBe(404);
    events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events).toHaveLength(2);
    // Another session cannot read this order's events.
    expect(await store.listOrderEvents(order.orderId, mallory.sessionId)).toEqual([]);
  });
});
