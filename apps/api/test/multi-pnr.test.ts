/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-043 (#44): multi-PNR / partial / schedule-change presentation.
 * The worker owns the state transitions (apps/worker tests); here we
 * pin what the API shows: legs on the order, paymentBlocked, payBy
 * null while blocked, and the support next-step wording.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { orderPresentation } from "../src/domain.js";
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

async function newClient() {
  const res = await fetch(`${base}/api/v1/session`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await res.json();
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json", cookie,
        ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  return { call, sessionId: cookie.split("=")[1].split(".")[0] };
}

const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

async function createOrder(scenario: string) {
  const client = await newClient();
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults: 1, children: 0, infants: 0 }, scenario,
  });
  expect(created.status).toBe(202);
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  expect(quote.status).toBe(201);
  const order = await client.call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId,
    passengers: [{ type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" }],
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    acceptedTerms: true,
  }, { "Idempotency-Key": `multi-pnr-${scenario}-${Math.random()}` });
  expect(order.status).toBe(201);
  return { client, order: order.body };
}

describe("orderPresentation (OTA-043)", () => {
  it("PARTIAL: contact support, no payment action", () => {
    const p = orderPresentation("PARTIAL");
    expect(p.actions).toEqual(["CONTACT_SUPPORT"]);
    expect(p.nextStep).toContain("chưa thanh toán");
  });
  it("HELD + scheduleChanged overrides the payable wording", () => {
    expect(orderPresentation("HELD").actions).toEqual([]);
    const p = orderPresentation("HELD", { scheduleChanged: true });
    expect(p.actions).toEqual(["CONTACT_SUPPORT"]);
    expect(p.nextStep).toContain("thay đổi giờ khởi hành");
  });
});

describe("order view legs (OTA-043)", () => {
  it("new order: one PENDING outbound leg, payment not blocked", async () => {
    const { order } = await createOrder("partial-return-failed");
    expect(order.scenario).toBe("partial-return-failed");
    expect(order.paymentBlocked).toBe(false);
    expect(order.scheduleChanged).toBe(false);
    expect(order.priceMismatch).toBe(false);
    expect(order.legs).toEqual([{
      direction: "outbound", status: "PENDING", pnr: null, passengerCount: 1,
      holdCode: null,
      totalPriceVnd: order.totalPriceVnd - order.serviceFeeVnd,
      holdUntil: null, payBy: null,
      departureAt: order.offer.departureAt, previousDepartureAt: null,
      scheduleChanged: false, reason: null,
    }]);
    expect(order.retrieveComparison).toBeNull();
  });

  it("PARTIAL order: legs shown, paymentBlocked, payBy null (no holdUntil fallback)", async () => {
    const { client, order } = await createOrder("partial-return-failed");
    const record = await store.getOrder(order.orderId, client.sessionId);
    expect(record).not.toBeNull();
    // Simulate the worker's partial outcome on the stored record.
    record!.status = "PARTIAL";
    record!.holdUntil = new Date(Date.now() + 3600_000).toISOString();
    record!.payBy = null;
    record!.legs = [
      { direction: "outbound", status: "HELD", pnr: "ABC234", passengerCount: 1,
        departureAt: order.offer.departureAt, previousDepartureAt: null,
        scheduleChanged: false, reason: null },
      { direction: "return", status: "REJECTED", pnr: null, passengerCount: 1,
        departureAt: null, previousDepartureAt: null,
        scheduleChanged: false, reason: "RETURN_SOLD_OUT" },
    ];
    const view = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(view.status).toBe(200);
    expect(view.body.status).toBe("PARTIAL");
    expect(view.body.paymentBlocked).toBe(true);
    expect(view.body.payBy).toBeNull();
    expect(view.body.actions).toEqual(["CONTACT_SUPPORT"]);
    expect(view.body.legs.map((l: any) => `${l.direction}:${l.status}`))
      .toEqual(["outbound:HELD", "return:REJECTED"]);
  });

  it("HELD + schedule change: paymentBlocked, payBy null, support action", async () => {
    const { client, order } = await createOrder("schedule-changed");
    const record = await store.getOrder(order.orderId, client.sessionId);
    record!.status = "HELD";
    record!.holdUntil = new Date(Date.now() + 3600_000).toISOString();
    record!.payBy = record!.holdUntil;
    record!.scheduleChangedAt = new Date().toISOString();
    record!.legs = [{
      direction: "outbound", status: "HELD", pnr: "ABC234", passengerCount: 1,
      departureAt: order.offer.departureAt, previousDepartureAt: order.offer.departureAt,
      scheduleChanged: true, reason: null,
    }];
    const view = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(view.body.scheduleChanged).toBe(true);
    expect(view.body.paymentBlocked).toBe(true);
    expect(view.body.payBy).toBeNull();
    expect(view.body.actions).toEqual(["CONTACT_SUPPORT"]);
  });
});

describe("OTA-044 post-hold price mismatch presentation", () => {
  it("HELD + priceMismatch overrides the payable wording", () => {
    const p = orderPresentation("HELD", { priceMismatch: true });
    expect(p.actions).toEqual(["CONTACT_SUPPORT"]);
    expect(p.nextStep).toContain("chưa thanh toán");
    expect(p.nextStep).toContain("khác với tổng tiền bạn đã đồng ý");
  });

  it("HELD + price mismatch: priceMismatch, paymentBlocked, payBy null", async () => {
    const { client, order } = await createOrder("success");
    const record = await store.getOrder(order.orderId, client.sessionId);
    // Simulate the worker's OTA-044 outcome on the stored record.
    record!.status = "HELD";
    record!.holdUntil = new Date(Date.now() + 3600_000).toISOString();
    record!.payBy = null;
    record!.priceDeltaVnd = 116_000;
    record!.priceMismatchAt = new Date().toISOString();
    record!.supportEscalatedAt = record!.priceMismatchAt;
    const view = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(view.status).toBe(200);
    expect(view.body.priceMismatch).toBe(true);
    expect(view.body.paymentBlocked).toBe(true);
    expect(view.body.payBy).toBeNull();
    expect(view.body.actions).toEqual(["CONTACT_SUPPORT"]);
    expect(view.body.nextStep).toContain("chưa thanh toán");
  });
});
