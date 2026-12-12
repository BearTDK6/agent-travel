/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { fakeOffers, filterOffersByCriteria, increasedPrice, payloadHash, pricePackage } from "../src/domain.js";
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
  cookie: string;
  csrfToken: string;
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
  expect(session.serverTime).toBeTruthy();
  expect(setCookie).toContain("HttpOnly");
  return {
    cookie,
    csrfToken: session.csrfToken,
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
  expect(created.body.status).toBe("COMPLETED");
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  expect(search.status).toBe(200);
  const offer = search.body.offers[0];
  const pkg = offer.farePackages[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId, packageId: pkg.packageId,
  });
  expect(quote.status).toBe(201);
  return { search: search.body, offer, pkg, quote: quote.body };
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

describe("domain pricing + fake provider", () => {
  it("prices ADT 100% / CHD 75% / INF 10% rounded to 1000; total = breakdown + service fee (QA1)", () => {
    const priced = pricePackage(1_000_000, { adults: 2, children: 1, infants: 1 });
    expect(priced.priceBreakdown).toEqual([
      { passengerType: "ADT", count: 2, unitPriceVnd: 1_000_000, totalVnd: 2_000_000 },
      { passengerType: "CHD", count: 1, unitPriceVnd: 750_000, totalVnd: 750_000 },
      { passengerType: "INF", count: 1, unitPriceVnd: 100_000, totalVnd: 100_000 },
    ]);
    expect(priced.serviceFeeVnd).toBe(150_000);
    expect(priced.totalPriceVnd).toBe(
      priced.priceBreakdown.reduce((s, l) => s + l.totalVnd, 0) + priced.serviceFeeVnd,
    );
    expect(increasedPrice(1_000_000)).toBe(1_080_000);
  });

  it("fake HAN->SGN has >=4 flights, duplicate flight number, same-class packages", () => {
    const offers = fakeOffers("HAN", "SGN", futureDate(), { adults: 1, children: 0, infants: 0 });
    expect(offers.length).toBeGreaterThanOrEqual(4);
    const vn210 = offers.filter((o) => o.flightNumber === "VN210");
    expect(vn210).toHaveLength(2);
    expect(vn210[0].departureAt).not.toBe(vn210[1].departureAt);
    expect(vn210[0].offerId).not.toBe(vn210[1].offerId);
    const sameClass = offers.find((o) =>
      o.farePackages.length >= 2 &&
      o.farePackages[0].bookingClass === o.farePackages[1].bookingClass &&
      o.farePackages[0].baggageKg !== o.farePackages[1].baggageKg);
    expect(sameClass).toBeTruthy();
    // OTA-017: normalized identity (TC-06/TC-07).
    for (const o of offers) {
      expect(o.offerKey).toMatch(/^[0-9a-f]{64}$/);
      expect(o.tripType).toBe("OW");
      expect(o.direction).toBe("outbound");
      expect(o.cabinClass).toBe("ECONOMY");
      expect(o.segments).toHaveLength(1);
      expect(o.segments[0].flightNumber).toBe(o.flightNumber);
      expect(o.segments[0].origin).toBe(o.origin);
      expect(o.segments[0].destination).toBe(o.destination);
      expect(o.stops).toBe(o.segments.length - 1);
      for (const p of o.farePackages) {
        expect(p.packageKey).toMatch(/^[0-9a-f]{64}$/);
        expect(p.fareGroup).toBeTruthy();
      }
    }
    const vj120 = offers.find((o) => o.flightNumber === "VJ120");
    expect(new Set(vj120!.farePackages.map((p) => p.packageKey)).size).toBe(2);
    for (const o of offers) {
      // Offer flies on exactly the date the client picked (QA1), +07:00.
      expect(o.departureAt.startsWith(`${futureDate()}T`)).toBe(true);
      expect(o.departureAt.endsWith("+07:00")).toBe(true);
      expect(o.durationMinutes).toBeGreaterThan(0);
    }
  });

  it("payloadHash is key-order independent", () => {
    expect(payloadHash({ a: 1, b: { c: 2 } })).toBe(payloadHash({ b: { c: 2 }, a: 1 }));
    expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
  });
});

