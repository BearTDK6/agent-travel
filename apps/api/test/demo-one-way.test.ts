/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-010 (#11) — demo một chiều HAN→SGN bằng dữ liệu giả.
 * Acceptance: từ HAN đến SGN tạo đúng một đơn giả (double-submit/retry
 * không tạo trùng), tải lại vẫn xem được trong cùng phiên; bằng chứng
 * kiểm thử đã làm sạch (khách giả, không PII/PNR thật, không gọi
 * BGT/thanh toán thật — FakeFlightProvider + InMemoryStore).
 * "Tải lại" ở tầng API = GET lại đơn bằng cùng cookie phiên khách;
 * khôi phục hash route phía FE được chứng minh ở
 * apps/web/test/demo-one-way.test.ts.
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
    Promise<{ status: number; body: any }>;
}

async function newClient(): Promise<Client> {
  const res = await fetch(`${base}/api/v1/session`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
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
      return { status: r.status, body: await r.json().catch(() => null) };
    },
  };
}

const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

describe("OTA-010 demo một chiều HAN→SGN (dữ liệu giả)", () => {
  it("đúng một đơn giả dù double-submit/retry, tải lại cùng phiên vẫn xem được", async () => {
    const client = await newClient();

    // Tìm chuyến một chiều HAN→SGN, kịch bản thành công của fake provider.
    const created = await client.call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: futureDate(),
      passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
    });
    expect(created.status).toBe(202);
    const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
    expect(search.status).toBe(200);
    expect(search.body.offers.length).toBeGreaterThan(0);
    for (const offer of search.body.offers) {
      expect(offer.origin).toBe("HAN");
      expect(offer.destination).toBe("SGN");
      expect(offer.tripType).toBe("OW");
    }
    const offer = search.body.offers[0];
    const pkg = offer.farePackages[0];
    const quoteRes = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId, offerId: offer.offerId, packageId: pkg.packageId,
    });
    expect(quoteRes.status).toBe(201);
    const quote = quoteRes.body;
    expect(quote.status).toBe("ACTIVE");

    // Double-submit song song (double-click) cùng Idempotency-Key + retry
    // sau đó: cả ba lần phải trả về cùng một đơn, không tạo đơn thứ hai.
    const body = {
      quoteId: quote.quoteId,
      expectedTotalPriceVnd: quote.totalPriceVnd,
      passengers: [
        { type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" },
      ],
      contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
      acceptedTerms: true,
    };
    const [first, second] = await Promise.all([
      client.call("POST", "/api/v1/orders", body, { "Idempotency-Key": "ota010-order" }),
      client.call("POST", "/api/v1/orders", body, { "Idempotency-Key": "ota010-order" }),
    ]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.orderId).toBe(first.body.orderId);
    const retry = await client.call("POST", "/api/v1/orders", body,
      { "Idempotency-Key": "ota010-order" });
    expect(retry.status).toBe(201);
    expect(retry.body.orderId).toBe(first.body.orderId);
    const orderId = first.body.orderId as string;

    // Key khác trên cùng quote (vd remount checkout) không tạo được đơn nữa.
    const otherKey = await client.call("POST", "/api/v1/orders", body,
      { "Idempotency-Key": "ota010-order-other" });
    expect(otherKey.status).toBe(409);
    expect(otherKey.body.code).toBe("QUOTE_ALREADY_USED");

    // Double book cùng key: đúng một hold command + một BOOK_INITIATED.
    const commandsBefore = store.commandCount();
    const [book1, book2] = await Promise.all([
      client.call("POST", `/api/v1/orders/${orderId}/book`, {},
        { "Idempotency-Key": "ota010-book" }),
      client.call("POST", `/api/v1/orders/${orderId}/book`, {},
        { "Idempotency-Key": "ota010-book" }),
    ]);
    expect(book1.status).toBe(202);
    expect(book2.status).toBe(202);
    expect(book1.body.orderId).toBe(orderId);
    expect(book2.body.orderId).toBe(orderId);
    expect(store.commandCount()).toBe(commandsBefore + 1);
    const events = await store.listOrderEvents(orderId, client.sessionId);
    expect(events.map((e) => e.type)).toEqual(["ORDER_CREATED", "BOOK_INITIATED"]);
    // Bằng chứng đã làm sạch: event log không chứa PII của khách giả.
    const dump = JSON.stringify(events);
    for (const pii of ["a@example.com", "0901234567", "1990-01-01", "Nguyen Van A"]) {
      expect(dump).not.toContain(pii);
    }

    // Tải lại trong cùng phiên: GET lại đơn (chỉ đọc) vẫn thấy đúng đơn
    // HAN→SGN đó, và việc đọc lại không sinh thêm command/event nào.
    const reloaded = await client.call("GET", `/api/v1/orders/${orderId}`);
    expect(reloaded.status).toBe(200);
    expect(reloaded.body.orderId).toBe(orderId);
    expect(reloaded.body.offer.origin).toBe("HAN");
    expect(reloaded.body.offer.destination).toBe("SGN");
    expect(reloaded.body.totalPriceVnd).toBe(quote.totalPriceVnd);
    const reloadedAgain = await client.call("GET", `/api/v1/orders/${orderId}`);
    expect(reloadedAgain.status).toBe(200);
    expect(reloadedAgain.body.orderId).toBe(orderId);
    expect(store.commandCount()).toBe(commandsBefore + 1);
    expect(await store.listOrderEvents(orderId, client.sessionId)).toHaveLength(2);

    // Phiên khác không xem được đơn này (cùng phiên mới xem được).
    const stranger = await newClient();
    const foreign = await stranger.call("GET", `/api/v1/orders/${orderId}`);
    expect(foreign.status).toBe(404);
  });
});
