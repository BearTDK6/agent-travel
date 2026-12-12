/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-058 (#59): customer payment-status read + OTP lookup summary.
 *
 * GET /api/v1/orders/:orderId/payment-status is session-scoped
 * (wrong session 404, nothing leaked), needs NO gateway mode (it
 * only reports recorded results), answers status null before any
 * transaction exists, derives EXPIRED for an OPEN transaction past
 * its expiry without writing, and never carries redirectUrl /
 * gatewayTransactionId / paymentTransactionId. The OTP lookup view
 * carries the same minimised summary, read-only. Fake gateway and
 * fake data only — no real money anywhere here.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { signPaymentIpn, type PaymentIpnSignedPayload } from "../src/payment-gateway.js";
import { InMemoryStore } from "../src/store.js";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";

const MIN = 60_000;
const MERCHANT = "fake-merchant-058";
const SECRET = "fake-ipn-secret-058-test-only";

const servers: Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

const sent: { challengeId: string; otp: string }[] = [];

async function start(store: InMemoryStore, options?: Parameters<typeof createApp>[2]) {
  const server = createApp(store, undefined, {
    otpSender: { async send(input) { sent.push(input); } },
    ...options,
  }).listen(0);
  servers.push(server);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;
  const newClient = async () => {
    const res = await fetch(`${base}/api/v1/session`);
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await res.json();
    const call = async (
      method: string, path: string, body?: unknown,
      headers: Record<string, string> = {},
    ) => {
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
  };
  const ipn = async (body: unknown) => {
    const r = await fetch(`${base}/api/v1/payment-gateway/ipn`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  return { base, newClient, ipn };
}

const futureDate = () =>
  new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

/** HELD order through the real HTTP flow (worker outcome simulated). */
async function heldOrder(
  store: InMemoryStore,
  ctx: Awaited<ReturnType<typeof start>>,
  deadlineMsFromNow = 60 * MIN,
) {
  const client = await ctx.newClient();
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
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
  }, { "Idempotency-Key": `ota058-${Math.random()}` });
  expect(order.status).toBe(201);
  const record = await store.getOrder(order.body.orderId, client.sessionId);
  expect(record).not.toBeNull();
  record!.status = "HELD";
  record!.holdUntil = new Date(Date.now() + deadlineMsFromNow).toISOString();
  record!.payBy = record!.holdUntil;
  return { client, order: order.body, record: record! };
}

const statusPath = (orderId: string) => `/api/v1/orders/${orderId}/payment-status`;
const payPath = (orderId: string) => `/api/v1/orders/${orderId}/payment-transactions`;
const STATUS_KEYS = ["amountVnd", "currency", "expiresAt", "resultAt", "serverTime", "status"];

let gatewayRefSeq = 0;
function signedIpn(
  tx: { paymentTransactionId: string; amountVnd: number },
  overrides: Partial<PaymentIpnSignedPayload> = {},
) {
  const payload: PaymentIpnSignedPayload = {
    merchantId: MERCHANT,
    paymentTransactionId: tx.paymentTransactionId,
    gatewayTransactionId: `fake-gw-058-${++gatewayRefSeq}`,
    amountVnd: tx.amountVnd,
    currency: "VND",
    status: "PAID",
    ...overrides,
  };
  return { ...payload, signature: signPaymentIpn(payload, SECRET) };
}

/** OTP lookup view for an order (different device/session). */
async function lookupView(
  ctx: Awaited<ReturnType<typeof start>>, orderCode: string,
) {
  const device = await ctx.newClient();
  const challenge = await device.call("POST", "/api/v1/order-lookup/challenges", {
    code: orderCode, contact: "a@example.com",
  });
  expect(challenge.status).toBe(202);
  const verified = await device.call("POST", "/api/v1/order-lookup/verify", {
    challengeId: challenge.body.challengeId, otp: sent[sent.length - 1].otp,
  });
  expect(verified.status).toBe(200);
  const view = await device.call("GET", "/api/v1/order-lookup/order", undefined, {
    "x-lookup-grant": verified.body.grant,
  });
  expect(view.status).toBe(200);
  return view.body;
}

describe("payment-status read, gateway disabled (OTA-058)", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    ctx = await start(store, { paymentGatewayMode: "disabled" });
  });

  it("no transaction yet: status null, minimised keys, serverTime present", async () => {
    const { client, order } = await heldOrder(store, ctx);
    const res = await client.call("GET", statusPath(order.orderId));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(STATUS_KEYS);
    expect(res.body.status).toBeNull();
    expect(res.body.amountVnd).toBeNull();
    expect(res.body.currency).toBeNull();
    expect(res.body.expiresAt).toBeNull();
    expect(res.body.resultAt).toBeNull();
    expect(Math.abs(new Date(res.body.serverTime).getTime() - Date.now()))
      .toBeLessThan(10_000);
  });

  it("wrong session and unknown order both 404, nothing leaked", async () => {
    const { order } = await heldOrder(store, ctx);
    const stranger = await ctx.newClient();
    const wrong = await stranger.call("GET", statusPath(order.orderId));
    expect(wrong.status).toBe(404);
    expect(wrong.body.code).toBe("NOT_FOUND");
    const unknown = await stranger.call(
      "GET", statusPath("00000000-0000-4000-8000-000000000000"));
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe(wrong.body.code);
  });

  it("lookup view carries paymentStatus null before any transaction", async () => {
    const { order } = await heldOrder(store, ctx);
    const view = await lookupView(ctx, order.orderCode);
    expect(view.paymentStatus).toBeNull();
    expect(view.actions).toEqual([]);
  });
});

