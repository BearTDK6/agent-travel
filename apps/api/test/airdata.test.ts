/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * #162: Airdata dev search provider — sanitized fixtures + mock
 * fetch only (no real key, no real fareValue, no network).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { AirdataDevSearchProvider, mapAirdataTrips } from "../src/airdata.js";
import { createApp } from "../src/app.js";
import { resolveAirdataConfig } from "../src/provider-mode.js";
import { InMemoryStore } from "../src/store.js";

const CONFIG = resolveAirdataConfig({
  PROVIDER_MODE: "airdata-dev",
  AIRDATA_API_KEY: "test-key-not-real",
});

function trip(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    domestic: true,
    flightId: 1,
    itineraryId: "1",
    currency: "VND",
    operator: "9G",
    source: "9G",
    clientId: "SPA",
    airline: "9G",
    legs: 1,
    departure: { IATACode: "HAN", at: "2026-12-21T01:30:00.000Z", timezone: "+07:00" },
    arrival: { IATACode: "SGN", at: "2026-12-21T03:40:00.000Z", timezone: "+07:00" },
    flightNumber: "855",
    duration: 130,
    stopPoint: "",
    segments: [{
      leg: 1, airline: "9G", operating: "9G", flightNumber: "855",
      departure: { IATACode: "HAN", at: "2026-12-21T01:30:00.000Z" },
      arrival: { IATACode: "SGN", at: "2026-12-21T03:40:00.000Z" },
      duration: 130, groupClass: "ECO", bookingClass: "A",
      fareBasisCode: "ATEST", marriageGrp: "", airCraft: "320",
      segmentValue: "seg-test", segmentId: "1", cabin: "Economy",
    }],
    fareOptions: [{
      fareAdult: 349000, fareChild: 0, fareInfant: 0,
      taxAdult: 621181, taxChild: 0, taxInfant: 0,
      discountAdult: 0, surchargeAdult: 0,
      totalAdult: 970181, totalChild: 0, totalInfant: 0,
      fareType: "Economy", groupClass: "ECO", bookingClass: "A",
      fareBasisCode: "ATEST", noRefund: true, seatAvailable: 9,
      fareValue: "test-fare-token-not-real",
      baggageAllowances: [
        { quantity: 1, baggageType: "CHECKED_BAGGAGE", measurement: { unit: "KG", value: 23 } },
        { quantity: 1, baggageType: "CARRY_ON", measurement: { unit: "KG", value: 7 } },
      ],
      fareBrand: "ECONOMY",
      cancelPenalties: [{ amount: 0, nonRefundable: true }],
      changePenalties: [{ amount: 360000, nonRefundable: false }],
    }],
    ...over,
  };
}

const returnTrip = () => trip({
  flightNumber: "824",
  departure: { IATACode: "SGN", at: "2026-12-24T02:25:00.000Z" },
  arrival: { IATACode: "HAN", at: "2026-12-24T04:35:00.000Z" },
  segments: [{
    leg: 1, airline: "9G", operating: "9G", flightNumber: "824",
    departure: { IATACode: "SGN", at: "2026-12-24T02:25:00.000Z" },
    arrival: { IATACode: "HAN", at: "2026-12-24T04:35:00.000Z" },
    duration: 130, groupClass: "ECO", bookingClass: "A",
    fareBasisCode: "ATEST", marriageGrp: "", airCraft: "320",
    segmentValue: "seg-test-2", segmentId: "1", cabin: "Economy",
  }],
});

const OW_INPUT = {
  origin: "HAN", destination: "SGN", departureDate: "2026-12-21",
  tripType: "OW" as const, returnDate: null,
  passengers: { adults: 1, children: 0, infants: 0 },
};

