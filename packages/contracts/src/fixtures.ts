/**
 * OTA-011 (#12): standard test data shared by dev/QA — sample passengers,
 * the fake fare table, a fake clock and the provider-error scenarios.
 *
 * Test/demo ONLY: import via "@ota/contracts/fixtures", never from the
 * main entry, so none of this ships in the web bundle or production API.
 * Every value here is invented: names are obvious samples, the contact
 * uses the reserved example.com domain and a clearly fake phone number,
 * and there is no real PNR/OTP/secret anywhere in this module. Brand and
 * service-fee configuration deliberately do NOT live here — those come
 * from SystemConfig (PO decision 2026-12-10); the fare table below is
 * the FakeFlightProvider's own published schedule (OTA-006), pinned by
 * apps/api/test/ota011-contract.test.ts so fixture and provider cannot
 * drift apart silently.
 */
import type {
  OrderContact,
  OrderPassenger,
  OrderStatus,
  PassengerCounts,
  PassengerType,
  Scenario,
} from "./index.js";

/** Deep-freeze shared fixture constants so one test cannot mutate the
 *  standard data another test relies on (QA #147). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Canonical demo route (S0): one-way HAN -> SGN. */
export const FIXTURE_ROUTE = deepFreeze({ origin: "HAN", destination: "SGN" } as const);

/**
 * Fake clock for tests: a controllable "now" so quote/hold expiry and
 * relative departure dates are deterministic instead of each test
 * hand-rolling `Date.now() + 14d`. It does not patch globals — code
 * under test that reads the wall clock directly is exercised with
 * relative dates derived from this clock (see departureDate()).
 */
export class FakeClock {
  private currentMs: number;

  constructor(start: Date | string | number = Date.now()) {
    this.currentMs = new Date(start).getTime();
    if (Number.isNaN(this.currentMs)) throw new Error("FakeClock: invalid start time");
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return this.now().toISOString();
  }

  /** Move the clock forward (or backward with a negative delta). */
  advance(deltaMs: number): this {
    if (!Number.isFinite(deltaMs)) throw new Error("FakeClock: invalid delta");
    this.currentMs += deltaMs;
    return this;
  }

  set(when: Date | string | number): this {
    const ms = new Date(when).getTime();
    if (Number.isNaN(ms)) throw new Error("FakeClock: invalid time");
    this.currentMs = ms;
    return this;
  }

  /**
   * YYYY-MM-DD `daysAhead` after the clock's current day (UTC slice,
   * matching the existing test convention). Default +14 days keeps the
   * demo search safely in the future without expiring.
   */
  departureDate(daysAhead = 14): string {
    if (!Number.isInteger(daysAhead)) throw new Error("FakeClock: daysAhead must be an integer");
    return new Date(this.currentMs + daysAhead * 24 * 3600_000)
      .toISOString()
      .slice(0, 10);
  }
}

/** Shift a YYYY-MM-DD date by whole years, clamping Feb 29 -> Feb 28. */
function shiftYears(date: string, years: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`fixturePassenger: invalid departure date "${date}"`);
  }
  const [y, m, d] = date.split("-").map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    throw new Error(`fixturePassenger: invalid departure date "${date}"`);
  }
  const shifted = new Date(Date.UTC(y + years, m - 1, d));
  // Date.UTC rolls Feb 29 over to Mar 1 on non-leap years; clamp back so
  // the birthday stays in February and age-band math stays exact.
  if (shifted.getUTCMonth() !== m - 1) shifted.setUTCDate(0);
  return shifted.toISOString().slice(0, 10);
}

const SAMPLE_NAMES: Record<PassengerType, { firstName: string; lastName: string }> = {
  ADT: { firstName: "Van A", lastName: "Nguyen" },
  CHD: { firstName: "Van B", lastName: "Nguyen" },
  INF: { firstName: "Van C", lastName: "Nguyen" },
};

/**
 * One invented passenger of the given type whose date of birth is
 * derived from the departure date, so the age band at departure is
 * always right no matter when the test runs: ADT 30, CHD 7, INF 1.
 * (Server rule, OTA-033: ADT >= 12, CHD 2-11, INF < 2 at departure;
 * DOB must also be in the past, so keep departure within ~11 months
 * when an INF is involved.)
 */
export function fixturePassenger(
  type: PassengerType,
  departureDate: string,
): OrderPassenger {
  const ageAtDeparture = type === "ADT" ? 30 : type === "CHD" ? 7 : 1;
  return {
    type,
    ...SAMPLE_NAMES[type],
    dateOfBirth: shiftYears(departureDate, -ageAtDeparture),
  };
}

