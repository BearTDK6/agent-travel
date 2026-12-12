/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-030 (#31) — booking reconciliation (TC-19/TC-20/TC-21/TC-22 at the
 * API surface):
 * - a fresh order exposes pnr / bookedTotalPriceVnd / priceDeltaVnd as null
 * - GET /orders/:id/reconciliation returns [] for an unbooked order and
 *   404s for a wrong session / unknown order
 * - scenario "rejected" flows through search + quote like "success" (the
 *   worker is what rejects it at book time — covered by worker tests and
 *   the Postgres probe, not by the in-memory API)
 * The worker-side behaviour (PNR, confirmed total, delta, log rows,
 * rollback) is covered in apps/worker/test/worker.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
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

async function createOrder(client: Client, key = "order-1", scenario = "success") {
  const { quote } = await searchAndQuote(client, scenario);
  const created = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), {
    "Idempotency-Key": key,
  });
  expect(created.status).toBe(201);
  return { client, quote, order: created.body };
}

describe("OTA-030 reconciliation (TC-19/TC-20)", () => {
  it("fresh order: pnr / booked total / price delta are null until the worker books", async () => {
    const { client, order } = await createOrder(await newClient());
    expect(order.pnr).toBeNull();
    expect(order.bookedTotalPriceVnd).toBeNull();
    expect(order.priceDeltaVnd).toBeNull();
    expect(order.status).toBe("DRAFT");

    const again = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(again.status).toBe(200);
    expect(again.body.pnr).toBeNull();
    expect(again.body.bookedTotalPriceVnd).toBeNull();
    expect(again.body.priceDeltaVnd).toBeNull();
  });

  it("GET reconciliation: [] for an unbooked order, 404 for wrong session / unknown order", async () => {
    const { client, order } = await createOrder(await newClient(), "order-rec-1");
    const log = await client.call("GET", `/api/v1/orders/${order.orderId}/reconciliation`);
    expect(log.status).toBe(200);
    expect(log.body).toEqual({ orderId: order.orderId, entries: [] });

    const stranger = await newClient();
    const wrongSession = await stranger.call("GET", `/api/v1/orders/${order.orderId}/reconciliation`);
    expect(wrongSession.status).toBe(404);
    const unknown = await client.call("GET", "/api/v1/orders/00000000-0000-0000-0000-000000000000/reconciliation");
    expect(unknown.status).toBe(404);
  });

  it("scenario 'rejected' flows through search + quote like 'success' (worker rejects at book)", async () => {
    const { order } = await createOrder(await newClient(), "order-rec-2", "rejected");
    expect(order.status).toBe("DRAFT");
    expect(order.scenario).toBe("rejected");
    expect(order.pnr).toBeNull();
  });

  it("InMemoryStore.listReconciliation is [] (no worker in-memory)", async () => {
    expect(await store.listReconciliation("no-such-order", "no-such-session")).toEqual([]);
  });
});
