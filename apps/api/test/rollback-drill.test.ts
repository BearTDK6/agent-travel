/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-074 (#75) flagged rollout / rollback drill (TC-42).
 *
 * Rollback procedure (docs/release-rollback.md): flags off first,
 * version down after. hold=false already locked new orders/holds at
 * the API (OTA-073); this drill proves the same server-side lock for
 * the two money writes — payment=false opens no NEW payment session
 * and ticketing=false claims no NEW issuance, even for a direct API
 * caller — while lookup and processing of EXISTING transactions
 * (reuse of an OPEN session, IPN, payment-status, ticketing replay
 * and reconcile, order reads) keep working with every flag off, and
 * flipping the flags back on reopens the writes. It also pins the
 * additive-only migration rule that lets the previous version read
 * the new schema: schema.ts must never DROP or RENAME.
 * Fake gateway/provider only, fake data only.
 */
import { afterAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { DEFAULT_SYSTEM_CONFIG, type SystemConfig } from "@ota/contracts";
import { createApp } from "../src/app.js";
import {
  signPaymentIpn,
  type PaymentIpnSignedPayload,
} from "../src/payment-gateway.js";
import {
  holdSalesOpen, InMemoryStore, paymentSalesOpen, ticketingOpen,
} from "../src/store.js";
import { FakeTicketingProvider } from "../src/ticketing.js";

const MIN = 60_000;
const MERCHANT = "fake-merchant-074";
const SECRET = "fake-ipn-secret-074-test-only";
const LEAD_TOKEN = "fake-lead-token-074-test-only";
const AGENT_TOKEN = "fake-agent-token-074-test-only";

const servers: Server[] = [];
let savedStaffEnv: string | undefined;
afterAll(() => {
  servers.forEach((s) => s.close());
  if (savedStaffEnv === undefined) delete process.env.SUPPORT_STAFF;
  else process.env.SUPPORT_STAFF = savedStaffEnv;
});

const configWithFlags = (
  hold: boolean, payment: boolean, ticketing: boolean,
): SystemConfig => ({
  ...DEFAULT_SYSTEM_CONFIG,
  featureFlags: { hold, payment, ticketing },
});

describe("OTA-074 rollback drill: flags lock dangerous writes (TC-42)", () => {
  it("paymentSalesOpen/ticketingOpen are fail-closed", () => {
    expect(paymentSalesOpen(configWithFlags(true, true, true))).toBe(true);
    expect(paymentSalesOpen(configWithFlags(true, false, true))).toBe(false);
    expect(ticketingOpen(configWithFlags(true, true, false))).toBe(false);
    const broken = {
      ...DEFAULT_SYSTEM_CONFIG, featureFlags: undefined as any,
    };
    expect(paymentSalesOpen(broken)).toBe(false);
    expect(ticketingOpen(broken)).toBe(false);
    // QA #137: a wholly broken config payload (e.g. JSON null in the
    // SystemConfig row) must fail closed, not throw into a 500.
    expect(paymentSalesOpen(null)).toBe(false);
    expect(paymentSalesOpen(undefined)).toBe(false);
    expect(ticketingOpen(null)).toBe(false);
    expect(ticketingOpen(undefined)).toBe(false);
    expect(holdSalesOpen(null)).toBe(false);
    expect(holdSalesOpen(undefined)).toBe(false);
  });

  it("schema migrations stay additive so the previous version reads them", () => {
    const schema = readFileSync(
      new URL("../src/schema.ts", import.meta.url), "utf8",
    );
    // No destructive DDL: a rollback never needs a DB rollback.
    expect(schema).not.toMatch(/DROP\s+(TABLE|COLUMN|INDEX)/i);
    expect(schema).not.toMatch(/\bRENAME\b/i);
    expect(schema).not.toMatch(/ALTER\s+TABLE[^;]*\bTYPE\b/i);
    expect(schema).toMatch(/CREATE TABLE IF NOT EXISTS/);
    expect(schema).toMatch(/ADD COLUMN IF NOT EXISTS/);
  });

  it("all flags off: new payment/ticketing writes 503, old transactions still process, flags on reopens", async () => {
    savedStaffEnv = process.env.SUPPORT_STAFF;
    process.env.SUPPORT_STAFF =
      `lead1:support_lead:${LEAD_TOKEN},agent1:support:${AGENT_TOKEN}`;
    const store = new InMemoryStore(configWithFlags(true, true, true));
    const provider = new FakeTicketingProvider("success");
    const server = createApp(store, undefined, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
      ticketingMode: "fake",
      ticketingProvider: provider,
    }).listen(0);
    servers.push(server);
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("no address");
    }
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
            ...(method === "POST"
              ? { "x-csrf-token": session.csrfToken } : {}),
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return {
          status: r.status,
          body: await r.json().catch(() => null) as any,
        };
      };
      return { call, sessionId: cookie.split("=")[1].split(".")[0] };
    };
    const support = async (
      method: string, path: string, body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${AGENT_TOKEN}`, ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    const ipn = async (payload: PaymentIpnSignedPayload) => {
      const r = await fetch(`${base}/api/v1/payment-gateway/ipn`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...payload, signature: signPaymentIpn(payload, SECRET),
        }),
      });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    const future = new Date(Date.now() + 14 * 864e5)
      .toISOString().slice(0, 10);
    let seq = 0;
    /** HELD order via the real HTTP flow; worker outcome simulated. */
    const heldOrder = async () => {
      const client = await newClient();
      const created = await client.call("POST", "/api/v1/flight-searches", {
        origin: "HAN", destination: "SGN", departureDate: future,
        passengers: { adults: 1, children: 0, infants: 0 },
        scenario: "success",
      });
      expect(created.status).toBe(202);
      const search = await client.call(
        "GET", `/api/v1/flight-searches/${created.body.searchId}`);
      const offer = search.body.offers[0];
      const quote = await client.call("POST", "/api/v1/flight-quotes", {
        searchId: created.body.searchId, offerId: offer.offerId,
        packageId: offer.farePackages[0].packageId,
      });
      expect(quote.status).toBe(201);
      const order = await client.call("POST", "/api/v1/orders", {
        quoteId: quote.body.quoteId,
        passengers: [{
          type: "ADT", firstName: "Van A", lastName: "Nguyen",
          dateOfBirth: "1990-01-01",
        }],
        contact: {
          name: "Nguyen Van A", email: "a@example.com",
          phone: "0901234567",
        },
        acceptedTerms: true,
      }, { "Idempotency-Key": `ota074-${++seq}` });
      expect(order.status).toBe(201);
      const record = await store.getOrder(
        order.body.orderId, client.sessionId);
      expect(record).not.toBeNull();
      record!.status = "HELD";
      record!.holdUntil = new Date(Date.now() + 60 * MIN).toISOString();
      record!.payBy = record!.holdUntil;
      record!.pnr = "FAKEPN";
      record!.holdCode = "FAKEPN";
      record!.legs = [{
        direction: "outbound", status: "HELD", pnr: "FAKEPN",
        passengerCount: 1,
        departureAt: record!.offer.departureAt ?? null,
        previousDepartureAt: null, scheduleChanged: false, reason: null,
      }];
      return { client, orderId: order.body.orderId as string };
    };
    const pay = async (
      client: Awaited<ReturnType<typeof newClient>>, orderId: string,
    ) => {
      const tx = await client.call(
        "POST", `/api/v1/orders/${orderId}/payment-transactions`, {});
      expect(tx.status).toBe(201);
      const paid = await ipn({
        merchantId: MERCHANT,
        paymentTransactionId: tx.body.paymentTransactionId,
        gatewayTransactionId: `fake-gw-074-${++seq}`,
        amountVnd: tx.body.amountVnd, currency: "VND", status: "PAID",
      });
      expect(paid.status).toBe(200);
      return tx.body;
    };
    const setFlags = (hold: boolean, payment: boolean, ticketing: boolean) => {
      (store as any).systemConfig = configWithFlags(hold, payment, ticketing);
    };

    // Before the rollback: A paid + ticketed, B held with an OPEN
    // unpaid session, C held with no session yet.
    const a = await heldOrder();
    const txA = await pay(a.client, a.orderId);
    expect((await support(
      "POST", `/api/v1/support/orders/${a.orderId}/claim`, {},
    )).status).toBe(200);
    const issued = await support(
      "POST", `/api/v1/support/orders/${a.orderId}/ticketing`,
      { paymentTransactionId: txA.paymentTransactionId },
      { "Idempotency-Key": "ota074-ticket-a" });
    expect(issued.status).toBe(201);
    expect(issued.body.status).toBe("TICKETED");

    const b = await heldOrder();
    const txB = await b.client.call(
      "POST", `/api/v1/orders/${b.orderId}/payment-transactions`, {});
    expect(txB.status).toBe(201);
    const c = await heldOrder();

    // Rollback: every flag off (order payment -> ticketing -> hold
    // per docs/release-rollback.md; state is what matters here).
    setFlags(false, false, false);
    const cfg = await a.client.call("GET", "/api/v1/system-config");
    expect(cfg.body.featureFlags)
      .toEqual({ hold: false, payment: false, ticketing: false });

    // Dangerous NEW writes are locked at the API, not only in the FE.
    const refusedTx = await c.client.call(
      "POST", `/api/v1/orders/${c.orderId}/payment-transactions`, {});
    expect(refusedTx.status).toBe(503);
    expect(refusedTx.body.code).toBe("PAYMENT_NOT_ACCEPTING");
    expect(store.paymentTransactionsFor(c.orderId)).toHaveLength(0);

    // Existing transactions keep processing: B's OPEN session is
    // reused (not recreated), its IPN still settles, status and
    // order lookup still answer.
    const reused = await b.client.call(
      "POST", `/api/v1/orders/${b.orderId}/payment-transactions`, {});
    expect(reused.status).toBe(200);
    expect(reused.body.reused).toBe(true);
    expect(reused.body.paymentTransactionId)
      .toBe(txB.body.paymentTransactionId);
    const settled = await ipn({
      merchantId: MERCHANT,
      paymentTransactionId: txB.body.paymentTransactionId,
      gatewayTransactionId: `fake-gw-074-${++seq}`,
      amountVnd: txB.body.amountVnd, currency: "VND", status: "PAID",
    });
    expect(settled.status).toBe(200);
    const status = await b.client.call(
      "GET", `/api/v1/orders/${b.orderId}/payment-status`);
    expect(status.status).toBe(200);
    expect(status.body.status).toBe("PAID");
    const viewA = await a.client.call("GET", `/api/v1/orders/${a.orderId}`);
    expect(viewA.status).toBe(200);
    expect(viewA.body.status).toBe("TICKETED");

    // Ticketing: a NEW claim for paid B is locked and the provider
    // is never called; replaying A's claim and reconciling A (old
    // attempt processing) still answer.
    expect((await support(
      "POST", `/api/v1/support/orders/${b.orderId}/claim`, {},
    )).status).toBe(200);
    const issueCallsBefore = provider.issueCalls;
    const refusedIssue = await support(
      "POST", `/api/v1/support/orders/${b.orderId}/ticketing`,
      { paymentTransactionId: txB.body.paymentTransactionId },
      { "Idempotency-Key": "ota074-ticket-b" });
    expect(refusedIssue.status).toBe(503);
    expect(refusedIssue.body.code).toBe("TICKETING_NOT_ACCEPTING");
    expect(provider.issueCalls).toBe(issueCallsBefore);
    const replay = await support(
      "POST", `/api/v1/support/orders/${a.orderId}/ticketing`,
      { paymentTransactionId: txA.paymentTransactionId },
      { "Idempotency-Key": "ota074-ticket-a" });
    expect(replay.status).toBe(200);
    expect(replay.body.duplicate).toBe(true);
    expect(replay.body.status).toBe("TICKETED");
    const reconciled = await support(
      "POST", `/api/v1/support/orders/${a.orderId}/ticketing/reconcile`, {});
    expect(reconciled.status).toBe(200);
    expect(reconciled.body.status).toBe("TICKETED");

    // Flags back on: the refused writes succeed with the same keys.
    setFlags(true, true, true);
    const txC = await c.client.call(
      "POST", `/api/v1/orders/${c.orderId}/payment-transactions`, {});
    expect(txC.status).toBe(201);
    const issuedB = await support(
      "POST", `/api/v1/support/orders/${b.orderId}/ticketing`,
      { paymentTransactionId: txB.body.paymentTransactionId },
      { "Idempotency-Key": "ota074-ticket-b" });
    expect(issuedB.status).toBe(201);
    expect(issuedB.body.status).toBe("TICKETED");
  });
});
