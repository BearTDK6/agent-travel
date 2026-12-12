/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-040 (TC-26/TC-27): lookup by order code/PNR + contact, one-time
 * OTP, limited read grant. The capturing sender stands in for the
 * email/SMS provider that does not exist yet; the default outbox path
 * is covered by the Postgres probe.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";

let server: Server;
let base: string;
let store: InMemoryStore;
const sent: { challengeId: string; channel: string; destination: string; otp: string }[] = [];

beforeAll(async () => {
  store = new InMemoryStore();
  server = createApp(store, undefined, {
    otpSender: { async send(input) { sent.push(input); } },
  }).listen(0);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => server.close());

interface Client {
  call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    Promise<{ status: number; body: any }>;
}
async function newClient(): Promise<Client> {
  const res = await fetch(`${base}/api/v1/session`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await res.json();
  return {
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
      return { status: r.status, body: await r.json().catch(() => null) };
    },
  };
}

const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);
let seq = 0;
async function makeOrder(contact = { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" }) {
  const owner = await newClient();
  const created = await owner.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
  });
  const search = await owner.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const quote = await owner.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  const order = await owner.call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId,
    passengers: [{ type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" }],
    contact, acceptedTerms: true,
  }, { "Idempotency-Key": `ota040-order-${++seq}` });
  expect(order.status).toBe(201);
  return order.body;
}
const lastOtp = () => sent[sent.length - 1].otp;
const wrongOtp = () => (lastOtp() === "000000" ? "000001" : "000000");

