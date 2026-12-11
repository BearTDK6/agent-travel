/**
 * OTA-017 (#18) — normalize itineraries and fare packages.
 * TC-06: same flight number at different times stays distinguishable.
 * TC-07: two packages sharing a booking class stay distinguishable.
 * No real passenger data: all fixtures are synthetic.
 */
import { describe, expect, it } from "vitest";
import type { FlightOffer, FlightSegment } from "@ota/contracts";
import {
  assertNoDuplicateOfferKeys,
  assertNoDuplicatePackageKeys,
  buildOfferKey,
  buildPackageKey,
  fareGroupCode,
  normalizeOffer,
  NormalizationError,
} from "../src/normalize.js";
import { fakeOffers } from "../src/domain.js";

const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

function segment(over: Partial<FlightSegment> & { leg?: number }): FlightSegment {
  return {
    leg: 1,
    airlineCode: "VN",
    flightNumber: "VN210",
    origin: "HAN",
    destination: "SGN",
    departureAt: "2026-12-20T06:00:00+07:00",
    arrivalAt: "2026-12-20T08:05:00+07:00",
    durationMinutes: 125,
    ...over,
  };
}

function offerInput(over: Record<string, unknown> = {}) {
  return {
    tripType: "OW" as const,
    direction: "outbound" as const,
    cabinClass: "ECONOMY" as const,
    segments: [segment({})],
    origin: "HAN",
    destination: "SGN",
    departureAt: "2026-12-20T06:00:00+07:00",
    arrivalAt: "2026-12-20T08:05:00+07:00",
    durationMinutes: 125,
    ...over,
  };
}

describe("normalizeOffer — segments, direction, cabin (OTA-017)", () => {
  it("direct flight: 1 segment, stops=0, offerKey is a 64-hex sha256", () => {
    const n = normalizeOffer(offerInput());
    expect(n.stops).toBe(0);
    expect(n.segments).toHaveLength(1);
    expect(n.segments[0].leg).toBe(1);
    expect(n.offerKey).toMatch(/^[0-9a-f]{64}$/);
    expect(n.offerKey).toBe(buildOfferKey(offerInput()));
  });

  it("connecting trip: 2 legs, stops=1, layover included in total duration", () => {
    const n = normalizeOffer(offerInput({
      segments: [
        segment({ origin: "HAN", destination: "DAD", departureAt: "2026-12-20T06:00:00+07:00", arrivalAt: "2026-12-20T07:20:00+07:00", durationMinutes: 80 }),
        segment({ leg: 2, airlineCode: "VN", flightNumber: "VN123", origin: "DAD", destination: "SGN", departureAt: "2026-12-20T08:30:00+07:00", arrivalAt: "2026-12-20T10:00:00+07:00", durationMinutes: 90 }),
      ],
      arrivalAt: "2026-12-20T10:00:00+07:00",
      durationMinutes: 240, // 80 + 70 layover + 90
    }));
    expect(n.stops).toBe(1);
    expect(n.segments.map((s) => s.leg)).toEqual([1, 2]);
    expect(n.segments[1].flightNumber).toBe("VN123");
  });

  it("rejects non-contiguous segments, time travel, and origin/destination mismatch", () => {
    expect(() =>
      normalizeOffer(offerInput({
        segments: [
          segment({ origin: "HAN", destination: "DAD", arrivalAt: "2026-12-20T07:20:00+07:00", durationMinutes: 80 }),
          segment({ leg: 2, origin: "HUE", destination: "SGN", departureAt: "2026-12-20T08:30:00+07:00", arrivalAt: "2026-12-20T10:00:00+07:00", durationMinutes: 90 }),
        ],
        arrivalAt: "2026-12-20T10:00:00+07:00",
        durationMinutes: 240,
      })),
    ).toThrow(NormalizationError);
    expect(() =>
      normalizeOffer(offerInput({
        segments: [segment({ arrivalAt: "2026-12-20T05:00:00+07:00" })],
        arrivalAt: "2026-12-20T05:00:00+07:00",
        durationMinutes: 125,
      })),
    ).toThrow(NormalizationError);
    expect(() => normalizeOffer(offerInput({ segments: [] }))).toThrow(NormalizationError);
    expect(() => normalizeOffer(offerInput({ origin: "SGN" }))).toThrow(NormalizationError);
  });

  it("return direction and business cabin change the offerKey", () => {
    const base = normalizeOffer(offerInput());
    const ret = normalizeOffer(offerInput({ direction: "return" as const }));
    const biz = normalizeOffer(offerInput({ cabinClass: "BUSINESS" as const }));
    expect(ret.offerKey).not.toBe(base.offerKey);
    expect(biz.offerKey).not.toBe(base.offerKey);
    expect(ret.direction).toBe("return");
    expect(biz.cabinClass).toBe("BUSINESS");
  });
});

