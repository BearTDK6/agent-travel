/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * #171: structured recording of the manual agency cancel/refund
 * outcome for provider-collected (Airdata QR) orders. Evidence only:
 * a structured support note + audit entry; no money moves, no
 * provider call, order status and gateway refund totals unchanged.
 * Fake values only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";

const LEAD_TOKEN = "fake-lead-token-171-agency";
const AGENT1_TOKEN = "fake-agent1-token-171-agency";
const AGENT2_TOKEN = "fake-agent2-token-171-agency";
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

describe("#171 manual agency refund recording", () => {
  let store: InMemoryStore;
  let base: string;

  beforeAll(async () => {
    savedStaffEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF = STAFF_ENV;
    store = new InMemoryStore({
      ...DEFAULT_SYSTEM_CONFIG,
      featureFlags: { hold: true, payment: false, ticketing: false },
    });
    const server = createApp(store).listen(0);
    servers.push(server);
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("no address");
    }
    base = `http://127.0.0.1:${address.port}`;
  });

  const support = async (
    method: string, path: string, token: string, body?: unknown,
  ) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };

  /** HELD provider-paid order via the real HTTP flow, worker outcome
   *  simulated on the in-memory record (like OTA-060 tests). */
  async function providerPaidOrder(providerPaid = true) {
    const sessionRes = await fetch(`${base}/api/v1/session`);
    const cookie = (sessionRes.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await sessionRes.json();
    const sessionId = cookie.split("=")[1].split(".")[0];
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
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    const departureDate = new Date(Date.now() + 14 * 24 * 3600_000)
      .toISOString().slice(0, 10);
    const created = await call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate,
      passengers: { adults: 1, children: 0, infants: 0 },
      scenario: "success",
    });
    expect(created.status).toBe(202);
    const search = await call(
      "GET", `/api/v1/flight-searches/${created.body.searchId}`);
    const offer = search.body.offers[0];
    const quote = await call("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId, offerId: offer.offerId,
      packageId: offer.farePackages[0].packageId,
    });
    expect(quote.status).toBe(201);
    const order = await call("POST", "/api/v1/orders", {
      quoteId: quote.body.quoteId,
      passengers: [{
        type: "ADT", firstName: "Van A", lastName: "Nguyen",
        dateOfBirth: "1990-01-01",
      }],
      contact: {
        name: "Nguyen Van A", email: "a@example.com", phone: "0901234567",
      },
      acceptedTerms: true,
    }, { "Idempotency-Key": `agency171-${randomUUID()}` });
    expect(order.status).toBe(201);
    const record = await store.getOrder(order.body.orderId, sessionId);
    expect(record).not.toBeNull();
    record!.status = "HELD";
    record!.holdUntil = new Date(Date.now() + 3600_000).toISOString();
    record!.payBy = record!.holdUntil;
    record!.pnr = "FAKEPN";
    record!.holdCode = "FAKEPN";
    record!.bookedTotalPriceVnd = 1_940_362;
    record!.providerPaymentStatus = providerPaid ? "PAID" : "PENDING_PAYMENT";
    return { orderId: order.body.orderId as string, record: record!, call };
  }

  it("offers record-agency-refund only for agency-held money and records outcome", async () => {
    const { orderId, record } = await providerPaidOrder();
    const detail = await support(
      "GET", `/api/v1/support/orders/${orderId}`, AGENT1_TOKEN);
    expect(detail.status).toBe(200);
    expect(detail.body.actions).toContain("record-agency-refund");
    expect(detail.body.actions).not.toContain("record-refund");
    expect(detail.body.operations.payment.providerPaidAmountVnd)
      .toBe(1_940_362);

    const claim = await support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, AGENT1_TOKEN, {});
    expect(claim.status).toBe(200);

    const res = await support(
      "POST", `/api/v1/support/orders/${orderId}/agency-refunds`,
      AGENT1_TOKEN,
      { outcome: "REFUNDED", amountVnd: 1_900_000, evidenceRef: "AG-2026-001" });
    expect(res.status).toBe(201);
    expect(res.body.recordedOnly).toBe(true);
    expect(res.body.agencyRefund).toMatchObject({
      orderId, outcome: "REFUNDED", amountVnd: 1_900_000,
      agencyHeldVnd: 1_940_362, recordedBy: "agent1",
    });

    const after = await support(
      "GET", `/api/v1/support/orders/${orderId}`, AGENT1_TOKEN);
    expect(after.body.notes.map((n: any) => n.body)).toContain(
      "[agency-refund] outcome=REFUNDED amountVnd=1900000 evidenceRef=AG-2026-001");
    // Recording moves nothing: order status intact. #355: the
    // recorded agency refund now shows in support payment totals
    // (partial here), instead of reading as nothing refunded.
    expect(record.status).toBe("HELD");
    expect(after.body.operations.payment.refundedTotalVnd).toBe(1_900_000);
    expect(after.body.operations.payment.state).toBe("partially-refunded");
    expect(after.body.operations.payment.refundableVnd).toBe(40_362);
    // #371: partial refund keeps the support hold deadline — the
    // remainder is still held and still needs handling (payBy was
    // already masked for a provider-paid HELD order).
    expect(after.body.holdUntil).toBe(record.holdUntil);
    expect(after.body.payBy).toBeNull();
    const audit = store.supportAuditLog()
      .filter((e) => e.action === "AGENCY_REFUND");
    expect(audit).toHaveLength(1);
    expect(audit[0].detail).toMatchObject({
      outcome: "REFUNDED", amountVnd: 1_900_000,
    });
    expect(JSON.stringify(audit[0].detail)).not.toContain("AG-2026-001");
  });

  it("rejects over-amount, bad outcome/evidence and non-provider-paid orders", async () => {
    const { orderId } = await providerPaidOrder();
    await support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, AGENT1_TOKEN, {});
    const post = (body: unknown) => support(
      "POST", `/api/v1/support/orders/${orderId}/agency-refunds`,
      AGENT1_TOKEN, body);
    expect((await post({
      outcome: "APPROVED", amountVnd: 1_940_363, evidenceRef: "AG-1",
    })).status).toBe(400);
    expect((await post({
      outcome: "DONE", amountVnd: 1000, evidenceRef: "AG-1",
    })).status).toBe(400);
    expect((await post({
      outcome: "APPROVED", amountVnd: 1000, evidenceRef: "a b@c",
    })).status).toBe(400);
    expect((await post({
      outcome: "APPROVED", amountVnd: 0, evidenceRef: "AG-1",
    })).status).toBe(400);

    const unpaid = await providerPaidOrder(false);
    const detail = await support(
      "GET", `/api/v1/support/orders/${unpaid.orderId}`, AGENT1_TOKEN);
    expect(detail.body.actions).not.toContain("record-agency-refund");
    await support("POST",
      `/api/v1/support/orders/${unpaid.orderId}/claim`, AGENT1_TOKEN, {});
    const res = await support(
      "POST", `/api/v1/support/orders/${unpaid.orderId}/agency-refunds`,
      AGENT1_TOKEN,
      { outcome: "REQUESTED", amountVnd: 1000, evidenceRef: "AG-2" });
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code)
      .toBe("AGENCY_REFUND_NOT_APPLICABLE");
  });

  it("REFUNDED accumulates against the held sum, duplicate evidence 409", async () => {
    const { orderId } = await providerPaidOrder();
    await support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, AGENT1_TOKEN, {});
    const post = (body: unknown) => support(
      "POST", `/api/v1/support/orders/${orderId}/agency-refunds`,
      AGENT1_TOKEN, body);
    const first = await post({
      outcome: "REFUNDED", amountVnd: 1_900_000, evidenceRef: "AG-10",
    });
    expect(first.status).toBe(201);
    expect(first.body.agencyRefund).toMatchObject({
      recordedRefundedVnd: 1_900_000, remainingVnd: 40_362,
    });
    // Same evidence again: duplicate, never double-counted.
    const dup = await post({
      outcome: "REFUNDED", amountVnd: 1_900_000, evidenceRef: "AG-10",
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error?.code ?? dup.body.code)
      .toBe("AGENCY_REFUND_DUPLICATE");
    // Cumulative REFUNDED may not exceed the agency-held sum.
    expect((await post({
      outcome: "REFUNDED", amountVnd: 40_363, evidenceRef: "AG-11",
    })).status).toBe(400);
    // Non-REFUNDED outcomes do not consume the refunded total.
    expect((await post({
      outcome: "APPROVED", amountVnd: 1_940_362, evidenceRef: "AG-12",
    })).status).toBe(201);
    const last = await post({
      outcome: "REFUNDED", amountVnd: 40_362, evidenceRef: "AG-13",
    });
    expect(last.status).toBe(201);
    expect(last.body.agencyRefund.remainingVnd).toBe(0);
    const detail = await support(
      "GET", `/api/v1/support/orders/${orderId}`, AGENT1_TOKEN);
    expect(detail.body.operations.payment.agencyRefund).toMatchObject({
      recordedRefundedVnd: 1_940_362, remainingVnd: 0,
      latestOutcome: "REFUNDED", latestAmountVnd: 40_362,
    });
    expect(JSON.stringify(detail.body.operations.payment.agencyRefund))
      .not.toContain("AG-13");
    // Fully recorded: the action disappears from the detail view.
    expect(detail.body.actions).not.toContain("record-agency-refund");
    // #371: fully refunded support view carries no hold/pay
    // deadline (detail and list alike) — no stale urgency.
    expect(detail.body.operations.payment.state).toBe("refunded");
    expect(detail.body.holdUntil).toBeNull();
    expect(detail.body.payBy).toBeNull();
    const list = await support(
      "GET", "/api/v1/support/orders?status=HELD", AGENT1_TOKEN);
    const row = list.body.orders.find((o: any) => o.orderId === orderId);
    expect(row.holdUntil).toBeNull();
    expect(row.payBy).toBeNull();
  });

  it("only the assignee or a lead may record", async () => {
    const { orderId } = await providerPaidOrder();
    await support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, AGENT1_TOKEN, {});
    const denied = await support(
      "POST", `/api/v1/support/orders/${orderId}/agency-refunds`,
      AGENT2_TOKEN,
      { outcome: "REQUESTED", amountVnd: 1000, evidenceRef: "AG-3" });
    expect(denied.status).toBe(403);
    const lead = await support(
      "POST", `/api/v1/support/orders/${orderId}/agency-refunds`,
      LEAD_TOKEN,
      { outcome: "REQUESTED", amountVnd: 1000, evidenceRef: "AG-3" });
    expect(lead.status).toBe(201);
  });

  it("#349 customer confirmation shows the recorded agency refund", async () => {
    const { orderId, record, call } = await providerPaidOrder();
    // #369: per-leg hold deadline present before any refund.
    for (const leg of record.legs) {
      leg.holdUntil = record.holdUntil;
      leg.payBy = record.payBy;
    }
    const before = await call("GET", `/api/v1/orders/${orderId}`);
    expect(before.body.legs[0].holdUntil).toBe(record.holdUntil);
    // #373: order-level hold deadline present before any refund.
    expect(before.body.holdUntil).toBe(record.holdUntil);
    expect(before.body.confirmation).toMatchObject({
      stage: "payment-received", refundedTotalVnd: 0,
      agencyRefundedTotalVnd: 0,
    });
    await support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, AGENT1_TOKEN, {});
    const post = (body: unknown) => support(
      "POST", `/api/v1/support/orders/${orderId}/agency-refunds`,
      AGENT1_TOKEN, body);
    // REQUESTED/APPROVED are not money back yet — stage unchanged.
    expect((await post({
      outcome: "APPROVED", amountVnd: 1_940_362, evidenceRef: "AG-20",
    })).status).toBe(201);
    const approved = await call("GET", `/api/v1/orders/${orderId}`);
    expect(approved.body.confirmation.stage).toBe("payment-received");
    // Partial recorded refund reads refund-processing with the sum.
    expect((await post({
      outcome: "REFUNDED", amountVnd: 900_000, evidenceRef: "AG-21",
    })).status).toBe(201);
    const partial = await call("GET", `/api/v1/orders/${orderId}`);
    expect(partial.body.confirmation).toMatchObject({
      stage: "refund-processing", refundedTotalVnd: 900_000,
      agencyRefundedTotalVnd: 900_000,
    });
    // #369: recorded refund masks the per-leg hold deadline.
    expect(partial.body.legs[0].holdUntil).toBeNull();
    // #373: ...and the order-level one, partial included.
    expect(partial.body.holdUntil).toBeNull();
    // Covering the agency-held sum reads fully refunded.
    expect((await post({
      outcome: "REFUNDED", amountVnd: 1_040_362, evidenceRef: "AG-22",
    })).status).toBe(201);
    const full = await call("GET", `/api/v1/orders/${orderId}`);
    expect(full.body.confirmation).toMatchObject({
      stage: "refunded", refundedTotalVnd: 1_940_362,
      agencyRefundedTotalVnd: 1_940_362,
    });
    expect(full.body.legs[0].holdUntil).toBeNull();
    expect(full.body.holdUntil).toBeNull();
    expect(JSON.stringify(full.body.confirmation)).not.toContain("AG-22");
  });

  it("#357 hand-typed 16-digit amount is ignored like derivation/SQL", async () => {
    const { orderId, call } = await providerPaidOrder();
    await support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, AGENT1_TOKEN, {});
    // 16 digits but still a safe integer: store.ts/SQL (#356) ignore
    // it, so the app.ts parser must too — otherwise the customer
    // reads "refunded" while support still reads paid/in-queue.
    await store.supportAddNote(
      orderId, "agent1", "support",
      "[agency-refund] outcome=REFUNDED amountVnd=1000000000000000 " +
        "evidenceRef=AG-357-BIG");
    const view = await call("GET", `/api/v1/orders/${orderId}`);
    expect(view.body.confirmation).toMatchObject({
      stage: "payment-received", refundedTotalVnd: 0,
      agencyRefundedTotalVnd: 0,
    });
    const detail = await support(
      "GET", `/api/v1/support/orders/${orderId}`, AGENT1_TOKEN);
    expect(detail.body.operations.payment.agencyRefund).toMatchObject({
      recordedRefundedVnd: 0, remainingVnd: 1_940_362,
      latestOutcome: null,
    });
    expect(detail.body.actions).toContain("record-agency-refund");
    // A legitimate recorded refund afterwards still counts.
    await store.supportAddNote(
      orderId, "agent1", "support",
      "[agency-refund] outcome=REFUNDED amountVnd=900000 " +
        "evidenceRef=AG-357-OK");
    const after = await call("GET", `/api/v1/orders/${orderId}`);
    expect(after.body.confirmation).toMatchObject({
      stage: "refund-processing", agencyRefundedTotalVnd: 900_000,
    });
  });
});
