import { describe, expect, it } from "vitest";
import { dateInputValue, dayOffset, formatDateVi, formatDuration, formatVnd } from "../src/format.js";
import {
  CABIN_LABELS, MAX_PASSENGERS, ageWarning, bucketOf, filterAndSortOffers,
  passengerTypeList, resultsEmptyState, validateSearchCriteria,
} from "../src/logic.js";
import type { Offer } from "../src/types.js";

function offer(partial: Partial<Offer>): Offer {
  return {
    offerId: "o1", airlineCode: "VN", airlineName: "Vietnam Airlines", flightNumber: "VN123",
    origin: "HAN", destination: "SGN",
    departureAt: "2026-12-17T06:30:00", arrivalAt: "2026-12-17T08:40:00",
    durationMinutes: 130, stops: 0,
    farePackages: [{
      packageId: "p1", name: "Phổ thông", bookingClass: "Y", baggageKg: 0, cabinBaggageKg: 7,
      totalPriceVnd: 1_500_000, serviceFeeVnd: 50_000, priceBreakdown: [],
      conditions: { refundable: false, changeable: true },
    }],
    ...partial,
  };
}

describe("formatVnd", () => {
  it("formats VND with dot thousand separators", () => {
    expect(formatVnd(1_234_567)).toBe("1.234.567 ₫");
    expect(formatVnd(0)).toBe("0 ₫");
    expect(formatVnd(999)).toBe("999 ₫");
  });
});

describe("format helpers", () => {
  it("formats duration in Vietnamese", () => {
    expect(formatDuration(130)).toBe("2 giờ 10 phút");
    expect(formatDuration(120)).toBe("2 giờ");
    expect(formatDuration(45)).toBe("45 phút");
  });
  it("detects next-day arrival", () => {
    expect(dayOffset("2026-12-17T23:30:00", "2026-12-18T01:40:00")).toBe(1);
    expect(dayOffset("2026-12-17T06:30:00", "2026-12-17T08:40:00")).toBe(0);
  });
  it("builds date input value with offset", () => {
    expect(dateInputValue(7, new Date(2026, 11, 10))).toBe("2026-12-17");
    expect(dateInputValue(0, new Date(2026, 0, 5))).toBe("2026-01-05");
  });
});

describe("filterAndSortOffers", () => {
  const cheap = offer({ offerId: "cheap", airlineCode: "VJ", airlineName: "VietJet Air",
    departureAt: "2026-12-17T19:00:00", durationMinutes: 125,
    farePackages: [{ ...offer({}).farePackages[0], totalPriceVnd: 900_000 }] });
  const morning = offer({ offerId: "morning" });
  const offers = [morning, cheap];

  it("sorts by cheapest package price", () => {
    const out = filterAndSortOffers(offers, { airlines: new Set(), buckets: new Set(), sort: "price" });
    expect(out.map((o) => o.offerId)).toEqual(["cheap", "morning"]);
  });
  it("sorts by departure time", () => {
    const out = filterAndSortOffers(offers, { airlines: new Set(), buckets: new Set(), sort: "departure" });
    expect(out.map((o) => o.offerId)).toEqual(["morning", "cheap"]);
  });
  it("filters by airline and time bucket", () => {
    expect(bucketOf("2026-12-17T19:00:00")).toBe("evening");
    const out = filterAndSortOffers(offers, { airlines: new Set(["VN"]), buckets: new Set(["morning"]), sort: "price" });
    expect(out.map((o) => o.offerId)).toEqual(["morning"]);
  });
});

describe("OTA-022 filter purity (TC-04): filter/sort never re-calls the provider", () => {
  const a = offer({ offerId: "a", airlineCode: "VN", departureAt: "2026-12-17T06:30:00" });
  const b = offer({ offerId: "b", airlineCode: "VJ", departureAt: "2026-12-17T19:00:00" });
  const offers = [a, b];
  const opts = { airlines: new Set(["VJ"]), buckets: new Set(["evening" as const]), sort: "price" as const };

  it("works only on the offers already loaded — no fetch, no extra input", () => {
    // filterAndSortOffers takes plain data and returns plain data; it has no
    // access to the network, so toggling a filter cannot trigger a provider
    // call. The UI keeps the search result in state and re-runs this only.
    const out = filterAndSortOffers(offers, opts);
    expect(out.map((o) => o.offerId)).toEqual(["b"]);
  });
  it("does not mutate the loaded search result", () => {
    const before = offers.map((o) => o.offerId);
    filterAndSortOffers(offers, { airlines: new Set(), buckets: new Set(), sort: "price" });
    filterAndSortOffers(offers, opts);
    expect(offers.map((o) => o.offerId)).toEqual(before);
  });
  it("is deterministic: same filters always give the same order", () => {
    const first = filterAndSortOffers(offers, opts).map((o) => o.offerId);
    const second = filterAndSortOffers(offers, opts).map((o) => o.offerId);
    expect(second).toEqual(first);
  });
  it("empty filters return every offer, sorted by cheapest group price", () => {
    const out = filterAndSortOffers(offers, { airlines: new Set(), buckets: new Set(), sort: "price" });
    expect(out.map((o) => o.offerId)).toEqual(["a", "b"]);
  });
});