describe("mapAirdataTrips (#162)", () => {
  it("OW: maps trip/fareOption, fee added once, fareValue server-only", () => {
    const { offers, snapshot } = mapAirdataTrips([trip()], OW_INPUT);
    expect(offers).toHaveLength(1);
    const offer = offers[0];
    expect(offer.flightNumber).toBe("9G855");
    expect(offer.airlineName).toBe("Sun PhuQuoc Airways");
    expect(offer.departureAt).toBe("2026-12-21T08:30:00+07:00");
    expect(offer.legs).toHaveLength(1);
    const pkg = offer.farePackages[0];
    expect(pkg.totalPriceVnd).toBe(970181 + 50000);
    expect(pkg.serviceFeeVnd).toBe(50000);
    expect(pkg.baggageKg).toBe(23);
    expect(pkg.cabinBaggageKg).toBe(7);
    expect(pkg.conditions.refundable).toBe(false);
    expect(pkg.conditions.changeable).toBe(true);
    // fareValue never reaches the FE-facing offer...
    expect(JSON.stringify(offers)).not.toContain("test-fare-token");
    // ...but the server snapshot carries the book itinerary.
    const snap = snapshot.packages[pkg.packageId];
    expect(snap.flightType).toBe("OW");
    expect(snap.fareTotalVnd).toBe(970181);
    expect(snap.itineraries).toHaveLength(1);
    expect(snap.itineraries[0].paxssr).toEqual([]);
    expect(snap.itineraries[0].paxSeat).toEqual([]);
    expect((snap.itineraries[0].fareBreakdowns as any[])[0]).toMatchObject({
      paxType: "ADULT", netFare: 349000, tax: 621181, total: 970181,
    });
  });

  it("RT: pairs same-source return, direction prices + one fee", () => {
    const { offers, snapshot } = mapAirdataTrips([trip(), returnTrip()], {
      ...OW_INPUT, tripType: "RT", returnDate: "2026-12-24",
    });
    expect(offers).toHaveLength(1);
    const offer = offers[0];
    expect(offer.tripType).toBe("RT");
    expect(offer.legs.map((l) => l.direction)).toEqual(["outbound", "return"]);
    expect(offer.legs[1].flightNumber).toBe("9G824");
    const pkg = offer.farePackages[0];
    expect(pkg.directionPrices?.map((d) => d.totalPriceVnd)).toEqual([970181, 970181]);
    expect(pkg.totalPriceVnd).toBe(1940362 + 50000);
    expect(snapshot.packages[pkg.packageId].itineraries).toHaveLength(2);
  });

  it("skips malformed trips instead of guessing", () => {
    const bad = trip({ segments: [] });
    const { offers } = mapAirdataTrips([bad], OW_INPUT);
    expect(offers).toHaveLength(0);
  });
});

