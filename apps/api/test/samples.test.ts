import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { fakeOffers } from "../src/domain.js";
import { InMemoryStore } from "../src/store.js";
import {
  MEMORY_MAX_SAMPLES,
  MemorySampleSink,
  MongoSampleSink,
  SAMPLE_TTL_MS,
  buildSearchSample,
  type ProviderSample,
} from "../src/samples.js";
import type { FlightOffer } from "@ota/contracts";

const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sampleFor(searchId: string, recordedAt?: string): ProviderSample {
  return buildSearchSample({
    searchId,
    provider: "fake",
    providerRef: `fake-${searchId}`,
    scenario: "success",
    origin: "HAN",
    destination: "SGN",
    departureDate: futureDate(),
    passengers: { adults: 1, children: 0, infants: 0 },
    offers: fakeOffers("HAN", "SGN", futureDate(), { adults: 1, children: 0, infants: 0 }),
    recordedAt,
  });
}

describe("OTA-020 buildSearchSample (allowlist)", () => {
  it("drops every non-allowlisted field, even when the input carries them", () => {
    const offers = fakeOffers("HAN", "SGN", futureDate(), { adults: 2, children: 1, infants: 0 });
    const dirty = offers.map((o) => ({
      ...o,
      sessionId: "sess-secret",
      contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
      apiKey: "ad-api-key-secret",
      otp: "123456",
      selectedPackage: { ...o.farePackages[0], internalCostVnd: 1, pnr: "ABC123" },
      farePackages: o.farePackages.map((p) => ({ ...p, internalCostVnd: 1, pnr: "ABC123" })),
    })) as unknown as FlightOffer[];
    const sample = buildSearchSample({
      searchId: "s1",
      provider: "fake",
      providerRef: "fake-ref",
      scenario: "success",
      origin: "HAN",
      destination: "SGN",
      departureDate: futureDate(),
      passengers: { adults: 2, children: 1, infants: 0 },
      offers: dirty,
    });
    const json = JSON.stringify(sample);
    for (const banned of ["sessionId", "contact", "apiKey", "otp", "pnr", "PNR", "internalCost", "selectedPackage", "@example.com", "0901234567"]) {
      expect(json).not.toContain(banned);
    }
    // Allowlisted shape survives: route, counts, offer + package pricing.
    expect(sample.origin).toBe("HAN");
    expect(sample.passengers).toEqual({ adults: 2, children: 1, infants: 0 });
    expect(sample.offers.length).toBeGreaterThan(0);
    expect(Object.keys(sample.offers[0]).sort()).toEqual(
      ["airlineCode", "arrivalAt", "departureAt", "durationMinutes", "farePackages", "flightNumber", "offerId", "stops"],
    );
    expect(Object.keys(sample.offers[0].farePackages[0]).sort()).toEqual(
      ["baggageKg", "bookingClass", "cabinBaggageKg", "cabinPieces", "checkedPieces", "fareGroup", "name", "packageId", "serviceFeeVnd", "totalPriceVnd"],
    );
    expect(sample.offers[0].farePackages[0].totalPriceVnd).toBeGreaterThan(0);
  });
});

describe("OTA-020 MemorySampleSink (quota + TTL)", () => {
  it("dedupes one sample per searchId and counts it as droppedQuota", async () => {
    const sink = new MemorySampleSink();
    await sink.record(sampleFor("s-dedupe"));
    await sink.record(sampleFor("s-dedupe"));
    expect(sink.metrics()).toEqual({ backend: "memory", recorded: 1, droppedQuota: 1, writeErrors: 0 });
    expect(sink.size()).toBe(1);
  });

  it(`caps at ${MEMORY_MAX_SAMPLES} samples`, async () => {
    const sink = new MemorySampleSink();
    for (let i = 0; i < MEMORY_MAX_SAMPLES + 1; i++) {
      await sink.record(sampleFor(`s-cap-${i}`));
    }
    expect(sink.metrics().recorded).toBe(MEMORY_MAX_SAMPLES);
    expect(sink.metrics().droppedQuota).toBe(1);
    expect(sink.size()).toBe(MEMORY_MAX_SAMPLES);
  });

  it("prunes samples older than the 7-day TTL", async () => {
    const sink = new MemorySampleSink();
    const old = new Date(Date.now() - SAMPLE_TTL_MS - 1000).toISOString();
    await sink.record(sampleFor("s-old", old));
    // Already expired at write time: counted as recorded, pruned on read.
    expect(sink.metrics().recorded).toBe(1);
    expect(sink.size()).toBe(0);
    await sink.record(sampleFor("s-new"));
    expect(sink.size()).toBe(1);
    expect(sink.metrics().recorded).toBe(2);
  });
});

