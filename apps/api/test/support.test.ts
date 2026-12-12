/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-042 (#43): support console backend — staff bearer auth, masked
 * search/detail, claim/release/note/sync scoped to the assignee (lead
 * may act on any case), full audit, and no book route at all.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";

const LEAD_TOKEN = "lead-token-0123456789abcdef";
const AGENT1_TOKEN = "agent1-token-0123456789abcdef";
const AGENT2_TOKEN = "agent2-token-0123456789abcdef";
const STAFF_ENV =
  `lead1:support_lead:${LEAD_TOKEN},agent1:support:${AGENT1_TOKEN},agent2:support:${AGENT2_TOKEN}`;

let server: Server;
let base: string;
let store: InMemoryStore;
let savedEnv: string | undefined;

beforeAll(async () => {
  savedEnv = process.env.SUPPORT_STAFF;
  process.env.SUPPORT_STAFF = STAFF_ENV;
  store = new InMemoryStore();
  server = createApp(store).listen(0);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => {
  server.close();
  if (savedEnv === undefined) delete process.env.SUPPORT_STAFF;
  else process.env.SUPPORT_STAFF = savedEnv;
});

async function support(
  method: string, path: string, token?: string, body?: unknown,
): Promise<{ status: number; body: any }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);
let seq = 0;
async function makeOrder(book = false) {
  const sessionRes = await fetch(`${base}/api/v1/session`);
  const cookie = (sessionRes.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await sessionRes.json();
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
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const created = await call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
  });
  const search = await call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const quote = await call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  const order = await call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId,
    passengers: [{ type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" }],
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    acceptedTerms: true,
  }, { "Idempotency-Key": `ota042-order-${++seq}` });
  expect(order.status).toBe(201);
  if (book) {
    const booked = await call("POST", `/api/v1/orders/${order.body.orderId}/book`, {},
      { "Idempotency-Key": `ota042-book-${seq}` });
    expect(booked.status).toBe(202);
  }
  return order.body;
}