describe("payment-status read, fake gateway (OTA-058)", () => {
  let store: InMemoryStore;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    ctx = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
    });
  });

  it("OPEN after create; reuse POST returns the same session + link", async () => {
    const { client, order } = await heldOrder(store, ctx);
    const tx = await client.call("POST", payPath(order.orderId), {});
    expect(tx.status).toBe(201);

    const res = await client.call("GET", statusPath(order.orderId));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(STATUS_KEYS);
    expect(res.body.status).toBe("OPEN");
    expect(res.body.amountVnd).toBe(tx.body.amountVnd);
    expect(res.body.currency).toBe("VND");
    expect(res.body.expiresAt).toBe(tx.body.expiresAt);
    expect(res.body.resultAt).toBeNull();
    // No redirect / gateway ref / transaction id on the read.
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(tx.body.paymentTransactionId);
    expect(raw).not.toContain("redirectUrl");
    expect(raw).not.toContain("gatewayTransactionId");
    expect(raw).not.toContain(".invalid");

    // Lost-tab recovery: the reuse POST hands the link back.
    const reused = await client.call("POST", payPath(order.orderId), {});
    expect(reused.status).toBe(200);
    expect(reused.body.reused).toBe(true);
    expect(reused.body.paymentTransactionId).toBe(tx.body.paymentTransactionId);
    expect(reused.body.redirectUrl).toBe(tx.body.redirectUrl);
  });

  it("OPEN past expiry reads EXPIRED, derived — the stored row is untouched", async () => {
    // Deadline 5 minutes out; opening "20 minutes ago" stores an
    // OPEN transaction whose expiry is already in the past.
    const { client, order } = await heldOrder(store, ctx, 5 * MIN);
    const created = await store.createOrReusePaymentTransaction(
      order.orderId, client.sessionId,
      new Date(Date.now() - 20 * MIN).toISOString(),
    );
    expect(created.transaction.status).toBe("OPEN");
    expect(new Date(created.transaction.expiresAt).getTime()).toBeLessThan(Date.now());

    const res = await client.call("GET", statusPath(order.orderId));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("EXPIRED");
    expect(res.body.amountVnd).toBe(created.transaction.amountVnd);
    // A read never writes: the row is still OPEN in the store.
    expect(store.paymentTransactionsFor(order.orderId)[0].status).toBe("OPEN");
  });

  it("PAID after a verified IPN is readable, gateway ref never leaks", async () => {
    const { client, order } = await heldOrder(store, ctx);
    const tx = await client.call("POST", payPath(order.orderId), {});
    expect(tx.status).toBe(201);
    const ipnBody = signedIpn(tx.body);
    const ack = await ctx.ipn(ipnBody);
    expect(ack.status).toBe(200);

    const res = await client.call("GET", statusPath(order.orderId));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("PAID");
    expect(res.body.amountVnd).toBe(tx.body.amountVnd);
    expect(res.body.resultAt).not.toBeNull();
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(ipnBody.gatewayTransactionId);
    expect(raw).not.toContain(tx.body.paymentTransactionId);
    expect(raw).not.toContain("redirectUrl");
  });

  it("latest transaction wins: FAILED then a fresh OPEN session", async () => {
    const { client, order } = await heldOrder(store, ctx);
    const first = await client.call("POST", payPath(order.orderId), {});
    expect(first.status).toBe(201);
    const ack = await ctx.ipn(signedIpn(first.body, { status: "FAILED" }));
    expect(ack.status).toBe(200);
    expect((await client.call("GET", statusPath(order.orderId))).body.status)
      .toBe("FAILED");

    const second = await client.call("POST", payPath(order.orderId), {});
    expect(second.status).toBe(201);
    expect(second.body.paymentTransactionId).not.toBe(first.body.paymentTransactionId);
    const res = await client.call("GET", statusPath(order.orderId));
    expect(res.body.status).toBe("OPEN");
    expect(res.body.expiresAt).toBe(second.body.expiresAt);
  });

  it("lookup view shows the summary read-only, no refs, no actions", async () => {
    const { client, order } = await heldOrder(store, ctx);
    const tx = await client.call("POST", payPath(order.orderId), {});
    expect(tx.status).toBe(201);
    const ack = await ctx.ipn(signedIpn(tx.body));
    expect(ack.status).toBe(200);

    const view = await lookupView(ctx, order.orderCode);
    expect(view.paymentStatus).toEqual({
      status: "PAID",
      amountVnd: tx.body.amountVnd,
      currency: "VND",
      expiresAt: tx.body.expiresAt,
      resultAt: expect.any(String),
    });
    expect(view.actions).toEqual([]);
    const raw = JSON.stringify(view);
    expect(raw).not.toContain(tx.body.paymentTransactionId);
    expect(raw).not.toContain("redirectUrl");
    expect(raw).not.toContain("gatewayTransactionId");
  });
});