describe("OTA-020 MongoSampleSink with MongoDB down", () => {
  it("record() never throws and counts a write error", async () => {
    const sink = new MongoSampleSink("mongodb://127.0.0.1:1/ota_test");
    await expect(sink.record(sampleFor("s-dead"))).resolves.toBeUndefined();
    expect(sink.metrics().backend).toBe("mongo");
    expect(sink.metrics().writeErrors).toBeGreaterThanOrEqual(1);
    // Second write inside the 60s cooldown: still resolves, no new attempt.
    const errorsBefore = sink.metrics().writeErrors;
    await expect(sink.record(sampleFor("s-dead-2"))).resolves.toBeUndefined();
    expect(sink.metrics().writeErrors).toBe(errorsBefore);
    await sink.close();
  }, 15000);
});

describe("OTA-020 API: sampling never breaks search/booking", () => {
  let server: Server;
  let base: string;

  async function newClient() {
    const res = await fetch(`${base}/api/v1/session`);
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await res.json();
    return {
      call: async (method: string, path: string, body?: unknown) => {
        const r = await fetch(`${base}${path}`, {
          method,
          headers: {
            "content-type": "application/json", cookie,
            ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: r.status, body: await r.json().catch(() => null) };
      },
    };
  }

  describe("memory sink (no MONGO_URL)", () => {
    beforeAll(async () => {
      server = createApp(new InMemoryStore()).listen(0);
      const address = server.address();
      if (typeof address !== "object" || address === null) throw new Error("no address");
      base = `http://127.0.0.1:${address.port}`;
    });
    afterAll(() => server.close());

    it("search 202 + read 200, health shows the sample recorded", async () => {
      const client = await newClient();
      const created = await client.call("POST", "/api/v1/flight-searches", {
        origin: "HAN", destination: "SGN", departureDate: futureDate(),
        passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
      });
      expect(created.status).toBe(202);
      const read = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
      expect(read.status).toBe(200);
      expect(read.body.offers.length).toBeGreaterThan(0);
      await sleep(100);
      const health = await client.call("GET", "/health");
      expect(health.body.status).toBe("ok");
      expect(health.body.samples.backend).toBe("memory");
      expect(health.body.samples.recorded).toBeGreaterThanOrEqual(1);
      expect(health.body.samples.writeErrors).toBe(0);
    });
  });

  describe("mongo sink with MongoDB down (dead URL)", () => {
    let deadSink: MongoSampleSink;
    beforeAll(async () => {
      deadSink = new MongoSampleSink("mongodb://127.0.0.1:1/ota_test");
      server = createApp(new InMemoryStore(), deadSink).listen(0);
      const address = server.address();
      if (typeof address !== "object" || address === null) throw new Error("no address");
      base = `http://127.0.0.1:${address.port}`;
    });
    afterAll(async () => {
      server.close();
      await deadSink.close();
    });

    it("search still 202 + read still 200; health counts the write error", async () => {
      const client = await newClient();
      const created = await client.call("POST", "/api/v1/flight-searches", {
        origin: "HAN", destination: "SGN", departureDate: futureDate(),
        passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
      });
      expect(created.status).toBe(202);
      const read = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
      expect(read.status).toBe(200);
      // The fire-and-forget write fails after server selection (~2s).
      await sleep(3000);
      const health = await client.call("GET", "/health");
      expect(health.body.samples.backend).toBe("mongo");
      expect(health.body.samples.writeErrors).toBeGreaterThanOrEqual(1);
      expect(health.body.samples.recorded).toBe(0);
    }, 15000);
  });
});
