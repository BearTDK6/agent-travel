/**
 * OTA-011 (#12): standard test data — unit checks that the fixtures are
 * deterministic, age-band correct, integer-VND and free of real
 * customer data. The live contract against FakeFlightProvider/API is
 * apps/api/test/ota011-contract.test.ts.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  FIXTURE_CONTACT,
  FIXTURE_FARE_RATIOS,
  FIXTURE_FARE_TABLE,
  FIXTURE_ROUTE,
  FIXTURE_SCENARIOS,
  FakeClock,
  fixturePassenger,
  fixturePassengers,
  fixtureUnitFareVnd,
} from "../src/fixtures.js";

function ageOn(dateOfBirth: string, onDate: string): number {
  const [by, bm, bd] = dateOfBirth.split("-").map(Number);
  const [oy, om, od] = onDate.split("-").map(Number);
  let age = oy - by;
  if (om < bm || (om === bm && od < bd)) age -= 1;
  return age;
}

describe("OTA-011 FakeClock", () => {
  it("is deterministic and advance/set move departure dates exactly", () => {
    const clock = new FakeClock("2026-12-12T00:00:00.000Z");
    expect(clock.nowIso()).toBe("2026-12-12T00:00:00.000Z");
    expect(clock.departureDate()).toBe("2026-12-26");
    expect(clock.departureDate(0)).toBe("2026-12-12");
    clock.advance(24 * 3600_000);
    expect(clock.departureDate()).toBe("2026-12-27");
    clock.set("2027-01-01T12:00:00.000Z");
    expect(clock.nowMs()).toBe(Date.parse("2027-01-01T12:00:00.000Z"));
    expect(() => new FakeClock("not-a-date")).toThrow();
    expect(() => clock.set("not-a-date")).toThrow();
  });
});

describe("OTA-011 sample passengers", () => {
  it("always lands in the right age band at departure, leap days included", () => {
    for (const departure of ["2026-12-26", "2028-02-29", "2030-06-15", "2027-01-01"]) {
      expect(ageOn(fixturePassenger("ADT", departure).dateOfBirth, departure)).toBe(30);
      expect(ageOn(fixturePassenger("CHD", departure).dateOfBirth, departure)).toBe(7);
      expect(ageOn(fixturePassenger("INF", departure).dateOfBirth, departure)).toBe(1);
    }
  });

  it("builds ADT+CHD+INF mixes with each infant linked to a distinct adult", () => {
    const pax = fixturePassengers({ adults: 2, children: 1, infants: 2 }, "2026-12-26");
    expect(pax.map((p) => p.type)).toEqual(["ADT", "ADT", "CHD", "INF", "INF"]);
    expect(pax[3].associatedAdultIndex).toBe(0);
    expect(pax[4].associatedAdultIndex).toBe(1);
    expect(() => fixturePassengers({ adults: 0, children: 1, infants: 0 }, "2026-12-26"))
      .toThrow();
    expect(() => fixturePassengers({ adults: 1, children: 0, infants: 2 }, "2026-12-26"))
      .toThrow();
  });

  it("contact is invented: reserved domain and obviously fake phone", () => {
    expect(FIXTURE_CONTACT.email.endsWith("@example.com")).toBe(true);
    expect(FIXTURE_CONTACT.phone).toBe("0900000000");
  });
});

describe("OTA-011 fare table", () => {
  it("is integer VND with the hard cases (duplicate flight no., shared class)", () => {
    expect(FIXTURE_ROUTE).toEqual({ origin: "HAN", destination: "SGN" });
    expect(FIXTURE_FARE_TABLE).toHaveLength(5);
    const vn210 = FIXTURE_FARE_TABLE.filter((f) => f.flightNumber === "VN210");
    expect(vn210.map((f) => f.departTime)).toEqual(["06:00", "13:30"]);
    const vj120 = FIXTURE_FARE_TABLE.find((f) => f.flightNumber === "VJ120");
    expect(vj120?.packages.map((p) => p.bookingClass)).toEqual(["E", "E"]);
    expect(vj120?.packages.map((p) => p.baggageKg)).toEqual([0, 20]);
    for (const flight of FIXTURE_FARE_TABLE) {
      expect(Number.isInteger(flight.adultBaseFareVnd)).toBe(true);
      for (const pkg of flight.packages) {
        for (const type of ["ADT", "CHD", "INF"] as const) {
          const unit = fixtureUnitFareVnd(flight, pkg, type);
          expect(Number.isInteger(unit)).toBe(true);
          expect(unit % 1000).toBe(0);
          expect(unit).toBeGreaterThan(0);
        }
      }
    }
    expect(FIXTURE_FARE_RATIOS).toEqual({ ADT: 1, CHD: 0.75, INF: 0.1 });
  });
});

describe("OTA-011 provider scenarios", () => {
  it("covers one success and every failure path exactly once", () => {
    const names = FIXTURE_SCENARIOS.map((s) => s.scenario);
    expect(new Set(names).size).toBe(names.length);
    expect(names.sort()).toEqual([
      "lost-response", "lost-response-unresolved", "partial-return-failed",
      "partial-return-unknown", "price-change", "rejected",
      "schedule-changed", "sold-out", "success",
    ]);
    expect(FIXTURE_SCENARIOS.filter((s) => s.kind === "success")).toHaveLength(1);
    for (const s of FIXTURE_SCENARIOS) {
      expect(s.note.length).toBeGreaterThan(0);
      if (s.expectedErrorCode !== null) expect(s.stage).toBe("quote");
    }
    const soldOut = FIXTURE_SCENARIOS.find((s) => s.scenario === "sold-out");
    expect(soldOut?.expectedErrorCode).toBe("SOLD_OUT");
    expect(soldOut?.expectedOrderStatus).toBeNull();
  });

  it("shared constants are frozen and invalid inputs fail loudly (QA #147)", () => {
    expect(Object.isFrozen(FIXTURE_FARE_TABLE)).toBe(true);
    expect(Object.isFrozen(FIXTURE_FARE_TABLE[0])).toBe(true);
    expect(Object.isFrozen(FIXTURE_FARE_TABLE[0].packages)).toBe(true);
    expect(Object.isFrozen(FIXTURE_CONTACT)).toBe(true);
    expect(Object.isFrozen(FIXTURE_SCENARIOS)).toBe(true);
    expect(Object.isFrozen(FIXTURE_SCENARIOS[0])).toBe(true);
    expect(Object.isFrozen(FIXTURE_ROUTE)).toBe(true);
    expect(() => fixturePassengers({ adults: 1, children: -1, infants: 0 }, "2026-12-26")).toThrow();
    expect(() => fixturePassengers({ adults: 1.5, children: 0, infants: 0 }, "2026-12-26")).toThrow();
    expect(() => fixturePassenger("ADT", "2027-02-30")).toThrow();
    expect(() => fixturePassenger("ADT", "not-a-date")).toThrow();
    const clock = new FakeClock("2026-12-12T00:00:00.000Z");
    expect(() => clock.advance(Number.NaN)).toThrow();
    expect(() => clock.advance(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => clock.departureDate(1.5)).toThrow();
  });

  it("fixture source carries no secret/PNR/OTP-shaped real data", () => {
    const source = readFileSync(new URL("../src/fixtures.ts", import.meta.url), "utf8");
    // No credentials, tokens or real-looking contact channels; the only
    // email/phone in the module are the invented FIXTURE_CONTACT values.
    expect(source).not.toMatch(/(api[_-]?key|secret|password|bearer)\s*[:=]/i);
    expect(source.match(/[\w.]+@[\w.]+/g)).toEqual(["khach.mau@example.com"]);
    expect(source.match(/0\d{9}/g)).toEqual(["0900000000"]);
  });
});
