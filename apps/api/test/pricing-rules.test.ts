/**
 * OTA-026 (#27) — Pricing rules, locked to the last VND.
 *
 * These tests pin the numbers published in docs/pricing-rules.md. If a
 * pricing rule changes, this file must change together with the doc and
 * the PO approval (see the doc's "Ai duyệt thay đổi phí" section).
 * Source of truth for the arithmetic: apps/api/src/domain.ts pricePackage
 * (ADT 100% / CHD 75% / INF 10% of the adult base fare, rounded to the
 * nearest 1,000 VND; service fee 50,000 VND per ADT+CHD, INF free;
 * total = sum(priceBreakdown) + serviceFeeVnd).
 */
import { describe, expect, it } from "vitest";
import { fakeOffers, pricePackage, roundToThousand } from "../src/domain.js";

const ONE_ADT = { adults: 1, children: 0, infants: 0 };

describe("OTA-026 pricing rules (docs/pricing-rules.md)", () => {
  it("VJ120 Eco Light, 1 ADT: 990.000 + 50.000 = 1.040.000", () => {
    const priced = pricePackage(990_000, ONE_ADT);
    expect(priced.priceBreakdown).toEqual([
      { passengerType: "ADT", count: 1, unitPriceVnd: 990_000, totalVnd: 990_000 },
    ]);
    expect(priced.serviceFeeVnd).toBe(50_000);
    expect(priced.totalPriceVnd).toBe(1_040_000);
  });

  it("VJ120 Eco Plus, 1 ADT: 1.170.000 + 50.000 = 1.220.000", () => {
    const priced = pricePackage(990_000 + 180_000, ONE_ADT);
    expect(priced.totalPriceVnd).toBe(1_220_000);
    expect(priced.serviceFeeVnd).toBe(50_000);
  });

  it("VN210 06:00, 1 ADT: ECO 1.500.000 / FLEX 1.850.000", () => {
    expect(pricePackage(1_450_000, ONE_ADT).totalPriceVnd).toBe(1_500_000);
    expect(pricePackage(1_450_000 + 350_000, ONE_ADT).totalPriceVnd).toBe(1_850_000);
  });

  it("2 ADT + 1 CHD + 1 INF @ 990.000: 2.822.000 + 150.000 = 2.972.000", () => {
    const priced = pricePackage(990_000, { adults: 2, children: 1, infants: 1 });
    expect(priced.priceBreakdown).toEqual([
      { passengerType: "ADT", count: 2, unitPriceVnd: 990_000, totalVnd: 1_980_000 },
      { passengerType: "CHD", count: 1, unitPriceVnd: 743_000, totalVnd: 743_000 },
      { passengerType: "INF", count: 1, unitPriceVnd: 99_000, totalVnd: 99_000 },
    ]);
    expect(priced.serviceFeeVnd).toBe(150_000);
    expect(priced.totalPriceVnd).toBe(2_972_000);
  });

  it("INF is fee-free: 1 ADT + 2 INF @ 1.000.000 = 1.250.000", () => {
    const priced = pricePackage(1_000_000, { adults: 1, children: 0, infants: 2 });
    expect(priced.serviceFeeVnd).toBe(50_000);
    expect(priced.totalPriceVnd).toBe(1_250_000);
  });

  it("rounding is to the nearest 1.000 VND (half up)", () => {
    expect(roundToThousand(749_250)).toBe(749_000); // CHD of 999.000
    expect(roundToThousand(99_900)).toBe(100_000); // INF of 999.000
    expect(roundToThousand(999_500)).toBe(1_000_000);
    expect(pricePackage(999_000, ONE_ADT).totalPriceVnd).toBe(1_049_000);
  });

  it("fakeOffers HAN->SGN totals match the doc examples", () => {
    const offers = fakeOffers("HAN", "SGN", "2026-12-20", ONE_ADT);
    expect(offers).toHaveLength(5);
    for (const offer of offers) {
      for (const pkg of offer.farePackages) {
        const lines = pkg.priceBreakdown.reduce((s, l) => s + l.totalVnd, 0);
        expect(pkg.totalPriceVnd).toBe(lines + pkg.serviceFeeVnd);
      }
    }
    const vj120 = offers.find((o) => o.flightNumber === "VJ120");
    expect(vj120).toBeDefined();
    expect(vj120!.farePackages.map((p) => [p.name, p.totalPriceVnd])).toEqual([
      ["Eco Light", 1_040_000],
      ["Eco Plus", 1_220_000],
    ]);
  });

  it("price-change re-quote: fare lines x1.08, fee unchanged", () => {
    // VJ120 Eco Light 1 ADT: fare 990.000 -> 1.069.000, total 1.119.000
    // (was 1.040.000, delta +79.000). Mirrors app.ts price-change branch.
    const repriced = pricePackage(roundToThousand(990_000 * 1.08), ONE_ADT);
    expect(repriced.priceBreakdown[0].unitPriceVnd).toBe(1_069_000);
    expect(repriced.serviceFeeVnd).toBe(50_000);
    expect(repriced.totalPriceVnd).toBe(1_119_000);
    // VN210 ECO 1 ADT: fare 1.450.000 -> 1.566.000, total 1.616.000
    // (was 1.500.000, delta +116.000).
    const vn = pricePackage(roundToThousand(1_450_000 * 1.08), ONE_ADT);
    expect(vn.totalPriceVnd).toBe(1_616_000);
  });
});
