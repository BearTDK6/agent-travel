import { describe, expect, it } from "vitest";
import { aggregateLegStatus, paymentBlockedFor, type LegStatus } from "../src/legs.js";
import { confirmHold, lookupByReference, pnrFor, retrieveBooking } from "../src/hold.js";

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
  it("any UNKNOWN (no partial) -> UNKNOWN, never guessed", () => {
    expect(aggregateLegStatus(legs("UNKNOWN"))).toBe("UNKNOWN");
    expect(aggregateLegStatus(legs("HELD", "UNKNOWN"))).toBe("UNKNOWN");
    expect(aggregateLegStatus(legs("REJECTED", "UNKNOWN"))).toBe("UNKNOWN");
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
      { direction: "outbound", status: "HELD", pnr: pnrFor("client-ref-1:outbound"), reason: null, scheduleChanged: false },
      { direction: "return", status: "REJECTED", pnr: null, reason: "RETURN_SOLD_OUT", scheduleChanged: false },
    ]);
    expect(aggregateLegStatus(result.legs)).toBe("PARTIAL");
  });

  it("confirmHold schedule-changed: held with a +90m schedule-changed leg", () => {
    const result = confirmHold("client-ref-1", "schedule-changed", 1_500_000, 50_000);
    expect(result.outcome).toBe("held");
    expect(result.legs).toEqual([{
      direction: "outbound", status: "HELD", pnr: pnrFor("client-ref-1"),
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