describe("AirdataDevSearchProvider (#162)", () => {
  it("POST search + poll + resources, with auth/UA headers", async () => {
    const calls: { url: string; init: any }[] = [];
    let polls = 0;
    const fetchFn = (async (url: string, init: any) => {
      calls.push({ url, init });
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
      if (url.endsWith("/flights/search")) return json({ data: "search-test-1" });
      if (url.includes("/flights/search/search-test-1")) {
        polls += 1;
        return json(polls < 2
          ? { status: "InProgress", completedJobs: 1, numberOfJobs: 2, pollingInterval: 0.2, resources: [] }
          : { status: "Succeeded", completedJobs: 2, numberOfJobs: 2, pollingInterval: 1, resources: ["res-1"] });
      }
      if (url.includes("/resources/res-1")) {
        return json({ source: "9G", trips: [trip()] });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    const provider = new AirdataDevSearchProvider(CONFIG, fetchFn, async () => {});
    const result = await provider.search(OW_INPUT);
    expect(result.providerRef).toBe("search-test-1");
    expect(result.offers).toHaveLength(1);
    const searchCall = calls[0];
    expect(searchCall.init.headers["ad-api-key"]).toBe("test-key-not-real");
    expect(searchCall.init.headers.Accept).toBe("application/json");
    expect(searchCall.init.headers["User-Agent"]).toContain("MuseTravel");
    const body = JSON.parse(searchCall.init.body);
    expect(body.sources).toContain("9G");
    expect(body.type).toBe("OW");
    expect(body.flights[0]).toMatchObject({ startPoint: "HAN", endPoint: "SGN" });
  });

  it("provider HTTP error surfaces as AirdataError without body echo", async () => {
    const fetchFn = (async () => ({
      ok: false, status: 500,
      json: async () => ({ message: "secret-ish provider detail" }),
    })) as unknown as typeof fetch;
    const provider = new AirdataDevSearchProvider(CONFIG, fetchFn, async () => {});
    await expect(provider.search(OW_INPUT)).rejects.toThrow(/HTTP 500/);
    await expect(provider.search(OW_INPUT)).rejects.not.toThrow(/secret-ish/);
  });
});

describe("createApp airdata-dev search -> quote -> order (#162)", () => {
  let server: Server;
  let base: string;
  let store: InMemoryStore;
  const saved = { ...process.env };

  beforeAll(async () => {
    process.env.PROVIDER_MODE = "airdata-dev";
    process.env.AIRDATA_API_KEY = "test-key-not-real";
    delete process.env.NODE_ENV;
    store = new InMemoryStore();
    const fetchFn = (async (url: string) => {
      const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
      if (url.endsWith("/flights/search")) return json({ data: "search-test-2" });
      if (url.includes("/flights/search/search-test-2")) {
        return json({ status: "Succeeded", completedJobs: 1, numberOfJobs: 1, resources: ["res-1"] });
      }
      return json({ source: "9G", trips: [trip()] });
    }) as unknown as typeof fetch;
    server = createApp(store, undefined, {
      airdataSearchProvider: new AirdataDevSearchProvider(CONFIG, fetchFn, async () => {}),
    }).listen(0);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(() => {
    server.close();
    for (const k of ["PROVIDER_MODE", "AIRDATA_API_KEY", "NODE_ENV"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  afterEach(() => {});

  it("search returns real-shaped offers; snapshot flows to the order, never to FE", async () => {
    const sessionRes = await fetch(`${base}/api/v1/session`);
    const cookie = (sessionRes.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await sessionRes.json();
    const call = async (method: string, path: string, body?: unknown, headers: any = {}) => {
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
    const future = new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);
    const created = await call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: future,
      passengers: { adults: 1, children: 0, infants: 0 },
    });
    expect(created.status).toBe(202);
    const search = await call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
    expect(search.status).toBe(200);
    expect(search.body.offers).toHaveLength(1);
    expect(JSON.stringify(search.body)).not.toContain("test-fare-token");
    const offer = search.body.offers[0];
    const pkg = offer.farePackages[0];
    const quote = await call("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId, offerId: offer.offerId, packageId: pkg.packageId,
    });
    expect(quote.status).toBe(201);
    expect(JSON.stringify(quote.body)).not.toContain("test-fare-token");
    const order = await call("POST", "/api/v1/orders", {
      quoteId: quote.body.quoteId,
      acceptedTerms: true,
      passengers: [{
        type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01",
      }],
      contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0900000000" },
    }, { "Idempotency-Key": "airdata-test-order-1" });
    expect(order.status).toBe(201);
    expect(JSON.stringify(order.body)).not.toContain("test-fare-token");
    expect(order.body.providerBookingCode).toBeNull();
    // Server-side: the order carries the snapshot for the worker.
    const stored = await store.getOrder(order.body.orderId, session.sessionId);
    const snap = stored?.providerSnapshot as any;
    expect(snap?.provider).toBe("airdata-dev");
    expect(snap?.itineraries).toHaveLength(1);
    expect(JSON.stringify(snap)).toContain("test-fare-token");
    const health = await (await fetch(`${base}/health`)).json();
    expect(health.providerMode).toBe("airdata-dev");
  });
});
