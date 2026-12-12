/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-062 (#63): ticketing + support QA matrix (fake provider).
 *
 * Combined failure modes the per-feature tests (OTA-056/057/059)
 * only cover in isolation: lost connection, missing documents,
 * multiple PNRs (round trip = one PNR per leg) and email failure.
 * Acceptance: never issue twice, never notify "tickets complete"
 * while a passenger/leg document is missing. Fake provider only —
 * no real ticket, no real email; all ids/secrets are fake values.
 * The worker-side email exhaustion case lives in
 * apps/worker/test/notify.test.ts; the matrix record is
 * docs/qa/ticketing-qa.md.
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
  type ProviderTicketDocument,
  type TicketingProvider,
  type TicketingProviderInput,
} from "../src/ticketing.js";

const MIN = 60_000;
const MERCHANT = "fake-merchant-062";
const SECRET = "fake-ipn-secret-062-test-only";
const LEAD_TOKEN = "fake-lead-token-062";
const AGENT1_TOKEN = "fake-agent1-token-062";
const AGENT2_TOKEN = "fake-agent2-token-062";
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
/** HELD + PAID order via the real HTTP flow; the worker outcome is
 *  simulated on the in-memory record (HELD + one PNR per leg). */
async function paidOrder(
  store: InMemoryStore,
  ctx: Awaited<ReturnType<typeof start>>,
  opts: { adults?: number; roundTrip?: boolean } = {},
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
  }, { "Idempotency-Key": `ota062-${Math.random()}` });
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
  const payload: PaymentIpnSignedPayload = {
    merchantId: MERCHANT,
    paymentTransactionId: tx.body.paymentTransactionId,
    gatewayTransactionId: `fake-gw-062-${++gatewayRefSeq}`,
    amountVnd: tx.body.amountVnd,
    currency: "VND",
    status: "PAID",
  };
  const paid = await ctx.ipn({
    ...payload, signature: signPaymentIpn(payload, SECRET),
  });
  expect(paid.status).toBe(200);
  return { client, order: order.body, record: record!, tx: tx.body };
}

/** Provider returning a malformed document set on issue and the
 *  exact full set on reconcile (documents exist provider-side,
 *  the first response was wrong/truncated). */
class MalformedThenFullProvider implements TicketingProvider {
  issueCalls = 0;
  reconcileCalls = 0;
  malformed: (full: ProviderTicketDocument[]) => ProviderTicketDocument[] =
    (full) => full;
  private full(input: TicketingProviderInput): ProviderTicketDocument[] {
    const docs: ProviderTicketDocument[] = [];
    let seq = 0;
    for (const direction of input.directions) {
      for (let i = 0; i < input.passengerCount; i++) {
        docs.push({
          passengerIndex: i, direction,
          documentNumber: `7380000000${String(++seq).padStart(3, "0")}`,
          status: "ISSUED",
        });
      }
    }
    return docs;
  }
  async issue(input: TicketingProviderInput) {
    this.issueCalls++;
    return {
      outcome: "ISSUED" as const,
      documents: this.malformed(this.full(input)),
    };
  }
  async reconcile(input: TicketingProviderInput) {
    this.reconcileCalls++;
    return { outcome: "ISSUED" as const, documents: this.full(input) };
  }
}