describe("OTA-040 order lookup (TC-26/TC-27)", () => {
  it("code + contact -> OTP -> limited read grant for exactly that order", async () => {
    const order = await makeOrder();
    const device = await newClient(); // a different device/session
    const before = sent.length;
    const challenge = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: order.orderCode.toLowerCase(), contact: "A@Example.com",
    });
    expect(challenge.status).toBe(202);
    expect(sent.length).toBe(before + 1);
    expect(sent[sent.length - 1].destination).toBe("a@example.com");
    expect(JSON.stringify(challenge.body)).not.toContain(lastOtp());

    const verified = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: challenge.body.challengeId, otp: lastOtp(),
    });
    expect(verified.status).toBe(200);
    expect(verified.body.scope).toBe("ORDER_READ");
    expect(verified.body.orderCode).toBe(order.orderCode);

    const view = await device.call("GET", "/api/v1/order-lookup/order", undefined, {
      "x-lookup-grant": verified.body.grant,
    });
    expect(view.status).toBe(200);
    expect(view.body.orderCode).toBe(order.orderCode);
    expect(view.body.contactMasked).toBe("a***@example.com");
    expect(view.body.actions).toEqual([]);
    expect(JSON.stringify(view.body)).not.toContain("1990-01-01");
    expect(JSON.stringify(view.body)).not.toContain("0901234567");

    // One-time OTP: the same code never verifies twice.
    const replay = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: challenge.body.challengeId, otp: lastOtp(),
    });
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe("LOOKUP_FAILED");

    // The grant is bound to the proving session, not a bearer for anyone.
    const stranger = await newClient();
    const stolen = await stranger.call("GET", "/api/v1/order-lookup/order", undefined, {
      "x-lookup-grant": verified.body.grant,
    });
    expect(stolen.status).toBe(401);
  });

  it("anti-enumeration: match, wrong contact, unknown code, malformed all answer alike, only match sends", async () => {
    const order = await makeOrder({ name: "B", email: "b@example.com", phone: "0902222333" });
    const device = await newClient();
    const before = sent.length;
    const answers = [];
    for (const payload of [
      { code: order.orderCode, contact: "wrong@example.com" },
      { code: "OTANOPE99", contact: "b@example.com" },
      { code: "!!", contact: "not-a-contact" },
      { code: order.orderCode, contact: "b@example.com" },
    ]) {
      const r = await device.call("POST", "/api/v1/order-lookup/challenges", payload);
      expect(r.status).toBe(202);
      answers.push(r.body);
    }
    expect(sent.length).toBe(before + 1); // only the real match
    for (const body of answers) {
      expect(Object.keys(body).sort()).toEqual(["challengeId", "expiresAt", "message"]);
      expect(body.message).toBe(answers[0].message);
    }
    // Decoy challenges fail verify exactly like a wrong OTP.
    const decoy = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: answers[0].challengeId, otp: "123456",
    });
    const wrong = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: answers[3].challengeId, otp: wrongOtp(),
    });
    expect(decoy.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(decoy.body.code).toBe(wrong.body.code);
    expect(decoy.body.message).toBe(wrong.body.message);
  });

  it("phone contact works (+84 folded) and PNR lookup finds the order", async () => {
    const order = await makeOrder({ name: "C", email: "c@example.com", phone: "0903333444" });
    (store as any).orders.get(order.orderId).pnr = "XYZ789";
    const device = await newClient();
    const challenge = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: "xyz-789", contact: "+84 903 333 444",
    });
    expect(challenge.status).toBe(202);
    expect(sent[sent.length - 1].channel).toBe("phone");
    const verified = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: challenge.body.challengeId, otp: lastOtp(),
    });
    expect(verified.status).toBe(200);
    expect(verified.body.orderCode).toBe(order.orderCode);
  });

  it("shared PNR: contact must single out one order; ambiguous match sends nothing", async () => {
    const contact = { name: "D", email: "d@example.com", phone: "0904444555" };
    const one = await makeOrder(contact);
    const two = await makeOrder({ name: "E", email: "e@example.com", phone: "0905555666" });
    (store as any).orders.get(one.orderId).pnr = "SHARE1";
    (store as any).orders.get(two.orderId).pnr = "SHARE1";
    const device = await newClient();
    const before = sent.length;
    const singled = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: "SHARE1", contact: "e@example.com",
    });
    expect(sent.length).toBe(before + 1);
    const verified = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: singled.body.challengeId, otp: lastOtp(),
    });
    expect(verified.body.orderCode).toBe(two.orderCode); // never the other order

    // Same contact on both orders sharing a code -> ambiguous -> no OTP.
    const three = await makeOrder(contact);
    (store as any).orders.get(three.orderId).pnr = "SHARE1";
    const ambiguous = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: "SHARE1", contact: "d@example.com",
    });
    expect(ambiguous.status).toBe(202);
    expect(sent.length).toBe(before + 1);
  });

  it("attempt limit, resend supersedes, send limit — all generic", async () => {
    const order = await makeOrder({ name: "F", email: "f@example.com", phone: "0906666777" });
    const device = await newClient();
    const first = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: order.orderCode, contact: "f@example.com",
    });
    const firstOtp = lastOtp();
    for (let i = 0; i < 5; i++) {
      const r = await device.call("POST", "/api/v1/order-lookup/verify", {
        challengeId: first.body.challengeId, otp: wrongOtp(),
      });
      expect(r.status).toBe(401);
    }
    const exhausted = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: first.body.challengeId, otp: firstOtp,
    });
    expect(exhausted.status).toBe(401);

    const second = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: order.orderCode, contact: "f@example.com",
    });
    const secondOtp = lastOtp();
    const third = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: order.orderCode, contact: "f@example.com",
    });
    // Resend superseded the second challenge.
    const stale = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: second.body.challengeId, otp: secondOtp,
    });
    expect(stale.status).toBe(401);
    // 3 challenges for this code+contact in the window: the 4th sends
    // nothing but still answers the same generic 202.
    const before = sent.length;
    const limited = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: order.orderCode, contact: "f@example.com",
    });
    expect(limited.status).toBe(202);
    expect(limited.body.message).toBe(third.body.message);
    expect(sent.length).toBe(before);
    // The still-live third challenge verifies.
    const ok = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: third.body.challengeId, otp: lastOtp(),
    });
    expect(ok.status).toBe(200);
  });

  it("resend via the other contact channel supersedes the earlier OTP", async () => {
    const order = await makeOrder({ name: "G", email: "g@example.com", phone: "0907777888" });
    const device = await newClient();
    const byPhone = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: order.orderCode, contact: "0907777888",
    });
    const phoneOtp = lastOtp();
    const byEmail = await device.call("POST", "/api/v1/order-lookup/challenges", {
      code: order.orderCode, contact: "g@example.com",
    });
    const emailOtp = lastOtp();
    // Only the newest OTP for the order can verify, whichever channel sent it.
    const stale = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: byPhone.body.challengeId, otp: phoneOtp,
    });
    expect(stale.status).toBe(401);
    const ok = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: byEmail.body.challengeId, otp: emailOtp,
    });
    expect(ok.status).toBe(200);
  });

  it("missing fields 400; no grant 401; garbage challengeId generic 401", async () => {
    const device = await newClient();
    expect((await device.call("POST", "/api/v1/order-lookup/challenges", { code: "OTA1" })).status).toBe(400);
    expect((await device.call("GET", "/api/v1/order-lookup/order")).status).toBe(401);
    const garbage = await device.call("POST", "/api/v1/order-lookup/verify", {
      challengeId: "not-a-uuid", otp: "123456",
    });
    expect(garbage.status).toBe(401);
    expect(garbage.body.code).toBe("LOOKUP_FAILED");
  });
});