describe("api demo flow", () => {
  it("GET /health and system-config (Muse defaults)", async () => {
    const client = await newClient();
    const health = await client.call("GET", "/health");
    expect(health.body.status).toBe("ok");
    const cfg = await client.call("GET", "/api/v1/system-config");
    expect(cfg.body.brandName).toBe("Muse Travel");
    expect(cfg.body.featureFlags).toEqual({ hold: true, payment: false, ticketing: false });
  });

  it("airports search by code and unaccented city", async () => {
    const client = await newClient();
    const han = await client.call("GET", "/api/v1/airports?q=han");
    expect(han.body.map((a: any) => a.code)).toContain("HAN");
    const hcm = await client.call("GET", "/api/v1/airports?q=ho chi minh");
    expect(hcm.body.map((a: any) => a.code)).toContain("SGN");
    const all = await client.call("GET", "/api/v1/airports");
    expect(all.body.length).toBeGreaterThanOrEqual(7);
  });

  it("happy path: search -> quote -> order -> book PENDING, idempotent replays", async () => {
    const client = await newClient();
    const { quote } = await searchAndQuote(client);
    expect(quote.status).toBe("ACTIVE");
    expect(quote.offer.selectedPackage.packageId).toBeTruthy();
    expect(new Date(quote.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const key = "order-key-1";
    const created = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), { "Idempotency-Key": key });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe("DRAFT");
    expect(created.body.totalPriceVnd).toBe(quote.totalPriceVnd);
    expect(created.body.orderCode).toMatch(/^OTA/);
    expect(created.body.nextStep).toBeTruthy();

    const replay = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), { "Idempotency-Key": key });
    expect(replay.status).toBe(201);
    expect(replay.body.orderId).toBe(created.body.orderId);

    const conflict = await client.call("POST", "/api/v1/orders",
      { ...orderBody(quote.quoteId), contact: { name: "X", email: "x@example.com", phone: "0909999999" } },
      { "Idempotency-Key": key });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(conflict.body.traceId).toBeTruthy();

    const secondOrderSameQuote = await client.call("POST", "/api/v1/orders",
      orderBody(quote.quoteId), { "Idempotency-Key": "order-key-2" });
    expect(secondOrderSameQuote.status).toBe(409);

    const before = store.commandCount();
    const booked = await client.call("POST", `/api/v1/orders/${created.body.orderId}/book`, {}, { "Idempotency-Key": "book-1" });
    expect(booked.status).toBe(202);
    expect(booked.body.status).toBe("PENDING");
    const rebooked = await client.call("POST", `/api/v1/orders/${created.body.orderId}/book`, {}, { "Idempotency-Key": "book-other" });
    expect(rebooked.status).toBe(202);
    expect(rebooked.body.status).toBe("PENDING");
    expect(store.commandCount()).toBe(before + 1);

    const fetched = await client.call("GET", `/api/v1/orders/${created.body.orderId}`);
    expect(fetched.body.orderId).toBe(created.body.orderId);
    expect(fetched.body.actions).toContain("WAIT");
  });

  it("wrong session cannot read search/order (404)", async () => {
    const alice = await newClient();
    const mallory = await newClient();
    const { search, quote } = await searchAndQuote(alice);
    const created = await alice.call("POST", "/api/v1/orders", orderBody(quote.quoteId), { "Idempotency-Key": "k-alice" });
    expect((await mallory.call("GET", `/api/v1/flight-searches/${search.searchId}`)).status).toBe(404);
    expect((await mallory.call("GET", `/api/v1/orders/${created.body.orderId}`)).status).toBe(404);
    expect((await mallory.call("POST", `/api/v1/orders/${created.body.orderId}/book`, {}, { "Idempotency-Key": "k-m" })).status).toBe(404);
  });

  it("price-change: first quote PRICE_CHANGED +8%, order blocked 422 until accept", async () => {
    const client = await newClient();
    const { pkg, quote } = await searchAndQuote(client, "price-change");
    expect(quote.status).toBe("PRICE_CHANGED");
    expect(quote.previousTotalPriceVnd).toBe(pkg.totalPriceVnd);
    expect(quote.totalPriceVnd).toBeGreaterThan(pkg.totalPriceVnd);
    expect(Math.abs(quote.totalPriceVnd / pkg.totalPriceVnd - 1.08)).toBeLessThan(0.01);
    const sel = quote.offer.selectedPackage;
    expect(quote.totalPriceVnd).toBe(
      sel.priceBreakdown.reduce((s: number, l: any) => s + l.totalVnd, 0) + quote.serviceFeeVnd,
    );

    const blocked = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), { "Idempotency-Key": "k-pc-1" });
    expect(blocked.status).toBe(422);

    const accepted = await client.call("POST", `/api/v1/flight-quotes/${quote.quoteId}/accept`, {});
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe("ACTIVE");
    expect(accepted.body.totalPriceVnd).toBe(quote.totalPriceVnd);

    const created = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), { "Idempotency-Key": "k-pc-2" });
    expect(created.status).toBe(201);
    expect(created.body.totalPriceVnd).toBe(quote.totalPriceVnd);
    expect(created.body.scenario).toBe("price-change");
  });

  it("OTA-019 (TC-10): wrong client total is blocked, matching total orders; tampered snapshot is blocked", async () => {
    const client = await newClient();
    const { quote } = await searchAndQuote(client);
    // Sai tổng: tổng FE hiển thị lệch 1.000đ so với snapshot của server.
    const wrong = await client.call("POST", "/api/v1/orders",
      { ...orderBody(quote.quoteId), expectedTotalPriceVnd: quote.totalPriceVnd + 1000 },
      { "Idempotency-Key": "k-tc10-wrong" });
    expect(wrong.status).toBe(422);
    expect(wrong.body).toMatchObject({ code: "TOTAL_MISMATCH", action: "REQUOTE", retryable: false });
    // Không tạo đơn nào: tạo lại với đúng tổng vẫn 201 (không 409 QUOTE_ALREADY_USED).
    const right = await client.call("POST", "/api/v1/orders",
      { ...orderBody(quote.quoteId), expectedTotalPriceVnd: quote.totalPriceVnd },
      { "Idempotency-Key": "k-tc10-right" });
    expect(right.status).toBe(201);
    expect(right.body.totalPriceVnd).toBe(quote.totalPriceVnd);

    // Snapshot bị sửa: breakdown cộng lại khác totalPriceVnd đã lưu.
    const tampered = await searchAndQuote(client);
    const sessionId = client.cookie.split("=")[1].split(".")[0];
    const brokenTotal = tampered.quote.totalPriceVnd + 5000;
    await store.createQuote({
      quoteId: "quote-tampered-tc10",
      searchId: tampered.search.searchId,
      sessionId,
      offerId: tampered.offer.offerId,
      packageId: tampered.pkg.packageId,
      status: "ACTIVE",
      totalPriceVnd: brokenTotal,
      previousTotalPriceVnd: tampered.quote.previousTotalPriceVnd ?? null,
      serviceFeeVnd: tampered.quote.serviceFeeVnd,
      expiresAt: tampered.quote.expiresAt,
      offer: tampered.quote.offer,
      passengers: tampered.quote.passengers,
      scenario: "success",
    });
    const blocked = await client.call("POST", "/api/v1/orders",
      orderBody("quote-tampered-tc10"), { "Idempotency-Key": "k-tc10-tampered" });
    expect(blocked.status).toBe(422);
    expect(blocked.body).toMatchObject({ code: "TOTAL_MISMATCH", action: "REQUOTE" });
  });

  it("OTA-019 (TC-10): price change creates a NEW quote at the new price", async () => {
    const client = await newClient();
    const { search, offer, pkg, quote } = await searchAndQuote(client, "price-change");
    expect(quote.status).toBe("PRICE_CHANGED");
    const requote = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: search.searchId, offerId: offer.offerId, packageId: pkg.packageId,
    });
    expect(requote.status).toBe(201);
    expect(requote.body.quoteId).not.toBe(quote.quoteId);
    expect(requote.body.status).toBe("ACTIVE");
    expect(requote.body.totalPriceVnd).toBe(quote.totalPriceVnd);
    expect(requote.body.previousTotalPriceVnd).toBeUndefined();
    const created = await client.call("POST", "/api/v1/orders",
      orderBody(requote.body.quoteId), { "Idempotency-Key": "k-tc10-requote" });
    expect(created.status).toBe(201);
    expect(created.body.totalPriceVnd).toBe(quote.totalPriceVnd);
  });

  it("OTA-019 (TC-11): sold-out quote stops the flow with 409 SOLD_OUT, re-search still works", async () => {
    const client = await newClient();
    const created = await client.call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: futureDate(),
      passengers: { adults: 1, children: 0, infants: 0 }, scenario: "sold-out",
    });
    expect(created.status).toBe(202);
    const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
    expect(search.status).toBe(200);
    expect(search.body.offers.length).toBeGreaterThan(0);
    const offer = search.body.offers[0];
    const pkg = offer.farePackages[0];
    const quote = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId, offerId: offer.offerId, packageId: pkg.packageId,
    });
    expect(quote.status).toBe(409);
    expect(quote.body).toMatchObject({ code: "SOLD_OUT", action: "CHOOSE_ANOTHER", retryable: false });
    // Luồng không kẹt: tìm lại bình thường rồi quote được.
    const { quote: fresh } = await searchAndQuote(client);
    expect(fresh.status).toBe("ACTIVE");
  });

  it("QA1 regressions: passenger mix priced, quote echoes passengers, no-cookie cannot quote/read", async () => {
    const client = await newClient();
    const { search, quote } = await searchAndQuote(client); // 2 ADT / 1 CHD / 1 INF
    expect(quote.passengers).toEqual({ adults: 2, children: 1, infants: 1 });
    for (const offer of search.offers) {
      for (const pkg of offer.farePackages) {
        expect(pkg.priceBreakdown.map((l: any) => [l.passengerType, l.count])).toEqual([
          ["ADT", 2], ["CHD", 1], ["INF", 1],
        ]);
        expect(pkg.totalPriceVnd).toBe(
          pkg.priceBreakdown.reduce((s: number, l: any) => s + l.totalVnd, 0) + pkg.serviceFeeVnd,
        );
      }
    }
    const offer = search.offers[0];
    const noCookieQuote = await fetch(`${base}/api/v1/flight-quotes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ searchId: search.searchId, offerId: offer.offerId, packageId: offer.farePackages[0].packageId }),
    });
    expect(noCookieQuote.status).toBe(403);
    expect((await noCookieQuote.json()).code).toBe("CSRF_FAILED");
    const noCookieSearch = await fetch(`${base}/api/v1/flight-searches/${search.searchId}`);
    expect(noCookieSearch.status).toBe(404);
  });

  it("validation: past date, missing idempotency key, terms not accepted", async () => {
    const client = await newClient();
    const past = await client.call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: "2020-01-01",
      passengers: { adults: 1, children: 0, infants: 0 },
    });
    expect(past.status).toBe(400);
    expect(past.body).toMatchObject({ code: "VALIDATION_ERROR", retryable: false });

    const { quote } = await searchAndQuote(client);
    const noKey = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId));
    expect(noKey.status).toBe(400);
    const noTerms = await client.call("POST", "/api/v1/orders",
      { ...orderBody(quote.quoteId), acceptedTerms: false }, { "Idempotency-Key": "k-terms" });
    expect(noTerms.status).toBe(422);
  });

  it("qa4: every error is JSON {code,message,traceId,action,retryable}, never HTML", async () => {
    const client = await newClient();
    const expectErrorShape = (body: any) => {
      expect(body).toMatchObject({
        code: expect.any(String), message: expect.any(String),
        traceId: expect.any(String), action: expect.any(String),
        retryable: expect.any(Boolean),
      });
    };
    const notFound = await client.call("GET", "/api/v1/khong-ton-tai");
    expect(notFound.status).toBe(404);
    expectErrorShape(notFound.body);

    const malformed = await fetch(`${base}/api/v1/flight-searches`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: client.cookie },
      body: "{not json",
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("content-type")).toContain("application/json");
    expectErrorShape(await malformed.json());

    const tooLarge = await fetch(`${base}/api/v1/flight-searches`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: client.cookie },
      body: JSON.stringify({ pad: "x".repeat(200_000) }),
    });
    expect(tooLarge.status).toBe(413);
    expectErrorShape(await tooLarge.json());
  });

  it("qa4: session cookie is httpOnly SameSite=Lax without Secure on plain HTTP", async () => {
    const res = await fetch(`${base}/api/v1/session`);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("ota_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).not.toContain("Secure");
  });

  it("csrf: session issues token; POST without/wrong token 403 CSRF_FAILED, with token OK, GET needs none", async () => {
    const client = await newClient();
    const searchBody = {
      origin: "HAN", destination: "SGN", departureDate: futureDate(),
      passengers: { adults: 1, children: 0, infants: 0 },
    };
    const post = (headers: Record<string, string>) => fetch(`${base}/api/v1/flight-searches`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(searchBody),
    });

    const noToken = await post({ cookie: client.cookie });
    expect(noToken.status).toBe(403);
    expect(await noToken.json()).toMatchObject({
      code: "CSRF_FAILED", message: expect.any(String), traceId: expect.any(String),
      action: expect.any(String), retryable: false,
    });

    const wrongToken = await post({ cookie: client.cookie, "x-csrf-token": "sai-token" });
    expect(wrongToken.status).toBe(403);
    expect((await wrongToken.json()).code).toBe("CSRF_FAILED");

    // Token of another session does not match this cookie.
    const other = await newClient();
    const crossToken = await post({ cookie: client.cookie, "x-csrf-token": other.csrfToken });
    expect(crossToken.status).toBe(403);

    // No cookie at all -> 403, and no fresh session is minted by the POST.
    const noCookie = await post({ "x-csrf-token": client.csrfToken });
    expect(noCookie.status).toBe(403);
    expect(noCookie.headers.get("set-cookie")).toBeNull();

    const withToken = await client.call("POST", "/api/v1/flight-searches", searchBody);
    expect(withToken.status).toBe(202);

    const getNoToken = await fetch(`${base}/api/v1/airports?q=han`, {
      headers: { cookie: client.cookie },
    });
    expect(getNoToken.status).toBe(200);
  });

  it("OTA-018 (TC-09): search cache binds session/provider/fee version and expires with guidance", async () => {
    const client = await newClient();
    const created = await client.call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: futureDate(),
      passengers: { adults: 1, children: 0, infants: 0 },
    });
    expect(created.status).toBe(202);
    expect(created.body.expiresAt).toBeTruthy();
    const ttlMs = new Date(created.body.expiresAt).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(25 * 60_000);
    expect(ttlMs).toBeLessThanOrEqual(30 * 60_000);

    const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
    expect(search.status).toBe(200);
    expect(search.body.expiresAt).toBe(created.body.expiresAt);

    // Binding recorded on the store record: provider ref + fee version.
    const rec = await store.getSearch(created.body.searchId, client.cookie.split("=")[1].split(".")[0]);
    expect(rec).toBeTruthy();
    expect(rec!.providerRef).toMatch(/^fake-[0-9a-f-]{36}$/);
    expect(rec!.feeVersion).toBe(1); // DEFAULT_SYSTEM_CONFIG.version
    expect(rec!.expiresAt).toBe(created.body.expiresAt);

    // Expired cache: read and quote both fail 410 SEARCH_EXPIRED with guidance.
    rec!.expiresAt = new Date(Date.now() - 1000).toISOString();
    const expired = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
    expect(expired.status).toBe(410);
    expect(expired.body).toMatchObject({
      code: "SEARCH_EXPIRED", action: "RESEARCH", retryable: false,
    });
    expect(expired.body.message).toMatch(/tìm lại/);
    const offer = search.body.offers[0];
    const staleQuote = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId, offerId: offer.offerId, packageId: offer.farePackages[0].packageId,
    });
    expect(staleQuote.status).toBe(410);
    expect(staleQuote.body.code).toBe("SEARCH_EXPIRED");

    // Another session still gets 404 (not 410): expiry is never leaked.
    const mallory = await newClient();
    expect((await mallory.call("GET", `/api/v1/flight-searches/${created.body.searchId}`)).status).toBe(404);
  });

  it("OTA-021 (TC-02/TC-03): cabin + direct-only criteria filter offers; bad cabin is 400", async () => {
    const client = await newClient();
    const base = {
      origin: "HAN", destination: "SGN", departureDate: futureDate(),
      passengers: { adults: 1, children: 0, infants: 0 },
    };
    const offersOf = async (body: Record<string, unknown>) => {
      const created = await client.call("POST", "/api/v1/flight-searches", body);
      expect(created.status).toBe(202);
      const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
      expect(search.status).toBe(200);
      return search.body.offers as any[];
    };
    // Fake provider only serves ECONOMY direct flights: ECONOMY returns
    // the full schedule, BUSINESS returns none (honest empty result).
    const eco = await offersOf({ ...base, cabinClass: "ECONOMY" });
    expect(eco.length).toBeGreaterThan(0);
    expect(eco.every((o: any) => o.cabinClass === "ECONOMY")).toBe(true);
    expect(await offersOf({ ...base, cabinClass: "BUSINESS" })).toEqual([]);
    // Direct-only keeps every fake offer (all are non-stop).
    const direct = await offersOf({ ...base, directOnly: true });
    expect(direct.length).toBe(eco.length);
    expect(direct.every((o: any) => o.stops === 0)).toBe(true);
    // Unknown cabin is a client bug: rejected loudly, not silently ignored.
    const bad = await client.call("POST", "/api/v1/flight-searches", { ...base, cabinClass: "ROYAL" });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("VALIDATION_ERROR");
  });

  it("OTA-021: filterOffersByCriteria is pure — cabin match + stops filter", () => {
    const offers = fakeOffers("HAN", "SGN", futureDate(), { adults: 1, children: 0, infants: 0 });
    expect(offers.length).toBeGreaterThan(0);
    expect(filterOffersByCriteria(offers, {})).toHaveLength(offers.length);
    expect(filterOffersByCriteria(offers, { cabinClass: "ECONOMY" })).toHaveLength(offers.length);
    expect(filterOffersByCriteria(offers, { cabinClass: "FIRST" })).toHaveLength(0);
    const connecting = { ...offers[0], offerId: "o-conn", stops: 1 };
    const mixed = [offers[0], connecting];
    expect(filterOffersByCriteria(mixed, { directOnly: true })).toHaveLength(1);
    expect(filterOffersByCriteria(mixed, { directOnly: true })[0].offerId).toBe(offers[0].offerId);
    expect(filterOffersByCriteria(mixed, { cabinClass: "BUSINESS", directOnly: true })).toHaveLength(0);
  });

  it("expired quote -> 410 on accept and order", async () => {
    const client = await newClient();
    const { quote } = await searchAndQuote(client);
    // Force expiry directly in the in-memory store.
    const rec = await store.getQuote(quote.quoteId, client.cookie.split("=")[1].split(".")[0]);
    expect(rec).toBeTruthy();
    rec!.expiresAt = new Date(Date.now() - 1000).toISOString();
    const accepted = await client.call("POST", `/api/v1/flight-quotes/${quote.quoteId}/accept`, {});
    expect(accepted.status).toBe(410);
    expect(accepted.body.code).toBe("QUOTE_EXPIRED");
    const created = await client.call("POST", "/api/v1/orders", orderBody(quote.quoteId), { "Idempotency-Key": "k-exp" });
    expect(created.status).toBe(410);
  });
});
