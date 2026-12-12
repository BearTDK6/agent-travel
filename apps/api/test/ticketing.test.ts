/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-056 (#57): staff-assisted ticket issuance (fake provider).
 *
 * Only one initiator may claim an order; a provider timeout leaves
 * the attempt UNKNOWN and blocks re-initiation until reconcile
 * queries the provider by attempt reference; the order becomes
 * TICKETED only after documents verify for every passenger on
 * every leg. Fake provider only — no real ticket is issued, all
 * ids/secrets below are fake test values.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import {
  signPaymentIpn,
  type PaymentIpnSignedPayload,
} from "../src/payment-gateway.js";
import { InMemoryStore } from "../src/store.js";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";
import {
  FakeTicketingProvider,
  resolveTicketingMode,
  type TicketingProvider,
} from "../src/ticketing.js";

const MIN = 60_000;
const MERCHANT = "fake-merchant-056";
const SECRET = "fake-ipn-secret-056-test-only";
const LEAD_TOKEN = "fake-lead-token-056";
const AGENT1_TOKEN = "fake-agent1-token-056";
const AGENT2_TOKEN = "fake-agent2-token-056";
const STAFF_ENV =
  `lead1:support_lead:${LEAD_TOKEN},agent1:support:${AGENT1_TOKEN},` +
  `agent2:support:${AGENT2_TOKEN}`;

const servers: Server[] = [];
let savedStaffEnv: string | undefined;
afterAll(() => {
  servers.forEach((s) => s.close());
  if (savedStaffEnv === undefined) delete process.env.SUPPORT_STAFF;
  else process.env.SUPPORT_STAFF = savedStaffEnv;
});

async function start(store: InMemoryStore, options?: Parameters<typeof createApp>[2]) {
  const server = createApp(store, undefined, options).listen(0);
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
  const support = async (
    method: string, path: string, token?: string, body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  const ipn = async (body: unknown) => {
    const r = await fetch(`${base}/api/v1/payment-gateway/ipn`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  return { base, newClient, support, ipn };
}

const futureDate = () =>
  new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

let gatewayRefSeq = 0;
/** HELD order + PAID fake transaction, via the real HTTP flow. The
 *  worker outcome is simulated on the in-memory record (HELD + PNR +
 *  legs), exactly like the payment tests. */
async function paidOrder(
  store: InMemoryStore,
  ctx: Awaited<ReturnType<typeof start>>,
  opts: { adults?: number; roundTrip?: boolean; pay?: boolean } = {},
) {
  const adults = opts.adults ?? 1;
  const client = await ctx.newClient();
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults, children: 0, infants: 0 }, scenario: "success",
  });
  expect(created.status).toBe(202);
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  expect(quote.status).toBe(201);
  const passengers = Array.from({ length: adults }, (_, i) => ({
    type: "ADT", firstName: `Van ${String.fromCharCode(65 + i)}`,
    lastName: "Nguyen", dateOfBirth: "1990-01-01",
  }));
  const order = await client.call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId,
    passengers,
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    acceptedTerms: true,
  }, { "Idempotency-Key": `ota056-${Math.random()}` });
  expect(order.status).toBe(201);
  const record = await store.getOrder(order.body.orderId, client.sessionId);
  expect(record).not.toBeNull();
  record!.status = "HELD";
  record!.holdUntil = new Date(Date.now() + 60 * MIN).toISOString();
  record!.payBy = record!.holdUntil;
  record!.pnr = "FAKEPN";
  record!.holdCode = "FAKEPN";
  const leg = (direction: "outbound" | "return") => ({
    direction, status: "HELD" as const,
    pnr: direction === "outbound" ? "FAKEPN" : "FAKEPR",
    passengerCount: adults, departureAt: record!.offer.departureAt ?? null,
    previousDepartureAt: null, scheduleChanged: false, reason: null,
  });
  record!.legs = opts.roundTrip
    ? [leg("outbound"), leg("return")]
    : [leg("outbound")];
  const tx = await client.call(
    "POST", `/api/v1/orders/${order.body.orderId}/payment-transactions`, {});
  expect(tx.status).toBe(201);
  if (opts.pay !== false) {
    const payload: PaymentIpnSignedPayload = {
      merchantId: MERCHANT,
      paymentTransactionId: tx.body.paymentTransactionId,
      gatewayTransactionId: `fake-gw-056-${++gatewayRefSeq}`,
      amountVnd: tx.body.amountVnd,
      currency: "VND",
      status: "PAID",
    };
    const paid = await ctx.ipn({
      ...payload, signature: signPaymentIpn(payload, SECRET),
    });
    expect(paid.status).toBe(200);
    expect(store.paymentTransactionsFor(order.body.orderId)[0].status)
      .toBe("PAID");
  }
  return { client, order: order.body, record: record!, tx: tx.body };
}