/**
 * Passenger list matching `counts`, in ADT/CHD/INF order, with each INF
 * linked to a distinct adult (associatedAdultIndex, OTA-033). Throws on
 * impossible mixes (no adult, more infants than adults) so a broken
 * fixture fails loudly instead of producing a 400 mystery.
 */
export function fixturePassengers(
  counts: PassengerCounts,
  departureDate: string,
): OrderPassenger[] {
  for (const [field, value] of Object.entries(counts)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`fixturePassengers: ${field} must be a non-negative integer`);
    }
  }
  if (counts.adults < 1) throw new Error("fixturePassengers: need at least 1 adult");
  if (counts.infants > counts.adults) {
    throw new Error("fixturePassengers: infants cannot outnumber adults");
  }
  const passengers: OrderPassenger[] = [];
  for (let i = 0; i < counts.adults; i++) {
    passengers.push(fixturePassenger("ADT", departureDate));
  }
  for (let i = 0; i < counts.children; i++) {
    passengers.push(fixturePassenger("CHD", departureDate));
  }
  for (let i = 0; i < counts.infants; i++) {
    passengers.push({
      ...fixturePassenger("INF", departureDate),
      associatedAdultIndex: i,
    });
  }
  return passengers;
}

/** Invented contact: reserved example.com domain, obviously fake phone. */
export const FIXTURE_CONTACT: Readonly<OrderContact> = deepFreeze({
  name: "Nguyen Van A",
  email: "khach.mau@example.com",
  phone: "0900000000",
});

/**
 * Fake-provider fare rules (OTA-006): unit fare per passenger type as a
 * fraction of the adult base fare, rounded to the nearest 1,000 VND.
 * The service fee is NOT part of this table — it is operational config
 * (SystemConfig), asserted only via the response invariant
 * totalPriceVnd = sum(priceBreakdown) + serviceFeeVnd.
 */
export const FIXTURE_FARE_RATIOS: Readonly<Record<PassengerType, number>> = deepFreeze({
  ADT: 1,
  CHD: 0.75,
  INF: 0.1,
});

export interface FixtureFarePackage {
  suffix: string;
  fareGroup: string;
  bookingClass: string;
  baggageKg: number;
  /** Added to the flight's adult base fare before passenger ratios. */
  fareDeltaVnd: number;
}

export interface FixtureFlight {
  airlineCode: string;
  flightNumber: string;
  /** HH:mm Asia/Ho_Chi_Minh, as published by the fake provider. */
  departTime: string;
  durationMinutes: number;
  adultBaseFareVnd: number;
  packages: FixtureFarePackage[];
}

/**
 * Standard HAN->SGN fare table: the exact schedule FakeFlightProvider
 * publishes, including the hard cases — VN210 twice at different times
 * (identity is offer/package key, never flight number) and VJ120 with
 * two packages sharing booking class "E" but different baggage.
 * apps/api/test/ota011-contract.test.ts compares this table against
 * live fakeOffers() output, so any provider change must update both.
 */
export const FIXTURE_FARE_TABLE: readonly FixtureFlight[] = deepFreeze([
  {
    airlineCode: "VN", flightNumber: "VN210", departTime: "06:00",
    durationMinutes: 125, adultBaseFareVnd: 1_450_000,
    packages: [
      { suffix: "eco", fareGroup: "ECO_SAVER", bookingClass: "Y", baggageKg: 0, fareDeltaVnd: 0 },
      { suffix: "flex", fareGroup: "ECO_FLEX", bookingClass: "M", baggageKg: 23, fareDeltaVnd: 350_000 },
    ],
  },
  {
    airlineCode: "VJ", flightNumber: "VJ120", departTime: "08:15",
    durationMinutes: 130, adultBaseFareVnd: 990_000,
    packages: [
      { suffix: "eco-light", fareGroup: "ECO_LIGHT", bookingClass: "E", baggageKg: 0, fareDeltaVnd: 0 },
      { suffix: "eco-plus", fareGroup: "ECO_PLUS", bookingClass: "E", baggageKg: 20, fareDeltaVnd: 180_000 },
    ],
  },
  {
    airlineCode: "QH", flightNumber: "QH202", departTime: "10:45",
    durationMinutes: 120, adultBaseFareVnd: 1_150_000,
    packages: [
      { suffix: "eco", fareGroup: "ECO_SAVER", bookingClass: "Y", baggageKg: 0, fareDeltaVnd: 0 },
      { suffix: "flex", fareGroup: "ECO_FLEX", bookingClass: "M", baggageKg: 23, fareDeltaVnd: 350_000 },
    ],
  },
  {
    airlineCode: "VN", flightNumber: "VN210", departTime: "13:30",
    durationMinutes: 125, adultBaseFareVnd: 1_290_000,
    packages: [
      { suffix: "eco", fareGroup: "ECO_SAVER", bookingClass: "Y", baggageKg: 0, fareDeltaVnd: 0 },
      { suffix: "flex", fareGroup: "ECO_FLEX", bookingClass: "M", baggageKg: 23, fareDeltaVnd: 350_000 },
    ],
  },
  {
    airlineCode: "VU", flightNumber: "VU301", departTime: "19:20",
    durationMinutes: 135, adultBaseFareVnd: 1_090_000,
    packages: [
      { suffix: "eco", fareGroup: "ECO_SAVER", bookingClass: "Y", baggageKg: 0, fareDeltaVnd: 0 },
      { suffix: "flex", fareGroup: "ECO_FLEX", bookingClass: "M", baggageKg: 23, fareDeltaVnd: 350_000 },
    ],
  },
]);