describe("OTA-062 ticketing + support QA matrix (#63)", () => {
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

  const claim = async (
    c: Awaited<ReturnType<typeof start>>, orderId: string, token = AGENT1_TOKEN,
  ) => {
    const res = await c.support(
      "POST", `/api/v1/support/orders/${orderId}/claim`, token, {});
    expect(res.status).toBe(200);
  };
  const issue = (
    c: Awaited<ReturnType<typeof start>>,
    orderId: string, txId: string, key: string, token = AGENT1_TOKEN,
  ) => c.support("POST", `/api/v1/support/orders/${orderId}/ticketing`, token,
    { paymentTransactionId: txId }, { "Idempotency-Key": key });
  const reconcile = (
    c: Awaited<ReturnType<typeof start>>, orderId: string, token = AGENT1_TOKEN,
  ) => c.support(
    "POST", `/api/v1/support/orders/${orderId}/ticketing/reconcile`, token, {});

  it("multi-PNR missing one document: no ticket, no notification, no customer 'complete'; reconcile completes exactly once", async () => {
    provider.scenario = "incomplete"; // 3 of 4 documents in the response
    const { client, order, record, tx } =
      await paidOrder(store, ctx, { adults: 2, roundTrip: true });
    await claim(ctx, order.orderId);
    const issueBefore = provider.issueCalls;
    const res = await issue(ctx, order.orderId, tx.paymentTransactionId, "ota062-mp-1");
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: "UNKNOWN", documents: [] });
    expect(record.status).toBe("HELD");
    // Missing a passenger document => no "tickets complete" email.
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(0);
    const view = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(view.body.status).toBe("HELD");
    expect(view.body.confirmation).toMatchObject({
      stage: "ticketing", ticketingStatus: "unknown", documents: [],
    });
    // Second initiator + same-key replay while UNKNOWN: provider untouched.
    const second = await issue(
      ctx, order.orderId, tx.paymentTransactionId, "ota062-mp-2", LEAD_TOKEN);
    expect(second.status).toBe(409);
    const replay = await issue(ctx, order.orderId, tx.paymentTransactionId, "ota062-mp-1");
    expect(replay.body).toMatchObject({ status: "UNKNOWN", duplicate: true });
    expect(provider.issueCalls).toBe(issueBefore + 1);
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(0);

    const rec = await reconcile(ctx, order.orderId);
    expect(rec.status).toBe(200);
    expect(rec.body.status).toBe("TICKETED");
    expect(rec.body.documents).toHaveLength(4);
    expect(new Set(rec.body.documents.map(
      (d: any) => `${d.direction}:${d.passengerIndex}`)).size).toBe(4);
    expect(record.status).toBe("TICKETED");
    const queued = store.ticketNotificationsFor(order.orderId);
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.documentsMasked).toHaveLength(4);
    const done = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(done.body.confirmation.stage).toBe("ticketed");
    expect(done.body.confirmation.documents).toHaveLength(4);

    // Email-failure defence: even if that email never arrives, no
    // path re-issues — replay/reconcile/new initiation all stop at
    // the existing version and queue nothing twice.
    const recAgain = await reconcile(ctx, order.orderId);
    expect(recAgain.body).toMatchObject({ status: "TICKETED", duplicate: true });
    const replay2 = await issue(ctx, order.orderId, tx.paymentTransactionId, "ota062-mp-1");
    expect(replay2.body).toMatchObject({ status: "TICKETED", duplicate: true });
    const third = await issue(
      ctx, order.orderId, tx.paymentTransactionId, "ota062-mp-3", LEAD_TOKEN);
    expect(third.status).toBe(409);
    expect(provider.issueCalls).toBe(issueBefore + 1);
    expect(store.ticketingAttemptsFor(order.orderId)).toHaveLength(1);
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(1);
    const events = await store.listOrderEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "TICKETING_TICKETED")).toHaveLength(1);
    expect(JSON.stringify(events)).not.toMatch(/\d{13}/);
  });

  it("lost connection multi-PNR + concurrent reconcile x2: one issuance, one event, one notification", async () => {
    const slow = new FakeTicketingProvider("timeout-issued");
    const delayed: TicketingProvider = {
      issue: (input) => slow.issue(input),
      reconcile: async (input) => {
        await new Promise((r) => setTimeout(r, 60));
        return slow.reconcile(input);
      },
    };
    const localStore = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
    const local = await start(localStore, {
      paymentGatewayMode: "fake",
      paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
      ticketingMode: "fake",
      ticketingProvider: delayed,
    });
    const { client, order, record, tx } =
      await paidOrder(localStore, local, { adults: 2, roundTrip: true });
    await claim(local, order.orderId);
    const res = await issue(local, order.orderId, tx.paymentTransactionId, "ota062-lc-1");
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("UNKNOWN");
    expect(record.status).toBe("HELD"); // never guessed
    expect(localStore.ticketNotificationsFor(order.orderId)).toHaveLength(0);
    const [a, b] = await Promise.all([
      reconcile(local, order.orderId, AGENT1_TOKEN),
      reconcile(local, order.orderId, LEAD_TOKEN),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.status).toBe("TICKETED");
    expect(b.body.status).toBe("TICKETED");
    expect(a.body.attemptId).toBe(b.body.attemptId);
    expect(a.body.documents).toHaveLength(4);
    expect(slow.issueCalls).toBe(1); // reconcile never issues
    expect(localStore.ticketingAttemptsFor(order.orderId)).toHaveLength(1);
    expect(localStore.ticketNotificationsFor(order.orderId)).toHaveLength(1);
    const events = await localStore.listOrderEvents(order.orderId, client.sessionId);
    expect(events.filter((e) => e.type === "TICKETING_TICKETED")).toHaveLength(1);
    expect(record.status).toBe("TICKETED");
  });

  it("malformed document sets never ticket or notify; reconcile with the exact set does", async () => {
    const variants: Array<{
      name: string;
      malformed: (full: ProviderTicketDocument[]) => ProviderTicketDocument[];
    }> = [
      {
        name: "missing return leg entirely",
        malformed: (full) => full.filter((d) => d.direction === "outbound"),
      },
      {
        name: "duplicate passenger replacing the other passenger",
        malformed: (full) => full.map((d) =>
          d.direction === "outbound" && d.passengerIndex === 1
            ? { ...d, passengerIndex: 0, documentNumber: "7380000000999" }
            : d),
      },
      {
        name: "extra document beyond the party",
        malformed: (full) => [...full, {
          passengerIndex: 0, direction: "outbound" as const,
          documentNumber: "7380000000888", status: "ISSUED" as const,
        }],
      },
      {
        name: "same document number on both legs",
        malformed: (full) => full.map((d) =>
          d.direction === "return" && d.passengerIndex === 0
            ? { ...d, documentNumber: full[0].documentNumber }
            : d),
      },
    ];
    for (const [index, variant] of variants.entries()) {
      const malformedProvider = new MalformedThenFullProvider();
      malformedProvider.malformed = variant.malformed;
      const localStore = new InMemoryStore({ ...DEFAULT_SYSTEM_CONFIG, featureFlags: { hold: true, payment: true, ticketing: true } });
      const local = await start(localStore, {
        paymentGatewayMode: "fake",
        paymentGatewayIpn: { merchantId: MERCHANT, secret: SECRET },
        ticketingMode: "fake",
        ticketingProvider: malformedProvider,
      });
      const { client, order, record, tx } =
        await paidOrder(localStore, local, { adults: 2, roundTrip: true });
      await claim(local, order.orderId);
      const res = await issue(
        local, order.orderId, tx.paymentTransactionId, `ota062-mf-${index}`);
      expect(res.status, variant.name).toBe(202);
      expect(res.body, variant.name)
        .toMatchObject({ status: "UNKNOWN", documents: [] });
      expect(record.status, variant.name).toBe("HELD");
      expect(localStore.ticketNotificationsFor(order.orderId), variant.name)
        .toHaveLength(0);
      const view = await client.call("GET", `/api/v1/orders/${order.orderId}`);
      expect(view.body.confirmation, variant.name).toMatchObject({
        stage: "ticketing", documents: [],
      });
      const rec = await reconcile(local, order.orderId);
      expect(rec.body.status, variant.name).toBe("TICKETED");
      expect(rec.body.documents, variant.name).toHaveLength(4);
      expect(malformedProvider.issueCalls, variant.name).toBe(1);
      expect(localStore.ticketNotificationsFor(order.orderId), variant.name)
        .toHaveLength(1);
    }
  });

  it("support scope: non-assignee cannot reconcile (403 + DENIED audit, provider untouched); lead can", async () => {
    provider.scenario = "timeout-issued";
    const { order, record, tx } = await paidOrder(store, ctx, { adults: 2 });
    await claim(ctx, order.orderId);
    const res = await issue(ctx, order.orderId, tx.paymentTransactionId, "ota062-sc-1");
    expect(res.body.status).toBe("UNKNOWN");
    const reconcileBefore = provider.reconcileCalls;
    const denied = await reconcile(ctx, order.orderId, AGENT2_TOKEN);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("SUPPORT_FORBIDDEN");
    expect(provider.reconcileCalls).toBe(reconcileBefore);
    expect(record.status).toBe("HELD");
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(0);
    const deniedAudit = store.supportAuditLog().filter(
      (e) => e.action === "DENIED" && e.orderId === order.orderId &&
        e.detail.attempted === "TICKETING_RECONCILE");
    expect(deniedAudit).toHaveLength(1);
    const rec = await reconcile(ctx, order.orderId, LEAD_TOKEN);
    expect(rec.body.status).toBe("TICKETED");
    expect(store.ticketNotificationsFor(order.orderId)).toHaveLength(1);
  });
});