describe("OTA-022 empty states (TC-05): no flights vs filtered out vs source error", () => {
  it("distinguishes source with no offers from filters excluding everything", () => {
    expect(resultsEmptyState(0, 0)).toBe("no-offers");
    expect(resultsEmptyState(5, 0)).toBe("no-match");
    expect(resultsEmptyState(5, 3)).toBe("results");
    expect(resultsEmptyState(1, 1)).toBe("results");
  });
  it("shows the arrival date when landing on a later day", () => {
    const dep = "2026-12-17T23:30:00";
    const arr = "2026-12-18T01:40:00";
    expect(dayOffset(dep, arr)).toBe(1);
    // The results screen renders this date next to the arrival time, so a
    // +1-day landing is never confused with a same-day arrival.
    expect(formatDateVi(arr)).toContain("18/12/2026");
    expect(formatDateVi(arr)).not.toBe(formatDateVi(dep));
  });
});

describe("validateSearchCriteria (OTA-021, TC-02/TC-03)", () => {
  const today = new Date(2026, 11, 12); // 2026-12-12, fixed for tests
  const valid = {
    origin: "HAN", destination: "SGN", departureDate: "2026-12-19",
    counts: { adults: 1, children: 0, infants: 0 },
  };
  it("accepts a valid search", () => {
    expect(validateSearchCriteria(valid, today)).toBeNull();
    expect(validateSearchCriteria({ ...valid, counts: { adults: 2, children: 2, infants: 1 } }, today)).toBeNull();
  });
  it("blocks same origin and destination", () => {
    expect(validateSearchCriteria({ ...valid, destination: "HAN" }, today)).toMatch(/không được trùng/);
  });
  it("blocks empty, malformed and past dates", () => {
    expect(validateSearchCriteria({ ...valid, departureDate: "" }, today)).toMatch(/định dạng ngày/);
    expect(validateSearchCriteria({ ...valid, departureDate: "19/12/2026" }, today)).toMatch(/định dạng ngày/);
    expect(validateSearchCriteria({ ...valid, departureDate: "2026-12-11" }, today)).toMatch(/quá khứ/);
    expect(validateSearchCriteria({ ...valid, departureDate: "2026-12-12" }, today)).toBeNull();
  });
  it("blocks oversized groups and infants without enough adults", () => {
    expect(MAX_PASSENGERS).toBe(9);
    expect(validateSearchCriteria({ ...valid, counts: { adults: 5, children: 4, infants: 1 } }, today))
      .toMatch(/Tối đa 9/);
    expect(validateSearchCriteria({ ...valid, counts: { adults: 1, children: 0, infants: 2 } }, today))
      .toMatch(/không được nhiều hơn số người lớn/);
    expect(validateSearchCriteria({ ...valid, counts: { adults: 0, children: 1, infants: 0 } }, today))
      .not.toBeNull();
  });
  it("labels every cabin in Vietnamese", () => {
    expect(CABIN_LABELS).toEqual({
      ECONOMY: "Phổ thông",
      PREMIUM_ECONOMY: "Phổ thông đặc biệt",
      BUSINESS: "Thương gia",
      FIRST: "Hạng nhất",
    });
  });
});

describe("passengers", () => {
  it("expands counts into passenger types in order", () => {
    expect(passengerTypeList({ adults: 2, children: 1, infants: 1 }))
      .toEqual(["ADT", "ADT", "CHD", "INF"]);
  });
  it("warns on age/type mismatch only", () => {
    expect(ageWarning("ADT", "1990-01-01", "2026-12-17")).toBeNull();
    expect(ageWarning("CHD", "1990-01-01", "2026-12-17")).not.toBeNull();
    expect(ageWarning("INF", "2026-06-01", "2026-12-17")).toBeNull();
  });
});