describe("OTA-056 staff-assisted ticketing, fake provider (#57)", () => {
  let store: InMemoryStore;
  let provider: FakeTicketingProvider;
  let ctx: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    savedStaffEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF = STAFF_ENV;
    store = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    provider = new FakeTicketingProvider("success");
    ctx = await start(store, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
      ticketingMode: "fake",
      ticketingProvider: provider,
    });
  });

  const ticketingPath = (orderId: string) =>
    `/api/v1/support/orders/${orderId}/ticketing`;
  const reconcilePath = (orderId: string) =>
    `/api/v1/support/orders/${orderId}/ticketing/reconcile`;
  const claim = async (orderId: string, token: string) => {
    const res = await ctx.support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, token, {});
    expect(res.status).toBe(200);
  };
  const issue = (
    orderId: string, txId: string, key: string, token = AGENT1_TOKEN,
  ) => ctx.support("POST", ticketingPath(orderId), token,
    { paymentTransactionId: txId }, { "Idempotency-Key": key });

  it("success: documents for every passenger x leg verify, order TICKETED, no second initiator", async () => {
    provider.scenario = "success";
    const { client, order, record, tx } =
      await paidOrder(store, ctx, { adults: 2, roundTrip: true });
    await claim(order.orderId, AGENT1_TOKEN);
    const issueBefore = provider.issueCalls;
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota056-ok-1");
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      orderId: order.orderId,
      paymentTransactionId: tx.paymentTransactionId,
      status: "TICKETED", provider: "fake",
      duplicate: false, nextAction: "NONE",
    });
    // 2 passengers x 2 legs, masked only, unique.
    expect(res.body.documents).toHaveLength(4);
    for (const doc of res.body.documents) {
      expect(doc.status).toBe("ISSUED");
      expect(doc.documentMasked).toMatch(/^\*\*\*\d{4}$/);
    }
    expect(new Set(res.body.documents.map(
      (d: any) => `${d.direction}:${d.passengerIndex}`)).size).toBe(4);
    expect(provider.issueCalls).toBe(issueBefore + 1);
    expect(record.status).toBe("TICKETED");
    const view = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(view.body.status).toBe("TICKETED");
    expect(view.body.payBy).toBeNull();
    expect(view.body.paymentBlocked).toBe(true);
    expect(view.body.nextStep).toContain("xuất");
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "TICKETING_INITIATED")).toHaveLength(1);
    const ticketed = events.filter((e) => e.type === "TICKETING_TICKETED");
    expect(ticketed).toHaveLength(1);
    expect(ticketed[0].payload).toMatchObject({ documentCount: 4 });
    // No full document number anywhere in events/audit/response.
    expect(JSON.stringify(events)).not.toMatch(/\d{13}/);
    const audit = store.supportAuditLog().filter(
      (e) => e.action === "TICKETING" && e.orderId === order.orderId);
    expect(audit.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(audit)).not.toMatch(/\d{13}/);

    // Second initiator (new key, even the lead): 409, provider untouched.
    const second = await issue(
      order.orderId, tx.paymentTransactionId, "ota056-ok-2", LEAD_TOKEN);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("TICKETING_ALREADY_INITIATED");
    expect(provider.issueCalls).toBe(issueBefore + 1);
    // Same-key replay: duplicate, still no provider call.
    const replay = await issue(order.orderId, tx.paymentTransactionId, "ota056-ok-1");
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ status: "TICKETED", duplicate: true });
    expect(replay.body.attemptId).toBe(res.body.attemptId);
    expect(provider.issueCalls).toBe(issueBefore + 1);
    // Reconcile on a ticketed attempt: duplicate, no provider query.
    const reconcileBefore = provider.reconcileCalls;
    const rec = await ctx.support("POST", reconcilePath(order.orderId),
      AGENT1_TOKEN, {});
    expect(rec.status).toBe(200);
    expect(rec.body).toMatchObject({ status: "TICKETED", duplicate: true });
    expect(provider.reconcileCalls).toBe(reconcileBefore);
    // Refund recording on a ticketed order is refused (no void flow).
    const refund = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      AGENT1_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId,
        amountVnd: 1000, reason: "CUSTOMER_REQUEST",
        evidenceRef: "EV-056-1",
      },
      { "Idempotency-Key": "ota056-refund-1" });
    expect(refund.status).toBe(422);
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(0);
  });

  it("timeout-issued: UNKNOWN blocks re-initiation, reconcile verifies and tickets", async () => {
    provider.scenario = "timeout-issued";
    const { order, record, tx } = await paidOrder(store, ctx, { adults: 2 });
    await claim(order.orderId, AGENT1_TOKEN);
    const issueBefore = provider.issueCalls;
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota056-to-1");
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      status: "UNKNOWN", duplicate: false, nextAction: "RECONCILE",
      documents: [],
    });
    expect(record.status).toBe("HELD"); // never guessed ticketed
    expect(record.supportEscalatedAt).not.toBeNull();
    // A second initiator must not issue again while UNKNOWN.
    const second = await issue(
      order.orderId, tx.paymentTransactionId, "ota056-to-2", LEAD_TOKEN);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe("TICKETING_ALREADY_INITIATED");
    // Same-key replay returns UNKNOWN without calling the provider.
    const replay = await issue(order.orderId, tx.paymentTransactionId, "ota056-to-1");
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ status: "UNKNOWN", duplicate: true });
    expect(provider.issueCalls).toBe(issueBefore + 1);
    // Reconcile queries first, verifies all documents, tickets.
    const rec = await ctx.support("POST", reconcilePath(order.orderId),
      AGENT1_TOKEN, { attemptId: res.body.attemptId });
    expect(rec.status).toBe(200);
    expect(rec.body).toMatchObject({ status: "TICKETED", duplicate: false });
    expect(rec.body.documents).toHaveLength(2);
    expect(record.status).toBe("TICKETED");
    expect(provider.issueCalls).toBe(issueBefore + 1); // reconcile never issues
  });

  it("timeout-not-issued: reconcile proves NOT_ISSUED, then a fresh initiation is safe", async () => {
    provider.scenario = "timeout-not-issued";
    const { order, record, tx } = await paidOrder(store, ctx);
    await claim(order.orderId, AGENT1_TOKEN);
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota056-tn-1");
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("UNKNOWN");
    const rec = await ctx.support("POST", reconcilePath(order.orderId),
      AGENT1_TOKEN, {});
    expect(rec.status).toBe(200);
    expect(rec.body).toMatchObject({
      status: "FAILED", nextAction: "RETRY_WITH_NEW_KEY",
    });
    expect(record.status).toBe("HELD");
    // Same key still replays the FAILED attempt; a new key may retry.
    const replay = await issue(order.orderId, tx.paymentTransactionId, "ota056-tn-1");
    expect(replay.body).toMatchObject({ status: "FAILED", duplicate: true });
    provider.scenario = "success";
    const retry = await issue(order.orderId, tx.paymentTransactionId, "ota056-tn-2");
    expect(retry.status).toBe(201);
    expect(retry.body.status).toBe("TICKETED");
    expect(store.ticketingAttemptsFor(order.orderId)).toHaveLength(2);
  });

  it("provider rejection is FAILED (not UNKNOWN) and retryable with a new key", async () => {
    provider.scenario = "rejected";
    const { order, record, tx } = await paidOrder(store, ctx);
    await claim(order.orderId, AGENT1_TOKEN);
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota056-rj-1");
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: "FAILED", nextAction: "RETRY_WITH_NEW_KEY",
    });
    expect(record.status).toBe("HELD");
    provider.scenario = "success";
    const retry = await issue(order.orderId, tx.paymentTransactionId, "ota056-rj-2");
    expect(retry.body.status).toBe("TICKETED");
  });

  it("incomplete document set never tickets; reconcile with the full set does", async () => {
    provider.scenario = "incomplete";
    const { client, order, record, tx } =
      await paidOrder(store, ctx, { adults: 2 });
    await claim(order.orderId, AGENT1_TOKEN);
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota056-inc-1");
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: "UNKNOWN", documents: [] });
    expect(record.status).toBe("HELD");
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    const unknown = events.filter((e) => e.type === "TICKETING_UNKNOWN");
    expect(unknown).toHaveLength(1);
    expect(unknown[0].payload).toMatchObject({
      reason: "DOCUMENT_VERIFICATION_FAILED",
      expectedDocumentCount: 2, receivedDocumentCount: 1,
    });
    const rec = await ctx.support("POST", reconcilePath(order.orderId),
      AGENT1_TOKEN, {});
    expect(rec.body.status).toBe("TICKETED");
    expect(rec.body.documents).toHaveLength(2);
    expect(record.status).toBe("TICKETED");
  });

  it("eligibility: unpaid, blocked, expired-hold and refunded orders cannot issue", async () => {
    provider.scenario = "success";
    const issueBefore = provider.issueCalls;
    // Unpaid (OPEN transaction).
    const unpaid = await paidOrder(store, ctx, { pay: false });
    await claim(unpaid.order.orderId, AGENT1_TOKEN);
    const r1 = await issue(
      unpaid.order.orderId, unpaid.tx.paymentTransactionId, "ota056-el-1");
    expect(r1.status).toBe(422);
    expect(r1.body.code).toBe("TICKETING_PAYMENT_NOT_PAID");
    // Price mismatch blocks.
    const mismatch = await paidOrder(store, ctx);
    mismatch.record.priceMismatchAt = new Date().toISOString();
    await claim(mismatch.order.orderId, AGENT1_TOKEN);
    const r2 = await issue(
      mismatch.order.orderId, mismatch.tx.paymentTransactionId, "ota056-el-2");
    expect(r2.status).toBe(422);
    expect(r2.body.code).toBe("TICKETING_NOT_ALLOWED");
    // Hold deadline passed.
    const expired = await paidOrder(store, ctx);
    expired.record.holdUntil = new Date(Date.now() - MIN).toISOString();
    expired.record.payBy = expired.record.holdUntil;
    await claim(expired.order.orderId, AGENT1_TOKEN);
    const r3 = await issue(
      expired.order.orderId, expired.tx.paymentTransactionId, "ota056-el-3");
    expect(r3.status).toBe(422);
    expect(r3.body.code).toBe("TICKETING_NOT_ALLOWED");
    // A recorded partial refund blocks issuance.
    const refunded = await paidOrder(store, ctx);
    await claim(refunded.order.orderId, AGENT1_TOKEN);
    const refund = await ctx.support(
      "POST", `/api/v1/support/orders/${refunded.order.orderId}/payment-refunds`,
      AGENT1_TOKEN,
      {
        paymentTransactionId: refunded.tx.paymentTransactionId,
        amountVnd: 1000, reason: "CUSTOMER_REQUEST",
        evidenceRef: "EV-056-2",
      },
      { "Idempotency-Key": "ota056-el-refund" });
    expect(refund.status).toBe(201);
    const r4 = await issue(
      refunded.order.orderId, refunded.tx.paymentTransactionId, "ota056-el-4");
    expect(r4.status).toBe(422);
    expect(r4.body.code).toBe("TICKETING_PAYMENT_NOT_PAID");
    // None of the refused initiations claimed an attempt or called
    // the provider.
    expect(provider.issueCalls).toBe(issueBefore);
    for (const o of [unpaid, mismatch, expired, refunded]) {
      expect(store.ticketingAttemptsFor(o.order.orderId)).toHaveLength(0);
      expect(o.record.status).toBe("HELD");
    }
  });

  it("scope and shape: non-assignee 403 + DENIED, no token 401, bad key/tx rejected", async () => {
    provider.scenario = "success";
    const { order, tx } = await paidOrder(store, ctx);
    const other = await paidOrder(store, ctx);
    await claim(order.orderId, AGENT1_TOKEN);
    const denied = await issue(
      order.orderId, tx.paymentTransactionId, "ota056-sc-1", AGENT2_TOKEN);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("SUPPORT_FORBIDDEN");
    const deniedAudit = store.supportAuditLog().filter(
      (e) => e.action === "DENIED" && e.orderId === order.orderId &&
        e.detail.attempted === "TICKETING");
    expect(deniedAudit).toHaveLength(1);
    const noToken = await ctx.support("POST", ticketingPath(order.orderId),
      undefined, { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": "ota056-sc-2" });
    expect(noToken.status).toBe(401);
    const noKey = await ctx.support("POST", ticketingPath(order.orderId),
      AGENT1_TOKEN, { paymentTransactionId: tx.paymentTransactionId });
    expect(noKey.status).toBe(400);
    const badTx = await issue(order.orderId, "not-a-uuid", "ota056-sc-3");
    expect(badTx.status).toBe(400);
    // Another order's transaction: same 404 as unknown.
    const foreign = await issue(
      order.orderId, other.tx.paymentTransactionId, "ota056-sc-4");
    expect(foreign.status).toBe(404);
    const unknown = await issue(
      order.orderId,
      "00000000-0000-4000-8000-000000000056", "ota056-sc-5");
    expect(unknown.status).toBe(404);
    expect(unknown.body.message).toBe(foreign.body.message);
    expect(store.ticketingAttemptsFor(order.orderId)).toHaveLength(0);
    // Reconcile with no attempt: 404, provider untouched.
    const reconcileBefore = provider.reconcileCalls;
    const rec = await ctx.support("POST", reconcilePath(order.orderId),
      AGENT1_TOKEN, {});
    expect(rec.status).toBe(404);
    expect(provider.reconcileCalls).toBe(reconcileBefore);
  });

  it("concurrent initiators: exactly one claims and calls the provider", async () => {
    const slow = new FakeTicketingProvider("success");
    const delayed: TicketingProvider = {
      issue: async (input) => {
        await new Promise((r) => setTimeout(r, 60));
        return slow.issue(input);
      },
      reconcile: (input) => slow.reconcile(input),
    };
    const localStore = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    const local = await start(localStore, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
      ticketingMode: "fake",
      ticketingProvider: delayed,
    });
    const { order, tx } = await paidOrder(localStore, local);
    const claimRes = await local.support(
      "POST", `/api/v1/support/orders/${order.orderId}/claim`,
      AGENT1_TOKEN, {});
    expect(claimRes.status).toBe(200);
    const path = `/api/v1/support/orders/${order.orderId}/ticketing`;
    const body = { paymentTransactionId: tx.paymentTransactionId };
    const [a, b] = await Promise.all([
      local.support("POST", path, AGENT1_TOKEN, body,
        { "Idempotency-Key": "ota056-cc-1" }),
      local.support("POST", path, LEAD_TOKEN, body,
        { "Idempotency-Key": "ota056-cc-2" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(slow.issueCalls).toBe(1);
    expect(localStore.ticketingAttemptsFor(order.orderId)).toHaveLength(1);
    expect(localStore.ticketingAttemptsFor(order.orderId)[0].status)
      .toBe("TICKETED");
  });

  it("store verification rejects duplicate/extra documents, accepts the exact set", async () => {
    const { order, record, tx } = await paidOrder(store, ctx, { adults: 2 });
    await claim(order.orderId, AGENT1_TOKEN);
    const claimRes = await store.claimTicketing({
      orderId: order.orderId, staffId: "agent1", role: "support",
      paymentTransactionId: tx.paymentTransactionId,
      idempotencyKey: "ota056-store-1",
      nowIso: new Date().toISOString(),
    });
    expect(claimRes.claimed).toBe(true);
    const doc = (passengerIndex: number, documentNumber: string) => ({
      passengerIndex, direction: "outbound" as const,
      documentNumber, status: "ISSUED" as const,
    });
    const base = {
      orderId: order.orderId, staffId: "agent1", role: "support" as const,
      attemptId: claimRes.attempt.attemptId,
      source: "ISSUE" as const, nowIso: new Date().toISOString(),
    };
    // Same document number for both passengers.
    const dup = await store.completeTicketing({
      ...base,
      documents: [doc(0, "1234567890123"), doc(1, "1234567890123")],
    });
    expect(dup.status).toBe("UNKNOWN");
    expect(record.status).toBe("HELD");
    // Extra document beyond the party.
    const extra = await store.completeTicketing({
      ...base, source: "RECONCILE",
      documents: [
        doc(0, "1234567890123"), doc(1, "1234567890456"),
        doc(0, "1234567890789"),
      ],
    });
    expect(extra.status).toBe("UNKNOWN");
    expect(record.status).toBe("HELD");
    const ok = await store.completeTicketing({
      ...base, source: "RECONCILE",
      documents: [doc(0, "1234567890123"), doc(1, "1234567890456")],
    });
    expect(ok.status).toBe("TICKETED");
    expect(ok.documents.map((d) => d.documentMasked))
      .toEqual(["***0123", "***0456"]);
    expect(record.status).toBe("TICKETED");
  });

  it("disabled by default: both endpoints 404 even for the lead; fake refused in production", async () => {
    const localStore = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    const local = await start(localStore, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
      // ticketingMode omitted: disabled.
    });
    const { order, tx } = await paidOrder(localStore, local);
    const res = await local.support(
      "POST", `/api/v1/support/orders/${order.orderId}/ticketing`,
      LEAD_TOKEN, { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": "ota056-off-1" });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_FOUND");
    const rec = await local.support(
      "POST", `/api/v1/support/orders/${order.orderId}/ticketing/reconcile`,
      LEAD_TOKEN, {});
    expect(rec.status).toBe(404);
    expect(localStore.ticketingAttemptsFor(order.orderId)).toHaveLength(0);
    expect(() => resolveTicketingMode("fake", { NODE_ENV: "production" }))
      .toThrow(/TICKETING_MODE=fake is refused/);
    expect(resolveTicketingMode(undefined, {})).toBe("disabled");
    expect(resolveTicketingMode(undefined, { TICKETING_MODE: "yes" }))
      .toBe("disabled");
  });

  it("OTA-066: refund on the funding transaction is refused while ISSUING, ticket still lands once", async () => {
    // Deferred provider: issue() stays in flight until released, so
    // the refund attempts below race a live ISSUING attempt.
    const inner = new FakeTicketingProvider("success");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const deferred: TicketingProvider = {
      issue: async (input) => { await gate; return inner.issue(input); },
      reconcile: (input) => inner.reconcile(input),
    };
    const localStore = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    const local = await start(localStore, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
      ticketingMode: "fake",
      ticketingProvider: deferred,
    });
    const { order, record, tx } = await paidOrder(localStore, local);
    const claimRes = await local.support(
      "POST", `/api/v1/support/orders/${order.orderId}/claim`,
      AGENT1_TOKEN, {});
    expect(claimRes.status).toBe(200);
    const issuing = local.support(
      "POST", `/api/v1/support/orders/${order.orderId}/ticketing`,
      AGENT1_TOKEN, { paymentTransactionId: tx.paymentTransactionId },
      { "Idempotency-Key": "ota066-issuing-1" });
    // Wait until the claim is durably ISSUING before racing refunds.
    for (let i = 0; i < 100 &&
      localStore.ticketingAttemptsFor(order.orderId)[0]?.status !== "ISSUING";
      i++) await new Promise((r) => setTimeout(r, 5));
    expect(localStore.ticketingAttemptsFor(order.orderId)[0].status)
      .toBe("ISSUING");
    expect(record.status).toBe("HELD");
    for (const [key, amountVnd] of [
      ["ota066-refund-full", tx.amountVnd],
      ["ota066-refund-part", 1000],
    ] as const) {
      const refund = await local.support(
        "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
        LEAD_TOKEN,
        {
          paymentTransactionId: tx.paymentTransactionId,
          amountVnd, reason: "CUSTOMER_REQUEST", evidenceRef: "EV-066-1",
        },
        { "Idempotency-Key": key });
      expect(refund.status).toBe(422);
    }
    expect(localStore.paymentRefundsFor(order.orderId)).toHaveLength(0);
    release();
    const issued = await issuing;
    expect(issued.status).toBe(201);
    expect(issued.body).toMatchObject({ status: "TICKETED" });
    expect(record.status).toBe("TICKETED");
    expect(localStore.ticketNotificationsFor(order.orderId)).toHaveLength(1);
  });

  it("OTA-066: refund on the funding transaction is refused while UNKNOWN, reconcile still tickets", async () => {
    provider.scenario = "timeout-issued";
    const { order, record, tx } = await paidOrder(store, ctx);
    await claim(order.orderId, AGENT1_TOKEN);
    const res = await issue(order.orderId, tx.paymentTransactionId, "ota066-unknown-1");
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: "UNKNOWN" });
    const refund = await ctx.support(
      "POST", `/api/v1/support/orders/${order.orderId}/payment-refunds`,
      LEAD_TOKEN,
      {
        paymentTransactionId: tx.paymentTransactionId,
        amountVnd: tx.amountVnd, reason: "CUSTOMER_REQUEST",
        evidenceRef: "EV-066-2",
      },
      { "Idempotency-Key": "ota066-refund-unknown" });
    expect(refund.status).toBe(422);
    expect(store.paymentRefundsFor(order.orderId)).toHaveLength(0);
    const rec = await ctx.support("POST", reconcilePath(order.orderId),
      AGENT1_TOKEN, {});
    expect(rec.status).toBe(200);
    expect(rec.body).toMatchObject({ status: "TICKETED" });
    expect(record.status).toBe("TICKETED");
  });

  it("OTA-066: completeTicketing parks UNKNOWN when funding was refunded after claim", async () => {
    const { client, order, record, tx } = await paidOrder(store, ctx);
    await claim(order.orderId, AGENT1_TOKEN);
    const claimRes = await store.claimTicketing({
      orderId: order.orderId, staffId: "agent1", role: "support",
      paymentTransactionId: tx.paymentTransactionId,
      idempotencyKey: "ota066-store-1",
      nowIso: new Date().toISOString(),
    });
    expect(claimRes.claimed).toBe(true);
    // Simulate a refund recorded by another path after the claim
    // (legacy row / concurrent writer): the completion must recheck
    // funding instead of ticketing on returned money.
    (store as any).paymentRefunds.push({
      refundId: "00000000-0000-4000-8000-000000000066",
      paymentTransactionId: tx.paymentTransactionId,
      orderId: order.orderId, amountVnd: 1000, currency: "VND",
      reason: "CUSTOMER_REQUEST", evidenceRef: "EV-066-3",
      recordedBy: "lead1", createdAt: new Date().toISOString(),
      idempotencyKey: "ota066-legacy-refund",
    });
    const done = await store.completeTicketing({
      orderId: order.orderId, staffId: "agent1", role: "support",
      attemptId: claimRes.attempt.attemptId,
      source: "ISSUE", nowIso: new Date().toISOString(),
      documents: [{
        passengerIndex: 0, direction: "outbound",
        documentNumber: "7382918475066", status: "ISSUED",
      }],
    });
    expect(done.status).toBe("UNKNOWN");
    expect(done.failureReason).toBe("TICKETING_STATE_CONFLICT");
    expect(record.status).toBe("HELD");
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(0);
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "TICKETING_TICKETED"))
      .toHaveLength(0);
    expect(events.filter((e) => e.type === "TICKETING_UNKNOWN"))
      .toHaveLength(1);
  });
});
