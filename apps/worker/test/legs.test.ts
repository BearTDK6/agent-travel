import { describe, expect, it } from "vitest";
import { aggregateLegStatus, paymentBlockedFor, type LegStatus } from "../src/legs.js";
import { confirmHold, holdCodeFor, lookupByReference, pnrFor, retrieveBooking } from "../src/hold.js";

const legs = (...statuses: LegStatus[]) => statuses.map((status) => ({ status }));

describe("aggregateLegStatus (OTA-043)", () => {
  it("no legs is PENDING (nothing sent yet)", () => {
    expect(aggregateLegStatus([])).toBe("PENDING");
  });
  it("all HELD -> HELD, all REJECTED -> REJECTED", () => {
    expect(aggregateLegStatus(legs("HELD"))).toBe("HELD");
    expect(aggregateLegStatus(legs("HELD", "HELD"))).toBe("HELD");
    expect(aggregateLegStatus(legs("REJECTED", "REJECTED"))).toBe("REJECTED");
  });
  it("any HELD + any REJECTED -> PARTIAL, even with an UNKNOWN leg", () => {
    expect(aggregateLegStatus(legs("HELD", "REJECTED"))).toBe("PARTIAL");
    expect(aggregateLegStatus(legs("REJECTED", "HELD"))).toBe("PARTIAL");
    expect(aggregateLegStatus(legs("HELD", "REJECTED", "UNKNOWN"))).toBe("PARTIAL");
  });
  it("any UNKNOWN (no held leg) -> UNKNOWN, never guessed", () => {
    expect(aggregateLegStatus(legs("UNKNOWN"))).toBe("UNKNOWN");
    expect(aggregateLegStatus(legs("REJECTED", "UNKNOWN"))).toBe("UNKNOWN");
  });
  it("HELD + UNKNOWN -> PARTIAL (OTA-RT-01 partial-return-unknown)", () => {
    expect(aggregateLegStatus(legs("HELD", "UNKNOWN"))).toBe("PARTIAL");
    expect(aggregateLegStatus(legs("UNKNOWN", "HELD"))).toBe("PARTIAL");
  });
  it("otherwise PENDING", () => {
    expect(aggregateLegStatus(legs("PENDING"))).toBe("PENDING");
    expect(aggregateLegStatus(legs("HELD", "PENDING"))).toBe("PENDING");
    expect(aggregateLegStatus(legs("PENDING", "REJECTED"))).toBe("PENDING");
  });
});

describe("paymentBlockedFor (OTA-043)", () => {
  it("blocks PARTIAL and any schedule-changed leg, nothing else", () => {
    expect(paymentBlockedFor("PARTIAL", [{ scheduleChanged: false }])).toBe(true);
    expect(paymentBlockedFor("HELD", [{ scheduleChanged: true }])).toBe(true);
    expect(paymentBlockedFor("HELD", [{ scheduleChanged: false }, { scheduleChanged: true }])).toBe(true);
    expect(paymentBlockedFor("HELD", [{ scheduleChanged: false }])).toBe(false);
    expect(paymentBlockedFor("PENDING", [])).toBe(false);
  });
});

