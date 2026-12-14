/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-RT-01 (#160): round-trip fake/mock — search validation,
 * FakeFlightProvider RT offers + per-direction pricing (service fee
 * once), quote/order with two legs, idempotent book, and the fake
 * retrieve comparison. Worker state transitions live in
 * apps/worker/test (legs.test.ts / worker.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { fakeOffers } from "../src/domain.js";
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

const datePlus = (days: number) =>
  new Date(Date.now() + days * 24 * 3600_000).toISOString().slice(0, 10);
const DEPARTURE = datePlus(14);
const RETURN = datePlus(17);

function dobYearsBefore(date: string, years: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return `${y - years}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

async function searchRt(client: any, extra: Record<string, unknown> = {}) {
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: DEPARTURE,
    tripType: "RT", returnDate: RETURN,
    passengers: { adults: 1, children: 0, infants: 0 },
    ...extra,
  });
  expect(created.status).toBe(202);
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  expect(search.status).toBe(200);
  return { created: created.body, search: search.body };
}

async function createRtOrder(client: any, extra: Record<string, unknown> = {}) {
  const { search } = await searchRt(client, extra);
  const offer = search.offers[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: search.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  expect(quote.status).toBe(201);
  if (quote.body.status === "PRICE_CHANGED") {
    const accepted = await client.call(
      "POST", `/api/v1/flight-quotes/${quote.body.quoteId}/accept`, {},
    );
    expect(accepted.status).toBe(200);
  }
  const order = await client.call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId,
    passengers: [{ type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" }],
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    acceptedTerms: true,
    expectedTotalPriceVnd: quote.body.totalPriceVnd,
  }, { "Idempotency-Key": `rt-order-${Math.random()}` });
  expect(order.status).toBe(201);
  return { search, offer, quote: quote.body, order: order.body };
}

describe("search tripType/returnDate validation (OTA-RT-01)", () => {
  it("rejects every invalid combination with 400", async () => {
    const client = await newClient();
    const valid = {
      origin: "HAN", destination: "SGN", departureDate: DEPARTURE,
      passengers: { adults: 1 },
    };
    const cases: [string, unknown][] = [
      ["OW with returnDate", { ...valid, tripType: "OW", returnDate: RETURN }],
      ["RT without returnDate", { ...valid, tripType: "RT" }],
      ["MC tripType", { ...valid, tripType: "MC", returnDate: RETURN }],
      ["unknown tripType", { ...valid, tripType: "XX", returnDate: RETURN }],
      ["tripType null", { ...valid, tripType: null }],
      ["tripType number", { ...valid, tripType: 1 }],
      ["returnDate malformed", { ...valid, tripType: "RT", returnDate: "17/12/2026" }],
      ["returnDate impossible", { ...valid, tripType: "RT", returnDate: "2026-02-30" }],
      ["returnDate null", { ...valid, tripType: "RT", returnDate: null }],
      ["returnDate in the past", { ...valid, tripType: "RT", returnDate: "2020-01-01" }],
      ["returnDate before departure", { ...valid, tripType: "RT", returnDate: datePlus(13) }],
    ];
    for (const [name, body] of cases) {
      const res = await client.call("POST", "/api/v1/flight-searches", body);
      expect(res.status, name).toBe(400);
      expect(res.body.code, name).toBe("VALIDATION_ERROR");
    }
  });

  it("resolves OW by default, RT from returnDate alone, same-day return valid", async () => {
    const client = await newClient();
    const ow = await client.call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: DEPARTURE,
      passengers: { adults: 1 },
    });
    expect(ow.status).toBe(202);
    expect(ow.body.tripType).toBe("OW");
    expect(ow.body.returnDate).toBeNull();
    const owSearch = await client.call("GET", `/api/v1/flight-searches/${ow.body.searchId}`);
    expect(owSearch.body.tripType).toBe("OW");
    expect(owSearch.body.returnDate).toBeNull();
    expect(owSearch.body.offers[0].tripType).toBe("OW");
    expect(owSearch.body.offers[0].legs).toHaveLength(1);

    const rt = await client.call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: DEPARTURE,
      returnDate: DEPARTURE, // same-day return
      passengers: { adults: 1 },
    });
    expect(rt.status).toBe(202);
    expect(rt.body.tripType).toBe("RT");
    expect(rt.body.returnDate).toBe(DEPARTURE);
    const rtSearch = await client.call("GET", `/api/v1/flight-searches/${rt.body.searchId}`);
    expect(rtSearch.body.tripType).toBe("RT");
    expect(rtSearch.body.returnDate).toBe(DEPARTURE);
    expect(rtSearch.body.offers[0].legs).toHaveLength(2);
    expect(rtSearch.body.offers[0].legs[1].departureAt.slice(0, 10)).toBe(DEPARTURE);
  });
});

describe("fakeOffers round-trip (OTA-RT-01)", () => {
  const passengers = { adults: 2, children: 1, infants: 1 };

  it("RT offer: two legs, top-level = outbound, key/id distinct from OW", () => {
    const ow = fakeOffers("HAN", "SGN", DEPARTURE, passengers)[0];
    const rt = fakeOffers("HAN", "SGN", DEPARTURE, passengers,
      { tripType: "RT", returnDate: RETURN })[0];
    const rtOtherReturn = fakeOffers("HAN", "SGN", DEPARTURE, passengers,
      { tripType: "RT", returnDate: datePlus(18) })[0];

    expect(ow.tripType).toBe("OW");
    expect(ow.legs).toHaveLength(1);
    expect(ow.legs[0].direction).toBe("outbound");

    expect(rt.tripType).toBe("RT");
    expect(rt.legs.map((l) => l.direction)).toEqual(["outbound", "return"]);
    expect(rt.legs[0]).toMatchObject({
      origin: "HAN", destination: "SGN",
      departureAt: rt.departureAt, flightNumber: rt.flightNumber,
    });
    expect(rt.legs[1]).toMatchObject({ origin: "SGN", destination: "HAN" });
    expect(rt.legs[1].departureAt.slice(0, 10)).toBe(RETURN);
    expect(rt.legs[1].segments[0]).toMatchObject({
      origin: "SGN", destination: "HAN", flightNumber: rt.flightNumber,
    });
    // Top-level fields/segments mirror the outbound leg.
    expect(rt.origin).toBe("HAN");
    expect(rt.destination).toBe("SGN");
    expect(rt.segments).toEqual(rt.legs[0].segments);
    // Identity distinguishes RT from OW and by return date.
    expect(rt.offerId).not.toBe(ow.offerId);
    expect(rt.offerKey).not.toBe(ow.offerKey);
    expect(rtOtherReturn.offerKey).not.toBe(rt.offerKey);
  });

  it("directionPrices: total = outbound + return + fee once (ADT/CHD/INF mix)", () => {
    const ow = fakeOffers("HAN", "SGN", DEPARTURE, passengers)[0];
    const rt = fakeOffers("HAN", "SGN", DEPARTURE, passengers,
      { tripType: "RT", returnDate: RETURN })[0];
    for (const [i, pkg] of rt.farePackages.entries()) {
      const owPkg = ow.farePackages[i];
      // Fee: 50k x (2 ADT + 1 CHD), INF free — charged once, not per leg.
      expect(pkg.serviceFeeVnd).toBe(150_000);
      expect(pkg.serviceFeeVnd).toBe(owPkg.serviceFeeVnd);
      expect(pkg.directionPrices?.map((d) => d.direction))
        .toEqual(["outbound", "return"]);
      const owFare = owPkg.totalPriceVnd - owPkg.serviceFeeVnd;
      for (const d of pkg.directionPrices ?? []) {
        expect(d.totalPriceVnd).toBe(owFare);
        expect(d.totalPriceVnd).toBe(
          d.priceBreakdown.reduce((sum, l) => sum + l.totalVnd, 0),
        );
      }
      expect(pkg.totalPriceVnd).toBe(2 * owFare + pkg.serviceFeeVnd);
      // Merged breakdown: same counts, doubled unit/total per type.
      expect(pkg.priceBreakdown).toEqual(owPkg.priceBreakdown.map((l) => ({
        ...l, unitPriceVnd: l.unitPriceVnd * 2, totalVnd: l.totalVnd * 2,
      })));
      expect(pkg.priceBreakdown.reduce((sum, l) => sum + l.totalVnd, 0)
        + pkg.serviceFeeVnd).toBe(pkg.totalPriceVnd);
    }
    // OW keeps one outbound directionPrice and the pre-RT total.
    const owPkg = ow.farePackages[0];
    expect(owPkg.directionPrices).toHaveLength(1);
    expect(owPkg.directionPrices?.[0].direction).toBe("outbound");
    expect(owPkg.directionPrices?.[0].totalPriceVnd)
      .toBe(owPkg.totalPriceVnd - owPkg.serviceFeeVnd);
  });
});

describe("quote/order round-trip (OTA-RT-01)", () => {
  it("one order, two PENDING legs with per-direction fare/departure", async () => {
    const client = await newClient();
    const { search, quote, order } = await createRtOrder(client);
    expect(search.tripType).toBe("RT");
    expect(search.returnDate).toBe(RETURN);
    expect(quote.offer.tripType).toBe("RT");
    expect(quote.offer.legs).toHaveLength(2);
    const selected = quote.offer.selectedPackage;
    expect(quote.totalPriceVnd).toBe(
      selected.directionPrices.reduce((s: number, d: any) => s + d.totalPriceVnd, 0)
      + quote.serviceFeeVnd,
    );
    expect(order.totalPriceVnd).toBe(quote.totalPriceVnd);
    expect(order.offer.legs.map((l: any) => l.direction))
      .toEqual(["outbound", "return"]);
    expect(order.legs).toHaveLength(2);
    for (const [i, leg] of order.legs.entries()) {
      expect(leg.status).toBe("PENDING");
      expect(leg.pnr).toBeNull();
      expect(leg.holdCode).toBeNull();
      expect(leg.holdUntil).toBeNull();
      expect(leg.payBy).toBeNull();
      expect(leg.totalPriceVnd).toBe(selected.directionPrices[i].totalPriceVnd);
      expect(leg.departureAt).toBe(order.offer.legs[i].departureAt);
      expect(leg.passengerCount).toBe(1);
    }
    expect(order.legs[1].departureAt.slice(0, 10)).toBe(RETURN);
    expect(order.retrieveComparison).toBeNull();
    expect(order.paymentBlocked).toBe(false);
  });

  it("price-change quote scales both directions, fee unchanged", async () => {
    const client = await newClient();
    const { search } = await searchRt(client, { scenario: "price-change" });
    const offer = search.offers[0];
    const pkg = offer.farePackages[0];
    const quote = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: search.searchId, offerId: offer.offerId, packageId: pkg.packageId,
    });
    expect(quote.status).toBe(201);
    expect(quote.body.status).toBe("PRICE_CHANGED");
    expect(quote.body.previousTotalPriceVnd).toBe(pkg.totalPriceVnd);
    expect(quote.body.serviceFeeVnd).toBe(pkg.serviceFeeVnd);
    const selected = quote.body.offer.selectedPackage;
    expect(selected.directionPrices).toHaveLength(2);
    for (const [i, d] of selected.directionPrices.entries()) {
      expect(d.totalPriceVnd).toBeGreaterThan(pkg.directionPrices[i].totalPriceVnd);
      expect(d.totalPriceVnd).toBe(
        d.priceBreakdown.reduce((s: number, l: any) => s + l.totalVnd, 0),
      );
    }
    expect(quote.body.totalPriceVnd).toBe(
      selected.directionPrices.reduce((s: number, d: any) => s + d.totalPriceVnd, 0)
      + quote.body.serviceFeeVnd,
    );
    expect(selected.priceBreakdown.reduce((s: number, l: any) => s + l.totalVnd, 0)
      + quote.body.serviceFeeVnd).toBe(quote.body.totalPriceVnd);
  });

  it("mixed ADT/CHD/INF order keeps the fee-once total", async () => {
    const client = await newClient();
    const { search } = await searchRt(client, {
      passengers: { adults: 2, children: 1, infants: 1 },
    });
    const offer = search.offers[0];
    const quote = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: search.searchId, offerId: offer.offerId,
      packageId: offer.farePackages[0].packageId,
    });
    expect(quote.status).toBe(201);
    expect(quote.body.serviceFeeVnd).toBe(150_000);
    const order = await client.call("POST", "/api/v1/orders", {
      quoteId: quote.body.quoteId,
      passengers: [
        { type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: dobYearsBefore(DEPARTURE, 30) },
        { type: "ADT", firstName: "Thi B", lastName: "Tran", dateOfBirth: dobYearsBefore(DEPARTURE, 28) },
        { type: "CHD", firstName: "Van C", lastName: "Nguyen", dateOfBirth: dobYearsBefore(DEPARTURE, 7) },
        { type: "INF", firstName: "Van D", lastName: "Nguyen", dateOfBirth: dobYearsBefore(DEPARTURE, 1), associatedAdultIndex: 0 },
      ],
      contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
      acceptedTerms: true,
    }, { "Idempotency-Key": `rt-mix-${Math.random()}` });
    expect(order.status).toBe(201);
    expect(order.body.serviceFeeVnd).toBe(150_000);
    expect(order.body.legs.map((l: any) => l.passengerCount)).toEqual([4, 4]);
  });

  it("book twice with the same Idempotency-Key creates one hold command", async () => {
    const client = await newClient();
    const { order } = await createRtOrder(client);
    const before = store.commandCount();
    const key = `rt-book-${Math.random()}`;
    const first = await client.call(
      "POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": key },
    );
    expect(first.status).toBe(202);
    expect(first.body.status).toBe("PENDING");
    const second = await client.call(
      "POST", `/api/v1/orders/${order.orderId}/book`, {}, { "Idempotency-Key": key },
    );
    expect(second.status).toBe(202);
    expect(second.body.orderId).toBe(order.orderId);
    expect(store.commandCount()).toBe(before + 1);
  });

  it("partial-return-unknown is an accepted scenario", async () => {
    const client = await newClient();
    const { order } = await createRtOrder(client, { scenario: "partial-return-unknown" });
    expect(order.scenario).toBe("partial-return-unknown");
    expect(order.legs).toHaveLength(2);
  });
});

describe("retrieveComparison (OTA-RT-01)", () => {
  it("null before retrieve; matched snapshot after, legs/passengers/segments", async () => {
    const client = await newClient();
    const { order } = await createRtOrder(client);
    expect(order.retrieveComparison).toBeNull();

    // Simulate the worker's RT success + an applied retrieve.
    const record = await store.getOrder(order.orderId, client.sessionId);
    expect(record).not.toBeNull();
    const deadline = new Date(Date.now() + 3600_000).toISOString();
    const checkedAt = new Date().toISOString();
    record!.status = "HELD";
    record!.pnr = "ABC234";
    record!.holdCode = "MUSEABC234";
    record!.holdUntil = deadline;
    record!.payBy = deadline;
    record!.bookedTotalPriceVnd = record!.totalPriceVnd;
    record!.priceDeltaVnd = 0;
    record!.retrieveVersion = 4242;
    record!.lastRetrievedAt = checkedAt;
    record!.legs = record!.legs.map((leg, i) => ({
      ...leg,
      status: "HELD" as const,
      pnr: i === 0 ? "ABC234" : "XYZ789",
      holdCode: i === 0 ? "MUSEABC234" : "MUSEXYZ789",
      holdUntil: deadline,
      payBy: deadline,
    }));

    const view = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(view.status).toBe(200);
    const cmp = view.body.retrieveComparison;
    expect(cmp).not.toBeNull();
    expect(cmp.orderCode).toBe(order.orderCode);
    expect(cmp.status).toBe("HELD");
    expect(cmp.matched).toBe(true);
    expect(cmp.checkedAt).toBe(checkedAt);
    expect(cmp.retrieveVersion).toBe(4242);
    expect(cmp.totalPriceVnd).toBe(order.totalPriceVnd);
    expect(cmp.serviceFeeVnd).toBe(order.serviceFeeVnd);
    expect(cmp.bookedTotalPriceVnd).toBe(order.totalPriceVnd);
    expect(cmp.legs.map((l: any) => [l.direction, l.status, l.pnr, l.holdCode]))
      .toEqual([
        ["outbound", "HELD", "ABC234", "MUSEABC234"],
        ["return", "HELD", "XYZ789", "MUSEXYZ789"],
      ]);
    expect(cmp.legs[0].totalPriceVnd + cmp.legs[1].totalPriceVnd + cmp.serviceFeeVnd)
      .toBe(cmp.totalPriceVnd);
    expect(cmp.legs[0].segments).toEqual([{
      flightNumber: order.offer.flightNumber, origin: "HAN", destination: "SGN",
      departureAt: order.offer.legs[0].departureAt,
      arrivalAt: order.offer.legs[0].arrivalAt,
    }]);
    expect(cmp.legs[1].segments[0]).toMatchObject({
      origin: "SGN", destination: "HAN",
      departureAt: order.offer.legs[1].departureAt,
    });
    expect(cmp.passengers).toEqual([{
      passengerIndex: 0, type: "ADT", firstName: "Van A", lastName: "Nguyen",
      directions: ["outbound", "return"],
    }]);

    // A booked total that differs is never "matched".
    record!.bookedTotalPriceVnd = record!.totalPriceVnd + 1000;
    const mismatched = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(mismatched.body.retrieveComparison.matched).toBe(false);
    expect(mismatched.body.retrieveComparison.bookedTotalPriceVnd)
      .toBe(order.totalPriceVnd + 1000);

    // PARTIAL (return unknown) after retrieve: not matched, payment blocked.
    record!.status = "PARTIAL";
    record!.bookedTotalPriceVnd = null;
    record!.payBy = null;
    record!.legs = record!.legs.map((leg, i) => i === 0
      ? { ...leg, payBy: null }
      : {
          ...leg, status: "UNKNOWN" as const, pnr: null, holdCode: null,
          holdUntil: null, payBy: null, reason: "RETURN_UNKNOWN",
        });
    const partial = await client.call("GET", `/api/v1/orders/${order.orderId}`);
    expect(partial.body.status).toBe("PARTIAL");
    expect(partial.body.paymentBlocked).toBe(true);
    expect(partial.body.payBy).toBeNull();
    expect(partial.body.retrieveComparison.matched).toBe(false);
    expect(partial.body.retrieveComparison.legs[1]).toMatchObject({
      direction: "return", status: "UNKNOWN", pnr: null, holdCode: null,
    });
    expect(partial.body.legs[0].holdUntil).toBe(deadline);
    expect(partial.body.legs[0].payBy).toBeNull();
  });
});