describe("OTA-042 support console (#43)", () => {
  it("fail closed: no/invalid SUPPORT_STAFF -> 503, bad/missing token -> 401 + AUTH_DENIED audit", async () => {
    const order = await makeOrder();
    delete process.env.SUPPORT_STAFF;
    try {
      const unconfigured = await support("GET", `/api/v1/support/orders?code=${order.orderCode}`, LEAD_TOKEN);
      expect(unconfigured.status).toBe(503);
      expect(unconfigured.body.code).toBe("SUPPORT_NOT_CONFIGURED");
      process.env.SUPPORT_STAFF = "not-a-valid-entry";
      const invalid = await support("GET", `/api/v1/support/orders?code=${order.orderCode}`, LEAD_TOKEN);
      expect(invalid.status).toBe(503);
    } finally {
      process.env.SUPPORT_STAFF = STAFF_ENV;
    }
    const before = store.supportAuditLog().filter((e) => e.action === "AUTH_DENIED").length;
    expect((await support("GET", `/api/v1/support/orders?code=${order.orderCode}`)).status).toBe(401);
    expect((await support("GET", `/api/v1/support/orders?code=${order.orderCode}`, "wrong-token-0123456789")).status).toBe(401);
    const denied = store.supportAuditLog().filter((e) => e.action === "AUTH_DENIED");
    expect(denied.length).toBe(before + 2);
    expect(denied[denied.length - 1].actor).toBe("unknown");
  });

  it("search needs an allowed criterion: none -> 400, unknown param -> 400, bad status/assignee/date -> 400", async () => {
    expect((await support("GET", "/api/v1/support/orders", AGENT1_TOKEN)).status).toBe(400);
    expect((await support("GET", "/api/v1/support/orders?email=a@example.com", AGENT1_TOKEN)).status).toBe(400);
    expect((await support("GET", "/api/v1/support/orders?status=NOPE", AGENT1_TOKEN)).status).toBe(400);
    expect((await support("GET", "/api/v1/support/orders?assignee=agent2", AGENT1_TOKEN)).status).toBe(400);
    expect((await support("GET", "/api/v1/support/orders?createdFrom=not-a-date", AGENT1_TOKEN)).status).toBe(400);
    expect((await support("GET", "/api/v1/support/orders?createdFrom=2999-01-02&createdTo=2999-01-01", AGENT1_TOKEN)).status).toBe(400);
  });

  it("search by code/PNR is masked: no DOB, full contact or full PNR; actions never contain book", async () => {
    const order = await makeOrder(true);
    (store as any).orders.get(order.orderId).pnr = "XYZ789";
    // OTA-047: deadline + last provider check ride along in the masked
    // view so the console can sort by deadline / show "kiểm tra cuối".
    (store as any).orders.get(order.orderId).payBy = "2030-01-01T00:00:00.000Z";
    (store as any).orders.get(order.orderId).lastRetrievedAt = "2026-12-12T01:02:03.000Z";
    for (const code of [order.orderCode.toLowerCase(), "xyz789"]) {
      const r = await support("GET", `/api/v1/support/orders?code=${code}`, AGENT1_TOKEN);
      expect(r.status).toBe(200);
      expect(r.body.count).toBe(1);
      const item = r.body.orders[0];
      expect(item.orderId).toBe(order.orderId);
      expect(item.route).toEqual({ origin: "HAN", destination: "SGN" });
      expect(item.departureDate).toBe(futureDate());
      expect(item.pnrMasked).toBe("X***9");
      expect(item.contactMasked).toBe("a***@example.com");
      expect(item.passengers).toEqual([{ type: "ADT", nameMasked: "N*** V***" }]);
      expect(item.assignee).toBeNull();
      expect(item.payBy).toBe("2030-01-01T00:00:00.000Z");
      expect(item.lastRetrievedAt).toBe("2026-12-12T01:02:03.000Z");
      expect(item.actions).toEqual(["claim", "note", "sync", "release"]);
      expect(item.actions).not.toContain("book");
      const json = JSON.stringify(r.body);
      expect(json).not.toContain("1990-01-01");
      expect(json).not.toContain("a@example.com");
      expect(json).not.toContain("0901234567");
      expect(json).not.toContain("XYZ789");
      expect(json).not.toContain("Nguyen");
    }
    // Audit holds criteria types + code hash + count, never the raw code.
    const searches = store.supportAuditLog().filter((e) => e.action === "SEARCH");
    const last = searches[searches.length - 1];
    expect(last.actor).toBe("agent1");
    expect(last.detail.criteria).toEqual(["code"]);
    expect(last.detail.resultCount).toBe(1);
    expect(JSON.stringify(last.detail)).not.toContain("XYZ789");
    expect(JSON.stringify(last.detail)).not.toContain(order.orderCode);
  });

  it("claim conflict 409, lead reassigns, note scope 403 + DENIED audit, assignee note ok", async () => {
    const order = await makeOrder(true);
    const claim = await support("POST", `/api/v1/support/orders/${order.orderId}/claim`, AGENT1_TOKEN);
    expect(claim.status).toBe(200);
    expect(claim.body).toMatchObject({ assignee: "agent1", previousAssignee: null });
    // Re-claim by the same staff member is a keep, not a conflict.
    expect((await support("POST", `/api/v1/support/orders/${order.orderId}/claim`, AGENT1_TOKEN)).status).toBe(200);
    const conflict = await support("POST", `/api/v1/support/orders/${order.orderId}/claim`, AGENT2_TOKEN);
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("SUPPORT_CASE_CLAIMED");

    const deniedBefore = store.supportAuditLog().filter((e) => e.action === "DENIED").length;
    const noteDenied = await support("POST", `/api/v1/support/orders/${order.orderId}/notes`, AGENT2_TOKEN,
      { body: "khách gọi lại" });
    expect(noteDenied.status).toBe(403);
    const denied = store.supportAuditLog().filter((e) => e.action === "DENIED");
    expect(denied.length).toBe(deniedBefore + 1);
    expect(denied[denied.length - 1]).toMatchObject({
      actor: "agent2", orderId: order.orderId, detail: { attempted: "NOTE" },
    });

    const note = await support("POST", `/api/v1/support/orders/${order.orderId}/notes`, AGENT1_TOKEN,
      { body: "đã gọi khách, chờ xác nhận" });
    expect(note.status).toBe(201);
    expect(note.body.note.author).toBe("agent1");
    // Note body never enters the audit detail.
    const noteAudit = store.supportAuditLog().filter((e) => e.action === "NOTE").pop();
    expect(JSON.stringify(noteAudit?.detail)).not.toContain("đã gọi khách");

    const reassign = await support("POST", `/api/v1/support/orders/${order.orderId}/claim`, LEAD_TOKEN);
    expect(reassign.status).toBe(200);
    expect(reassign.body).toMatchObject({ assignee: "lead1", previousAssignee: "agent1" });
    expect(store.supportAuditLog().some(
      (e) => e.action === "REASSIGN" && e.actor === "lead1" && e.orderId === order.orderId,
    )).toBe(true);

    // Detail shows notes + masked view, and is audited as VIEW.
    const detail = await support("GET", `/api/v1/support/orders/${order.orderId}`, AGENT2_TOKEN);
    expect(detail.status).toBe(200);
    expect(detail.body.assignee).toBe("lead1");
    expect(detail.body.notes).toHaveLength(1);
    expect(JSON.stringify(detail.body)).not.toContain("1990-01-01");
    expect(store.supportAuditLog().some(
      (e) => e.action === "VIEW" && e.actor === "agent2" && e.orderId === order.orderId,
    )).toBe(true);

    // Note validation: empty / oversized -> 400.
    expect((await support("POST", `/api/v1/support/orders/${order.orderId}/notes`, LEAD_TOKEN, { body: "  " })).status).toBe(400);
    expect((await support("POST", `/api/v1/support/orders/${order.orderId}/notes`, LEAD_TOKEN, { body: "x".repeat(2001) })).status).toBe(400);
  });

  it("sync queues a retrieve and dedupes; DRAFT sync 422; non-assignee sync 403", async () => {
    const order = await makeOrder(true); // PENDING after book
    await support("POST", `/api/v1/support/orders/${order.orderId}/claim`, AGENT1_TOKEN);
    expect((await support("POST", `/api/v1/support/orders/${order.orderId}/sync`, AGENT2_TOKEN)).status).toBe(403);
    const first = await support("POST", `/api/v1/support/orders/${order.orderId}/sync`, AGENT1_TOKEN);
    expect(first.status).toBe(202);
    expect(first.body.status).toBe("PENDING");
    const second = await support("POST", `/api/v1/support/orders/${order.orderId}/sync`, AGENT1_TOKEN);
    expect(second.status).toBe(202);
    expect(second.body.retrieveId).toBe(first.body.retrieveId); // deduped, no second queue

    const draft = await makeOrder();
    await support("POST", `/api/v1/support/orders/${draft.orderId}/claim`, AGENT1_TOKEN);
    const draftSync = await support("POST", `/api/v1/support/orders/${draft.orderId}/sync`, AGENT1_TOKEN);
    expect(draftSync.status).toBe(422);
    expect(draftSync.body.code).toBe("NOT_BOOKED");
  });

  it("release: other staff 403, lead ok, then unassigned search finds it; assignee release ok", async () => {
    const order = await makeOrder(true);
    await support("POST", `/api/v1/support/orders/${order.orderId}/claim`, AGENT1_TOKEN);
    expect((await support("POST", `/api/v1/support/orders/${order.orderId}/release`, AGENT2_TOKEN)).status).toBe(403);
    const byLead = await support("POST", `/api/v1/support/orders/${order.orderId}/release`, LEAD_TOKEN);
    expect(byLead.status).toBe(200);
    expect(byLead.body).toMatchObject({ assignee: null, previousAssignee: "agent1" });

    const unassigned = await support("GET",
      `/api/v1/support/orders?code=${order.orderCode}&assignee=unassigned`, AGENT2_TOKEN);
    expect(unassigned.body.count).toBe(1);
    const mine = await support("GET", "/api/v1/support/orders?assignee=me", AGENT2_TOKEN);
    expect(mine.body.orders.every((o: any) => o.assignee === "agent2")).toBe(true);
    expect(mine.body.orders.some((o: any) => o.orderId === order.orderId)).toBe(false);

    await support("POST", `/api/v1/support/orders/${order.orderId}/claim`, AGENT2_TOKEN);
    const own = await support("POST", `/api/v1/support/orders/${order.orderId}/release`, AGENT2_TOKEN);
    expect(own.status).toBe(200);
    expect(own.body.previousAssignee).toBe("agent2");
  });

  it("status + created range filters; unknown order 404; no book route (404)", async () => {
    const order = await makeOrder(true);
    const byStatus = await support("GET",
      `/api/v1/support/orders?code=${order.orderCode}&status=PENDING`, AGENT1_TOKEN);
    expect(byStatus.body.count).toBe(1);
    const wrongStatus = await support("GET",
      `/api/v1/support/orders?code=${order.orderCode}&status=HELD`, AGENT1_TOKEN);
    expect(wrongStatus.body.count).toBe(0);
    const future = new Date(Date.now() + 3600_000).toISOString();
    const byDate = await support("GET",
      `/api/v1/support/orders?code=${order.orderCode}&createdFrom=${encodeURIComponent(future)}`, AGENT1_TOKEN);
    expect(byDate.body.count).toBe(0);

    const missing = await support("GET",
      "/api/v1/support/orders/00000000-0000-4000-8000-000000000000", AGENT1_TOKEN);
    expect(missing.status).toBe(404);
    // Support can never re-book: the route does not exist, even for a lead.
    const book = await support("POST", `/api/v1/support/orders/${order.orderId}/book`, LEAD_TOKEN, {});
    expect(book.status).toBe(404);
  });
});