/** Expected unit fare (integer VND) for one passenger of `type`. */
export function fixtureUnitFareVnd(
  flight: FixtureFlight,
  pkg: FixtureFarePackage,
  type: PassengerType,
): number {
  const base = flight.adultBaseFareVnd + pkg.fareDeltaVnd;
  return Math.round((base * FIXTURE_FARE_RATIOS[type]) / 1000) * 1000;
}

export interface FixtureScenario {
  scenario: Scenario;
  kind: "success" | "failure";
  /** Stage where the outcome first becomes visible to the customer. */
  stage: "quote" | "hold" | "reconcile";
  /** Expected order status once the worker settles; null when the flow
   *  stops before an order exists (e.g. sold-out at quote). */
  expectedOrderStatus: OrderStatus | null;
  /** Expected ApiError code at `stage`, when the API itself fails. */
  expectedErrorCode: string | null;
  note: string;
}

/**
 * Provider scenario catalog (OTA-006) with the contract expectation for
 * each: one success path and every failure path QA must be able to
 * replay from standard data alone. Mirrors docs/fake-flight-provider.md.
 */
export const FIXTURE_SCENARIOS: readonly FixtureScenario[] = deepFreeze([
  {
    scenario: "success", kind: "success", stage: "hold",
    expectedOrderStatus: "HELD", expectedErrorCode: null,
    note: "Tìm -> báo giá ACTIVE -> giữ chỗ HELD, đọc lại được đơn.",
  },
  {
    scenario: "price-change", kind: "failure", stage: "quote",
    expectedOrderStatus: "HELD", expectedErrorCode: null,
    note: "Báo giá PRICE_CHANGED (+~8%); khách chấp nhận giá mới rồi mới giữ được.",
  },
  {
    scenario: "sold-out", kind: "failure", stage: "quote",
    expectedOrderStatus: null, expectedErrorCode: "SOLD_OUT",
    note: "Hết chỗ ở bước báo giá: 409 SOLD_OUT, không tạo quote/đơn.",
  },
  {
    scenario: "rejected", kind: "failure", stage: "hold",
    expectedOrderStatus: "REJECTED", expectedErrorCode: null,
    note: "Nguồn từ chối giữ chỗ rõ ràng; khách chọn chuyến khác.",
  },
  {
    scenario: "lost-response", kind: "failure", stage: "reconcile",
    expectedOrderStatus: "HELD", expectedErrorCode: null,
    note: "Mất phản hồi giữ chỗ -> UNKNOWN, đối soát theo client_ref ra HELD, không gửi lại Book.",
  },
  {
    scenario: "lost-response-unresolved", kind: "failure", stage: "reconcile",
    expectedOrderStatus: "UNKNOWN", expectedErrorCode: null,
    note: "Đối soát chưa kết luận: giữ UNKNOWN/hỗ trợ xử lý, không đoán PNR, không đặt lại.",
  },
  {
    scenario: "partial-return-failed", kind: "failure", stage: "hold",
    expectedOrderStatus: "PARTIAL", expectedErrorCode: null,
    note: "Khứ hồi: chiều đi giữ được, chiều về bị từ chối -> PARTIAL, chặn thanh toán.",
  },
  {
    scenario: "partial-return-unknown", kind: "failure", stage: "hold",
    expectedOrderStatus: "PARTIAL", expectedErrorCode: null,
    note: "Khứ hồi: chiều đi giữ được, chiều về chưa rõ kết quả -> PARTIAL, chặn thanh toán.",
  },
  {
    scenario: "schedule-changed", kind: "failure", stage: "hold",
    expectedOrderStatus: "HELD", expectedErrorCode: null,
    note: "Giờ bay đổi sau giữ chỗ: HELD + scheduleChanged, chặn thanh toán tới khi khách xác nhận.",
  },
]);