describe("offerKey / packageKey identity (TC-06 / TC-07)", () => {
  it("TC-06: VN210 06:00 vs 13:30 have different offerKeys and offerIds", () => {
    const offers = fakeOffers("HAN", "SGN", futureDate(), { adults: 1, children: 0, infants: 0 });
    const vn210 = offers.filter((o) => o.flightNumber === "VN210");
    expect(vn210).toHaveLength(2);
    expect(vn210[0].offerKey).not.toBe(vn210[1].offerKey);
    expect(vn210[0].offerId).not.toBe(vn210[1].offerId);
    // Deterministic: rebuilding the same search gives the same keys.
    const again = fakeOffers("HAN", "SGN", futureDate(), { adults: 1, children: 0, infants: 0 });
    expect(again.map((o) => o.offerKey)).toEqual(offers.map((o) => o.offerKey));
    expect(again.map((o) => o.offerId)).toEqual(offers.map((o) => o.offerId));
    expect(() => assertNoDuplicateOfferKeys(offers)).not.toThrow();
  });

  it("TC-07: VJ120 two packages share bookingClass E but differ in fareGroup/baggage/key", () => {
    const offers = fakeOffers("HAN", "SGN", futureDate(), { adults: 1, children: 0, infants: 0 });
    const vj120 = offers.find((o) => o.flightNumber === "VJ120");
    expect(vj120).toBeTruthy();
    const [light, plus] = vj120!.farePackages;
    expect(light.bookingClass).toBe(plus.bookingClass);
    expect(light.fareGroup).toBe("ECO_LIGHT");
    expect(plus.fareGroup).toBe("ECO_PLUS");
    expect(light.baggageKg).toBe(0);
    expect(plus.baggageKg).toBe(20);
    expect(light.packageKey).not.toBe(plus.packageKey);
    expect(light.packageId).not.toBe(plus.packageId);
    expect(() => assertNoDuplicatePackageKeys(vj120!)).not.toThrow();
  });

  it("packageKey ignores price: same package repriced keeps its identity", () => {
    const offers = fakeOffers("HAN", "SGN", futureDate(), { adults: 1, children: 0, infants: 0 });
    const pkg = offers[0].farePackages[0];
    const repriced = { ...pkg, totalPriceVnd: pkg.totalPriceVnd + 100_000 };
    expect(buildPackageKey(offers[0].offerKey, repriced)).toBe(pkg.packageKey);
  });

  it("duplicate offerKeys / packageKeys are rejected", () => {
    const offers = fakeOffers("HAN", "SGN", futureDate(), { adults: 1, children: 0, infants: 0 });
    const dup = [...offers, { ...offers[0] }] as FlightOffer[];
    expect(() => assertNoDuplicateOfferKeys(dup)).toThrow(NormalizationError);
    const badOffer = {
      ...offers[0],
      farePackages: [offers[0].farePackages[0], { ...offers[0].farePackages[0] }],
    } as FlightOffer;
    expect(() => assertNoDuplicatePackageKeys(badOffer)).toThrow(NormalizationError);
  });
});

describe("fareGroupCode — Airdata fareType/groupClass mapping", () => {
  it("maps known fare types and falls back to UPPER_SNAKE", () => {
    expect(fareGroupCode("Economy Lite")).toBe("ECO_LITE");
    expect(fareGroupCode("  eco  ")).toBe("ECO");
    expect(fareGroupCode("SkyBoss")).toBe("SKYBOSS");
    expect(fareGroupCode("Economy Flex")).toBe("ECO_FLEX");
    expect(fareGroupCode("Super Saver Plus")).toBe("SUPER_SAVER_PLUS");
    expect(fareGroupCode("")).toBe("UNKNOWN");
    expect(fareGroupCode("", "custom-group")).toBe("CUSTOM_GROUP");
  });
});

describe("fakeOffers normalized shape (OTA-017)", () => {
  it("every offer has segments, tripType, direction, cabin and keys", () => {
    const offers = fakeOffers("HAN", "SGN", futureDate(), { adults: 1, children: 0, infants: 0 });
    for (const o of offers) {
      expect(o.tripType).toBe("OW");
      expect(o.direction).toBe("outbound");
      expect(o.cabinClass).toBe("ECONOMY");
      expect(o.segments).toHaveLength(1);
      expect(o.segments[0].flightNumber).toBe(o.flightNumber);
      expect(o.segments[0].origin).toBe(o.origin);
      expect(o.segments[0].destination).toBe(o.destination);
      expect(o.stops).toBe(0);
      expect(o.offerKey).toMatch(/^[0-9a-f]{64}$/);
      for (const p of o.farePackages) {
        expect(p.packageKey).toMatch(/^[0-9a-f]{64}$/);
        expect(p.fareGroup).toBeTruthy();
        expect(p.checkedPieces).toBeGreaterThanOrEqual(0);
        expect(p.cabinPieces).toBeGreaterThanOrEqual(1);
      }
    }
  });
});