describe("fake provider legs (OTA-043)", () => {
  it("confirmHold partial-return-failed: outbound HELD on its own PNR, return REJECTED", () => {
    const result = confirmHold("client-ref-1", "partial-return-failed", 1_500_000, 50_000);
    expect(result.outcome).toBe("partial");
    expect(result.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(result.confirmedTotalVnd).toBeNull();
    expect(result.priceDeltaVnd).toBeNull();
    expect(result.reason).toBe("RETURN_SOLD_OUT");
    expect(result.legs).toEqual([
      { direction: "outbound", status: "HELD", pnr: pnrFor("client-ref-1:outbound"),
        holdCode: holdCodeFor("client-ref-1"), totalPriceVnd: 1_450_000,
        departureAt: null, reason: null, scheduleChanged: false },
      { direction: "return", status: "REJECTED", pnr: null, holdCode: null,
        totalPriceVnd: null, departureAt: null,
        reason: "RETURN_SOLD_OUT", scheduleChanged: false },
    ]);
    expect(aggregateLegStatus(result.legs)).toBe("PARTIAL");
  });

  it("confirmHold schedule-changed: held with a +90m schedule-changed leg", () => {
    const result = confirmHold("client-ref-1", "schedule-changed", 1_500_000, 50_000);
    expect(result.outcome).toBe("held");
    expect(result.legs).toEqual([{
      direction: "outbound", status: "HELD", pnr: pnrFor("client-ref-1"),
      holdCode: holdCodeFor("client-ref-1"), totalPriceVnd: 1_450_000,
      departureAt: null,
      reason: null, scheduleChanged: true, departureOffsetMinutes: 90,
    }]);
    expect(paymentBlockedFor("HELD", result.legs)).toBe(true);
  });

  it("retrieveBooking / lookupByReference surface the partial truth", () => {
    const retrieved = retrieveBooking("client-ref-1", "partial-return-failed", 1_500_000, 50_000, 123);
    expect(retrieved.status).toBe("PARTIAL");
    expect(retrieved.legs.map((l) => l.status)).toEqual(["HELD", "REJECTED"]);
    const lookup = lookupByReference("client-ref-1", "partial-return-failed", 1_500_000, 50_000);
    expect(lookup.outcome).toBe("partial");
    expect(lookup.pnr).toBe(pnrFor("client-ref-1:outbound"));
    const changed = lookupByReference("client-ref-1", "schedule-changed", 1_500_000, 50_000);
    expect(changed.outcome).toBe("held");
    expect(changed.legs[0].scheduleChanged).toBe(true);
  });
});

describe("round-trip provider legs (OTA-RT-01)", () => {
  const trip = {
    tripType: "RT" as const,
    legs: [
      { direction: "outbound" as const, departureAt: "2026-12-20T06:00:00+07:00" },
      { direction: "return" as const, departureAt: "2026-12-23T06:00:00+07:00" },
    ],
    directionPrices: [
      { direction: "outbound" as const, totalPriceVnd: 725_000 },
      { direction: "return" as const, totalPriceVnd: 725_000 },
    ],
  };

  it("RT success: 2 HELD legs, distinct PNR/holdCode, per-direction fare/departure", () => {
    const result = confirmHold("client-ref-1", "success", 1_500_000, 50_000, trip);
    expect(result.outcome).toBe("held");
    expect(result.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(result.confirmedTotalVnd).toBe(1_500_000);
    expect(result.legs).toEqual([
      { direction: "outbound", status: "HELD", pnr: pnrFor("client-ref-1:outbound"),
        holdCode: holdCodeFor("client-ref-1:outbound"), totalPriceVnd: 725_000,
        departureAt: "2026-12-20T06:00:00+07:00", reason: null, scheduleChanged: false },
      { direction: "return", status: "HELD", pnr: pnrFor("client-ref-1:return"),
        holdCode: holdCodeFor("client-ref-1:return"), totalPriceVnd: 725_000,
        departureAt: "2026-12-23T06:00:00+07:00", reason: null, scheduleChanged: false },
    ]);
    expect(result.legs[0].pnr).not.toBe(result.legs[1].pnr);
    expect(result.legs[0].holdCode).not.toBe(result.legs[1].holdCode);
  });

  it("RT lost-response: both UNKNOWN; retrieve/lookup resolve both HELD", () => {
    const lost = confirmHold("client-ref-1", "lost-response", 1_500_000, 50_000, trip);
    expect(lost.outcome).toBe("unknown");
    expect(lost.legs.map((l) => [l.direction, l.status, l.pnr, l.holdCode, l.totalPriceVnd]))
      .toEqual([
        ["outbound", "UNKNOWN", null, null, 725_000],
        ["return", "UNKNOWN", null, null, 725_000],
      ]);
    const retrieved = retrieveBooking("client-ref-1", "lost-response", 1_500_000, 50_000, 123, trip);
    expect(retrieved.status).toBe("HELD");
    expect(retrieved.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(retrieved.confirmedTotalVnd).toBe(1_500_000);
    expect(retrieved.legs.map((l) => [l.status, l.pnr, l.holdCode, l.totalPriceVnd]))
      .toEqual([
        ["HELD", pnrFor("client-ref-1:outbound"), holdCodeFor("client-ref-1:outbound"), 725_000],
        ["HELD", pnrFor("client-ref-1:return"), holdCodeFor("client-ref-1:return"), 725_000],
      ]);
    const lookup = lookupByReference("client-ref-1", "lost-response", 1_500_000, 50_000, trip);
    expect(lookup.outcome).toBe("held");
    expect(lookup.legs).toEqual(retrieved.legs);
  });

  it("RT rejected/sold-out: both legs REJECTED with direction fare recorded", () => {
    for (const scenario of ["rejected", "sold-out"]) {
      const result = confirmHold("client-ref-1", scenario, 1_500_000, 50_000, trip);
      expect(result.outcome).toBe("rejected");
      expect(result.legs.map((l) => [l.direction, l.status, l.pnr, l.holdCode, l.totalPriceVnd]))
        .toEqual([
          ["outbound", "REJECTED", null, null, 725_000],
          ["return", "REJECTED", null, null, 725_000],
        ]);
      const retrieved = retrieveBooking("client-ref-1", scenario, 1_500_000, 50_000, 1, trip);
      expect(retrieved.status).toBe("REJECTED");
      expect(retrieved.legs).toHaveLength(2);
    }
  });

  it("partial-return-unknown: outbound HELD, return UNKNOWN -> PARTIAL", () => {
    const result = confirmHold("client-ref-1", "partial-return-unknown", 1_500_000, 50_000, trip);
    expect(result.outcome).toBe("partial");
    expect(result.reason).toBe("RETURN_UNKNOWN");
    expect(result.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(result.confirmedTotalVnd).toBeNull();
    expect(result.legs.map((l) => [l.direction, l.status, l.totalPriceVnd]))
      .toEqual([["outbound", "HELD", 725_000], ["return", "UNKNOWN", 725_000]]);
    expect(result.legs[0].holdCode).toBe(holdCodeFor("client-ref-1:outbound"));
    expect(result.legs[1].pnr).toBeNull();
    expect(result.legs[1].holdCode).toBeNull();
    expect(aggregateLegStatus(result.legs)).toBe("PARTIAL");
    const retrieved = retrieveBooking("client-ref-1", "partial-return-unknown", 1_500_000, 50_000, 1, trip);
    expect(retrieved.status).toBe("PARTIAL");
    expect(retrieved.legs.map((l) => l.status)).toEqual(["HELD", "UNKNOWN"]);
    // Also works on a legacy OW-shaped order (scenario forces 2 legs).
    const ow = confirmHold("client-ref-1", "partial-return-unknown", 1_500_000, 50_000);
    expect(ow.outcome).toBe("partial");
    expect(ow.legs.map((l) => l.status)).toEqual(["HELD", "UNKNOWN"]);
  });

  it("partial-return-failed on RT: return fare known, outbound codes per-direction", () => {
    const result = confirmHold("client-ref-1", "partial-return-failed", 1_500_000, 50_000, trip);
    expect(result.outcome).toBe("partial");
    expect(result.legs[0].holdCode).toBe(holdCodeFor("client-ref-1:outbound"));
    expect(result.legs[1]).toMatchObject({
      status: "REJECTED", pnr: null, holdCode: null, totalPriceVnd: 725_000,
      departureAt: "2026-12-23T06:00:00+07:00",
    });
  });

  it("RT price-change: each direction fare scaled, fee once/unchanged", () => {
    const result = confirmHold("client-ref-1", "price-change", 1_500_000, 50_000, trip);
    // 725.000 x1,08 = 783.000 per direction; +50.000 fee once.
    expect(result.legs.map((l) => l.totalPriceVnd)).toEqual([783_000, 783_000]);
    expect(result.confirmedTotalVnd).toBe(783_000 * 2 + 50_000);
    expect(result.priceDeltaVnd).toBe(result.confirmedTotalVnd! - 1_500_000);
  });
});
