import { describe, expect, it } from "vitest";
import { dateInputValue, dayOffset, formatDateVi, formatDuration, formatVnd } from "../src/format.js";
import {
  CABIN_LABELS, MAX_PASSENGERS, ageWarning, bucketOf, comparePackages, displayName,
  filterAndSortOffers, firstErrorField, isValidPair, pairAfterOutboundChange, pairTotalVnd,
  passengerReviewRows, passengerTypeList, quoteVersionKey, resultsEmptyState,
  reviewConsentValid, validatePair, validatePassengerForm,
  validateSearchCriteria,
  type PairSelection, type SelectedLeg,
} from "../src/logic.js";
import type { FarePackage, Offer, Quote } from "../src/types.js";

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

describe("OTA-023 package comparison + round-trip pair (TC-08)", () => {
  const twoPackages = offer({
    offerId: "out",
    farePackages: [
      {
        packageId: "light", name: "Eco Light", bookingClass: "E", baggageKg: 0, cabinBaggageKg: 7,
        totalPriceVnd: 1_500_000, serviceFeeVnd: 50_000, priceBreakdown: [],
        conditions: { refundable: false, changeable: true },
      },
      {
        packageId: "plus", name: "Eco Plus", bookingClass: "E", baggageKg: 20, cabinBaggageKg: 7,
        totalPriceVnd: 1_680_000, serviceFeeVnd: 50_000, priceBreakdown: [],
        conditions: { refundable: true, changeable: true },
      },
    ],
  });
  const outbound: SelectedLeg = { offer: twoPackages, pkg: twoPackages.farePackages[0] };
  const ret = (departureAt: string, partial: Partial<Offer> = {}): SelectedLeg => {
    const o = offer({
      offerId: "ret", origin: "SGN", destination: "HAN",
      departureAt, arrivalAt: "2026-12-19T12:10:00",
      farePackages: [{
        packageId: "ret-light", name: "Eco Light", bookingClass: "E", baggageKg: 0, cabinBaggageKg: 7,
        totalPriceVnd: 1_200_000, serviceFeeVnd: 50_000, priceBreakdown: [],
        conditions: { refundable: false, changeable: true },
      }],
      ...partial,
    });
    return { offer: o, pkg: o.farePackages[0] };
  };

  it("compares packages: fare before fee, fee, total, baggage, change/refund", () => {
    const rows = comparePackages(twoPackages);
    expect(rows.map((r) => r.packageId)).toEqual(["light", "plus"]);
    // Giá vé trước phí = tổng − phí dịch vụ; tổng là số tiền khách trả.
    expect(rows[0].fareBeforeFeeVnd).toBe(1_450_000);
    expect(rows[1].fareBeforeFeeVnd).toBe(1_630_000);
    expect(rows.map((r) => r.serviceFeeVnd)).toEqual([50_000, 50_000]);
    expect(rows.map((r) => r.totalPriceVnd)).toEqual([1_500_000, 1_680_000]);
    expect(rows.map((r) => r.baggageKg)).toEqual([0, 20]);
    expect(rows.map((r) => r.cabinBaggageKg)).toEqual([7, 7]);
    expect(rows.map((r) => r.refundable)).toEqual([false, true]);
    expect(rows.map((r) => r.changeable)).toEqual([true, true]);
  });
  it("accepts a valid pair: reverse route, return after outbound arrival", () => {
    expect(isValidPair(outbound, ret("2026-12-19T10:00:00"))).toBe(true);
    expect(validatePair(outbound, ret("2026-12-19T10:00:00"))).toBeNull();
  });
  it("rejects pairing two legs in the same direction", () => {
    const sameWay = ret("2026-12-19T10:00:00", { origin: "HAN", destination: "SGN" });
    expect(isValidPair(outbound, sameWay)).toBe(false);
    expect(validatePair(outbound, sameWay)).toMatch(/tuyến ngược/);
  });
  it("rejects a return that departs before the outbound has landed", () => {
    // Outbound lands 08:40 on 17/12; a 08:00 return the same day — and a
    // return leaving while the outbound is still in the air — are not pairs.
    expect(isValidPair(outbound, ret("2026-12-17T08:00:00"))).toBe(false);
    expect(isValidPair(outbound, ret("2026-12-17T07:00:00"))).toBe(false);
    // Departing exactly when the outbound lands is still too early: the
    // return must leave AFTER the outbound arrival.
    expect(isValidPair(outbound, ret("2026-12-17T08:40:00"))).toBe(false);
    expect(validatePair(outbound, ret("2026-12-17T08:00:00"))).toMatch(/sau khi chuyến đi/);
    expect(isValidPair(outbound, ret("2026-12-17T08:41:00"))).toBe(true);
  });
  it("changing the outbound invalidates a return that no longer fits", () => {
    const pair: PairSelection = { outbound, returnLeg: ret("2026-12-19T10:00:00") };
    // Outbound moved to a later flight landing 20/12 12:00: the 19/12
    // return now leaves before the outbound arrives — it must be dropped.
    const later = offer({
      offerId: "out-late", departureAt: "2026-12-20T10:00:00", arrivalAt: "2026-12-20T12:00:00",
      farePackages: twoPackages.farePackages,
    });
    const dropped = pairAfterOutboundChange(pair, { offer: later, pkg: later.farePackages[0] });
    expect(dropped.invalidatedReturn).toBe(true);
    expect(dropped.pair.returnLeg).toBeNull();
    expect(dropped.pair.outbound.offer.offerId).toBe("out-late");
    // Outbound moved earlier (lands 07:00 on 17/12): the 19/12 return is
    // still valid and stays selected.
    const earlier = offer({
      offerId: "out-early", departureAt: "2026-12-17T05:00:00", arrivalAt: "2026-12-17T07:00:00",
      farePackages: twoPackages.farePackages,
    });
    const kept = pairAfterOutboundChange(pair, { offer: earlier, pkg: earlier.farePackages[0] });
    expect(kept.invalidatedReturn).toBe(false);
    expect(kept.pair.returnLeg?.offer.offerId).toBe("ret");
  });
  it("changing the outbound of a one-way selection invalidates nothing", () => {
    const oneWay: PairSelection = { outbound, returnLeg: null };
    const changed = pairAfterOutboundChange(oneWay, outbound);
    expect(changed.invalidatedReturn).toBe(false);
    expect(changed.pair.returnLeg).toBeNull();
  });
  it("pair total sums both legs, or the outbound alone", () => {
    expect(pairTotalVnd({ outbound, returnLeg: null })).toBe(1_500_000);
    expect(pairTotalVnd({ outbound, returnLeg: ret("2026-12-19T10:00:00") })).toBe(2_700_000);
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

describe("OTA-033 passenger form (TC-13/TC-14)", () => {
  const base = {
    passengers: [
      { type: "ADT" as const, firstName: "Văn A", lastName: "Nguyễn", dateOfBirth: "1990-01-01" },
      { type: "ADT" as const, firstName: "Thi B", lastName: "Tran", dateOfBirth: "1992-02-02" },
      { type: "CHD" as const, firstName: "Van C", lastName: "Nguyen", dateOfBirth: "2018-03-03" },
      { type: "INF" as const, firstName: "Thi D", lastName: "Nguyen", dateOfBirth: "2025-06-01", associatedAdultIndex: 0 },
    ],
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    departureDate: "2026-12-20", namesConfirmed: true, acceptedTerms: true, today: "2026-12-12",
  };
  it("valid form passes; display name strips diacritics, family first", () => {
    expect(validatePassengerForm(base)).toEqual({});
    expect(displayName("Nguyễn", "Văn A")).toBe("NGUYEN VAN A");
    expect(displayName("Đặng", "Thu  Hằng")).toBe("DANG THU HANG");
  });
  it("errors point at the exact field, first in visual order", () => {
    const errs = validatePassengerForm({ ...base,
      passengers: base.passengers.map((x, i) => i === 2 ? { ...x, lastName: "", dateOfBirth: "" } : x),
      contact: { ...base.contact, email: "sai" }, namesConfirmed: false });
    expect(Object.keys(errs).sort()).toEqual(
      ["contact.email", "namesConfirmed", "p2.dateOfBirth", "p2.lastName"]);
    expect(firstErrorField(errs, 4)).toBe("p2.lastName");
  });
  it("age band is judged at departure, birthday boundary counts older", () => {
    const withDob = (i: number, dob: string) => validatePassengerForm({ ...base,
      passengers: base.passengers.map((x, j) => j === i ? { ...x, dateOfBirth: dob } : x) });
    // INF turning 2 on departure day -> no longer an infant.
    expect(withDob(3, "2024-12-20")["p3.dateOfBirth"]).toBeTruthy();
    expect(withDob(3, "2024-12-21")["p3.dateOfBirth"]).toBeUndefined();
    // CHD turning 12 on departure day -> adult band; turning 2 -> child.
    expect(withDob(2, "2014-12-20")["p2.dateOfBirth"]).toBeTruthy();
    expect(withDob(2, "2024-12-20")["p2.dateOfBirth"]).toBeUndefined();
    // ADT under 12 at departure is blocked, not just warned.
    expect(withDob(0, "2015-01-01")["p0.dateOfBirth"]).toBeTruthy();
    // Nonexistent / future dates are field errors too.
    expect(withDob(0, "1990-02-30")["p0.dateOfBirth"]).toBeTruthy();
    expect(withDob(0, "2026-12-12")["p0.dateOfBirth"]).toBeTruthy();
  });
  it("infant must link to one distinct adult", () => {
    const link = (v: number | null) => validatePassengerForm({ ...base,
      passengers: base.passengers.map((x, j) => j === 3 ? { ...x, associatedAdultIndex: v } : x) });
    expect(link(null)["p3.associatedAdult"]).toBeTruthy();
    expect(link(2)["p3.associatedAdult"]).toBeTruthy(); // CHD, not an adult
    expect(link(1)).toEqual({});
    const twoInfants = validatePassengerForm({ ...base, passengers: [
      ...base.passengers,
      { type: "INF" as const, firstName: "Van E", lastName: "Nguyen",
        dateOfBirth: "2025-07-01", associatedAdultIndex: 0 },
    ] });
    expect(twoInfants["p4.associatedAdult"]).toBeTruthy();
  });
});

describe("OTA-034 final review consent", () => {
  const quote: Quote = {
    quoteId: "q1", status: "ACTIVE", totalPriceVnd: 1_500_000, serviceFeeVnd: 50_000,
    expiresAt: "2026-12-12T09:15:00.000Z",
  };
  const now = new Date("2026-12-12T09:00:00.000Z").getTime();
  it("consent is valid only for the exact quote version reviewed", () => {
    const key = quoteVersionKey(quote, "2026-12-10");
    expect(reviewConsentValid(key, quote, "2026-12-10", now)).toBe(true);
    expect(reviewConsentValid(null, quote, "2026-12-10", now)).toBe(false);
    // A changed quote (new id / new total / new expiry) voids the old tick.
    expect(reviewConsentValid(key, { ...quote, quoteId: "q2" }, "2026-12-10", now)).toBe(false);
    expect(reviewConsentValid(key, { ...quote, totalPriceVnd: 1_620_000 }, "2026-12-10", now)).toBe(false);
    expect(reviewConsentValid(key, { ...quote, serviceFeeVnd: 60_000 }, "2026-12-10", now)).toBe(false);
    expect(reviewConsentValid(key,
      { ...quote, expiresAt: "2026-12-12T09:30:00.000Z" }, "2026-12-10", now)).toBe(false);
    // A terms-version change voids it too.
    expect(reviewConsentValid(key, quote, "2027-01-01", now)).toBe(false);
  });
  it("expired or non-ACTIVE quotes never accept consent", () => {
    const key = quoteVersionKey(quote, "2026-12-10");
    const after = new Date("2026-12-12T09:15:00.000Z").getTime();
    expect(reviewConsentValid(key, quote, "2026-12-10", after)).toBe(false);
    expect(reviewConsentValid(key, { ...quote, status: "PRICE_CHANGED" }, "2026-12-10", now))
      .toBe(false);
  });
  it("per-passenger rows expand the BE breakdown in passenger order", () => {
    const pkg: FarePackage = {
      packageId: "p1", name: "Eco", bookingClass: "Y", baggageKg: 0, cabinBaggageKg: 7,
      totalPriceVnd: 2_675_000, serviceFeeVnd: 100_000,
      priceBreakdown: [
        { passengerType: "ADT", count: 2, unitPriceVnd: 990_000, totalVnd: 1_980_000 },
        { passengerType: "CHD", count: 1, unitPriceVnd: 495_000, totalVnd: 495_000 },
        { passengerType: "INF", count: 1, unitPriceVnd: 100_000, totalVnd: 100_000 },
      ],
      conditions: { refundable: false, changeable: true },
    };
    const rows = passengerReviewRows(
      [{ type: "ADT" }, { type: "ADT" }, { type: "CHD" }, { type: "INF" }], pkg);
    expect(rows.map((r) => r.fareVnd)).toEqual([990_000, 990_000, 495_000, 100_000]);
    expect(rows.reduce((sum, r) => sum + (r.fareVnd ?? 0), 0) + pkg.serviceFeeVnd)
      .toBe(pkg.totalPriceVnd);
    // Missing breakdown line -> null fare, never an invented price.
    expect(passengerReviewRows([{ type: "CHD" }],
      { ...pkg, priceBreakdown: [] })[0].fareVnd).toBeNull();
  });
});
