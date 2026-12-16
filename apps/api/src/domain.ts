/**
 * Demo S0 domain logic: airports, deterministic FakeFlightProvider offers,
 * VND pricing and order presentation. Pure functions (no DB) so they are
 * unit-testable without PostgreSQL. Architecture (OTA-004, #5): Express
 * route handlers act as controllers with explicit DTO validation, DTO
 * types come from @ota/contracts (shared API/worker/web), errors are
 * centralized in app.ts, persistence is `pg` + plain SQL behind the
 * Store interface. See docs/api-worker-architecture.md for why
 * routing-controllers/TypeORM were not adopted.
 */
import { createHash } from "node:crypto";
import type {
  CabinClass,
  DirectionPrice,
  FarePackage,
  FlightOffer,
  OfferLeg,
  OrderStatus,
  PassengerCounts,
  PassengerType,
  PriceBreakdownLine,
  TripDirection,
  TripType,
} from "@ota/contracts";
import {
  assertNoDuplicateOfferKeys,
  assertNoDuplicatePackageKeys,
  buildPackageKey,
  normalizeOffer,
} from "./normalize.js";

// OTA-015 (#16): airport/airline catalog lives in catalog.ts; re-exported
// here so existing imports (app.ts, tests) keep working unchanged.
export { AIRPORTS, AIRLINES, searchAirports, searchAirlines, isValidAirportCode, isValidAirlineCode } from "./catalog.js";

export const SERVICE_FEE_PER_PASSENGER_VND = 50_000;

export function roundToThousand(vnd: number): number {
  return Math.round(vnd / 1000) * 1000;
}

/**
 * Price a fare package for the passenger mix. ADT 100%, CHD 75%, INF 10%
 * of the adult base fare, rounded to the nearest 1,000 VND.
 * Invariant (QA1): totalPriceVnd = sum(priceBreakdown) + serviceFeeVnd,
 * where the service fee is 50k per ADT/CHD (INF free) shown as its own
 * line "trong đó" within the final total the customer pays.
 */
export function pricePackage(
  adultBaseFareVnd: number,
  passengers: PassengerCounts,
): { totalPriceVnd: number; serviceFeeVnd: number; priceBreakdown: PriceBreakdownLine[] } {
  const unit: Record<PassengerType, number> = {
    ADT: roundToThousand(adultBaseFareVnd),
    CHD: roundToThousand(adultBaseFareVnd * 0.75),
    INF: roundToThousand(adultBaseFareVnd * 0.1),
  };
  const counts: Record<PassengerType, number> = {
    ADT: passengers.adults,
    CHD: passengers.children,
    INF: passengers.infants,
  };
  const priceBreakdown = (Object.keys(counts) as PassengerType[])
    .filter((t) => counts[t] > 0)
    .map((t) => ({
      passengerType: t,
      count: counts[t],
      unitPriceVnd: unit[t],
      totalVnd: unit[t] * counts[t],
    }));
  const serviceFeeVnd =
    SERVICE_FEE_PER_PASSENGER_VND * (passengers.adults + passengers.children);
  return {
    totalPriceVnd: priceBreakdown.reduce((sum, l) => sum + l.totalVnd, 0) + serviceFeeVnd,
    serviceFeeVnd,
    priceBreakdown,
  };
}

/** Price-change scenario: new total = old + ~8%, rounded to 1,000 VND. */
export function increasedPrice(totalPriceVnd: number): number {
  return roundToThousand(totalPriceVnd * 1.08);
}

/** OTA-RT-01: merge per-direction breakdowns by passenger type.
 *  count is the passenger count (same party every direction);
 *  unitPriceVnd / totalVnd sum across directions. */
export function mergePriceBreakdowns(
  breakdowns: PriceBreakdownLine[][],
): PriceBreakdownLine[] {
  const byType = new Map<PassengerType, PriceBreakdownLine>();
  for (const lines of breakdowns) {
    for (const line of lines) {
      const existing = byType.get(line.passengerType);
      if (existing) {
        existing.unitPriceVnd += line.unitPriceVnd;
        existing.totalVnd += line.totalVnd;
      } else {
        byType.set(line.passengerType, { ...line });
      }
    }
  }
  return [...byType.values()];
}

/** OTA-RT-01: directionPrices of a package, synthesizing the single
 *  outbound entry for legacy packages that predate the field. */
export function directionPricesOf(pkg: FarePackage): DirectionPrice[] {
  if (pkg.directionPrices && pkg.directionPrices.length > 0) {
    return pkg.directionPrices;
  }
  return [{
    direction: "outbound",
    totalPriceVnd: pkg.priceBreakdown.reduce((sum, l) => sum + l.totalVnd, 0),
    priceBreakdown: pkg.priceBreakdown,
  }];
}

/** OTA-RT-01 quote price-change: scale every direction's fare lines
 *  +8% (service fee untouched by the caller), so the invariant
 *  total = sum(directionPrices) + serviceFeeVnd still holds. */
export function scaleDirectionPrices(
  directionPrices: DirectionPrice[],
  factor = 1.08,
): DirectionPrice[] {
  return directionPrices.map((d) => {
    const priceBreakdown = d.priceBreakdown.map((line) => {
      const unitPriceVnd = roundToThousand(line.unitPriceVnd * factor);
      return { ...line, unitPriceVnd, totalVnd: unitPriceVnd * line.count };
    });
    return {
      direction: d.direction,
      totalPriceVnd: priceBreakdown.reduce((sum, l) => sum + l.totalVnd, 0),
      priceBreakdown,
    };
  });
}

/** OTA-RT-01: offer legs, synthesizing the outbound leg for legacy
 *  offers stored before `legs` existed. */
export function offerLegsOf(offer: FlightOffer): OfferLeg[] {
  if (offer.legs && offer.legs.length > 0) return offer.legs;
  return [{
    direction: "outbound",
    airlineCode: offer.airlineCode,
    airlineName: offer.airlineName,
    flightNumber: offer.flightNumber,
    origin: offer.origin,
    destination: offer.destination,
    departureAt: offer.departureAt,
    arrivalAt: offer.arrivalAt,
    durationMinutes: offer.durationMinutes,
    stops: offer.stops,
    segments: offer.segments ?? [],
  }];
}

/** OTA-RT-01: same offer with `legs` guaranteed (legacy snapshots). */
export function withOfferLegs(offer: FlightOffer): FlightOffer {
  return offer.legs && offer.legs.length > 0
    ? offer
    : { ...offer, legs: offerLegsOf(offer) };
}

interface FlightTemplate {
  airlineCode: string;
  airlineName: string;
  flightNumber: string;
  departTime: string; // HH:mm Asia/Ho_Chi_Minh
  durationMinutes: number;
  adultBaseFareVnd: number;
  packages: {
    suffix: string;
    name: string;
    /** OTA-017 fare group (nhóm giá); bookingClass alone is not unique. */
    fareGroup: string;
    bookingClass: string;
    baggageKg: number;
    cabinBaggageKg: number;
    checkedPieces: number;
    cabinPieces: number;
    fareDeltaVnd: number;
    refundable: boolean;
    changeable: boolean;
    description: string;
  }[];
}

const ECO = {
  suffix: "eco",
  name: "Eco Tiết kiệm",
  fareGroup: "ECO_SAVER",
  bookingClass: "Y",
  baggageKg: 0,
  cabinBaggageKg: 7,
  checkedPieces: 0,
  cabinPieces: 1,
  fareDeltaVnd: 0,
  refundable: false,
  changeable: true,
  description: "Không hoàn vé. Đổi ngày có phí. Chưa gồm hành lý ký gửi.",
};
const FLEX = {
  suffix: "flex",
  name: "Eco Linh hoạt",
  fareGroup: "ECO_FLEX",
  bookingClass: "M",
  baggageKg: 23,
  cabinBaggageKg: 10,
  checkedPieces: 1,
  cabinPieces: 1,
  fareDeltaVnd: 350_000,
  refundable: true,
  changeable: true,
  description: "Hoàn vé có phí. Đổi ngày miễn phí chênh lệch. Gồm 23kg ký gửi.",
};

/**
 * Deterministic fake schedule. Deliberately includes the hard cases:
 * VN210 twice at different times (same flight number, different offerId
 * and offerKey — TC-06) and VJ120 with two packages sharing bookingClass
 * "E" but different baggage/price (packageId/packageKey is the key, never
 * flight number/class — TC-07). OTA-017: every offer is normalized
 * (segments, tripType, direction, cabinClass, offerKey) via normalize.ts.
 */
const TEMPLATES: FlightTemplate[] = [
  { airlineCode: "VN", airlineName: "Vietnam Airlines", flightNumber: "VN210", departTime: "06:00", durationMinutes: 125, adultBaseFareVnd: 1_450_000, packages: [ECO, FLEX] },
  { airlineCode: "VJ", airlineName: "Vietjet Air", flightNumber: "VJ120", departTime: "08:15", durationMinutes: 130, adultBaseFareVnd: 990_000, packages: [
    { suffix: "eco-light", name: "Eco Light", fareGroup: "ECO_LIGHT", bookingClass: "E", baggageKg: 0, cabinBaggageKg: 7, checkedPieces: 0, cabinPieces: 1, fareDeltaVnd: 0, refundable: false, changeable: true, description: "Không hoàn vé. Chưa gồm hành lý ký gửi, xách tay 7kg." },
    { suffix: "eco-plus", name: "Eco Plus", fareGroup: "ECO_PLUS", bookingClass: "E", baggageKg: 20, cabinBaggageKg: 7, checkedPieces: 1, cabinPieces: 1, fareDeltaVnd: 180_000, refundable: false, changeable: true, description: "Không hoàn vé. Gồm 20kg hành lý ký gửi, xách tay 7kg." },
  ] },
  { airlineCode: "QH", airlineName: "Bamboo Airways", flightNumber: "QH202", departTime: "10:45", durationMinutes: 120, adultBaseFareVnd: 1_150_000, packages: [ECO, FLEX] },
  { airlineCode: "VN", airlineName: "Vietnam Airlines", flightNumber: "VN210", departTime: "13:30", durationMinutes: 125, adultBaseFareVnd: 1_290_000, packages: [ECO, FLEX] },
  { airlineCode: "VU", airlineName: "Vietravel Airlines", flightNumber: "VU301", departTime: "19:20", durationMinutes: 135, adultBaseFareVnd: 1_090_000, packages: [ECO, FLEX] },
];

function routeFareOffset(origin: string, destination: string): number {
  if (origin === "HAN" && destination === "SGN") return 0;
  const hash = createHash("sha256").update(`${origin}-${destination}`).digest();
  return (hash[0] % 9 - 4) * 50_000; // deterministic ±200k by route
}

export function fakeOffers(
  origin: string,
  destination: string,
  departureDate: string,
  passengers: PassengerCounts,
  opts: { tripType?: TripType; returnDate?: string | null } = {},
): FlightOffer[] {
  const offset = routeFareOffset(origin, destination);
  // OTA-RT-01 (#160): RT pairs each outbound template with a return
  // leg on the SAME template (same airline/flight number/departure
  // time/duration/base fare), flown destination->origin on
  // returnDate. Deterministic, and the per-direction fares are equal
  // so the merged breakdown stays exact. See docs/round-trip.md.
  const returnDate = opts.returnDate ?? null;
  const tripType: TripType = opts.tripType ?? (returnDate ? "RT" : "OW");
  const direction: TripDirection = "outbound";
  const cabinClass: CabinClass = "ECONOMY";
  const isoVn = (d: Date) =>
    `${new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 19)}+07:00`;
  const buildLeg = (
    t: FlightTemplate,
    legDirection: TripDirection,
    from: string,
    to: string,
    date: string,
  ): OfferLeg => {
    const departure = new Date(`${date}T${t.departTime}:00+07:00`);
    const arrival = new Date(departure.getTime() + t.durationMinutes * 60_000);
    const departureAt = isoVn(departure);
    const arrivalAt = isoVn(arrival);
    return {
      direction: legDirection,
      airlineCode: t.airlineCode,
      airlineName: t.airlineName,
      flightNumber: t.flightNumber,
      origin: from,
      destination: to,
      departureAt,
      arrivalAt,
      durationMinutes: t.durationMinutes,
      stops: 0,
      segments: [{
        leg: 1,
        airlineCode: t.airlineCode,
        flightNumber: t.flightNumber,
        origin: from,
        destination: to,
        departureAt,
        arrivalAt,
        durationMinutes: t.durationMinutes,
      }],
    };
  };
  const offers = TEMPLATES.map((t) => {
    const outbound = buildLeg(t, "outbound", origin, destination, departureDate);
    const legs: OfferLeg[] = tripType === "RT" && returnDate
      ? [outbound, buildLeg(t, "return", destination, origin, returnDate)]
      : [outbound];
    const { departureAt, arrivalAt } = outbound;
    // OTA-017: offerId is derived from content (route + date + flight +
    // time), never from the template position — reordering templates must
    // not renumber offers. Identity itself is offerKey (content hash).
    // OTA-RT-01: RT offerIds carry the return date so they never
    // collide with the OW offer for the same outbound flight.
    const offerId = tripType === "RT" && returnDate
      ? `offer-${origin}-${destination}-${departureDate}-rt-${returnDate}-${t.flightNumber}-${t.departTime.replace(":", "")}`
      : `offer-${origin}-${destination}-${departureDate}-${t.flightNumber}-${t.departTime.replace(":", "")}`;
    const normalized = normalizeOffer({
      tripType,
      direction,
      cabinClass,
      segments: outbound.segments,
      legs,
      returnDate,
      origin,
      destination,
      departureAt,
      arrivalAt,
      durationMinutes: t.durationMinutes,
    });
    const farePackages: FarePackage[] = t.packages.map((pkgDef) => {
      // OTA-RT-01: price each direction's pure fare separately; the
      // service fee is charged ONCE per ADT/CHD per order (never per
      // direction). OW keeps exactly the pre-RT total.
      const directionPrices: DirectionPrice[] = legs.map((leg) => {
        const priced = pricePackage(
          t.adultBaseFareVnd + offset + pkgDef.fareDeltaVnd, passengers,
        );
        return {
          direction: leg.direction,
          totalPriceVnd: priced.priceBreakdown.reduce((sum, l) => sum + l.totalVnd, 0),
          priceBreakdown: priced.priceBreakdown,
        };
      });
      const serviceFeeVnd =
        SERVICE_FEE_PER_PASSENGER_VND * (passengers.adults + passengers.children);
      const pkg: FarePackage = {
        packageId: `${offerId}-${pkgDef.suffix}`,
        packageKey: "", // filled below once offerKey is known
        name: pkgDef.name,
        fareGroup: pkgDef.fareGroup,
        bookingClass: pkgDef.bookingClass,
        baggageKg: pkgDef.baggageKg,
        cabinBaggageKg: pkgDef.cabinBaggageKg,
        checkedPieces: pkgDef.checkedPieces,
        cabinPieces: pkgDef.cabinPieces,
        totalPriceVnd:
          directionPrices.reduce((sum, d) => sum + d.totalPriceVnd, 0) + serviceFeeVnd,
        serviceFeeVnd,
        priceBreakdown: mergePriceBreakdowns(directionPrices.map((d) => d.priceBreakdown)),
        directionPrices,
        conditions: {
          refundable: pkgDef.refundable,
          changeable: pkgDef.changeable,
          description: pkgDef.description,
        },
      };
      pkg.packageKey = buildPackageKey(normalized.offerKey, pkg);
      return pkg;
    });
    const offer: FlightOffer = {
      offerId,
      offerKey: normalized.offerKey,
      tripType: normalized.tripType,
      direction: normalized.direction,
      cabinClass: normalized.cabinClass,
      airlineCode: t.airlineCode,
      airlineName: t.airlineName,
      flightNumber: t.flightNumber,
      origin,
      destination,
      departureAt,
      arrivalAt,
      durationMinutes: t.durationMinutes,
      stops: normalized.stops,
      segments: normalized.segments,
      legs,
      farePackages,
    };
    assertNoDuplicatePackageKeys(offer);
    return offer;
  });
  assertNoDuplicateOfferKeys(offers);
  return offers;
}

/** OTA-021: keep only the offers matching the search form's cabin /
 *  direct-only criteria. Pure — no store access, so the API handler and
 *  tests share it. An omitted criterion matches everything; a cabin the
 *  provider does not serve (e.g. BUSINESS on the fake ECONOMY-only
 *  schedule) legitimately yields zero offers. */
export function filterOffersByCriteria(
  offers: FlightOffer[],
  criteria: { cabinClass?: CabinClass; directOnly?: boolean },
): FlightOffer[] {
  return offers.filter((o) =>
    (criteria.cabinClass === undefined || o.cabinClass === criteria.cabinClass) &&
    (criteria.directOnly !== true || o.stops === 0));
}

/** Stable hash of a JSON payload for idempotency conflict detection. */
export function payloadHash(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function orderPresentation(
  status: OrderStatus,
  opts: {
    scheduleChanged?: boolean; priceMismatch?: boolean;
    providerPaid?: boolean; providerPaymentRecorded?: boolean;
    /** OTA-059 confirmation stage (server-derived). */
    confirmationStage?: string;
    /** #349 recorded manual agency refund total, when any. */
    agencyRefundedTotalVnd?: number;
  } = {},
): { nextStep: string; actions: string[] } {
  // #359: a recorded refund outranks every paid/ticketed wording
  // below — including TICKETED. After #349 a fully agency-refunded
  // HELD+PNR order still read "vé đang được xử lý xuất" here, an
  // unheld one still invited a manual cancel/refund request, and a
  // refunded TICKETED order still read "vé đã được xuất thành
  // công", so the traveller could rely on a refunded order to fly
  // or ask for the refund twice. Wording stays channel-true: the
  // manual-agency claim only when an agency refund was recorded.
  if (opts.confirmationStage === "refunded" ||
      opts.confirmationStage === "refund-processing") {
    const agency = (opts.agencyRefundedTotalVnd ?? 0) > 0;
    if (opts.confirmationStage === "refunded") {
      // #395: fully recorded refund — the traveller may book a new
      // trip, exactly as the web banner/footer (#363/#387) and the
      // worker email (#361/#383) already say. Only paying this order
      // again / flying on it stay forbidden; a partial refund below
      // keeps the do-not-rebook guard while support owns the rest.
      return {
        nextStep: agency
          ? "Agency đã ghi nhận hoàn thủ công đủ cho đơn này — vui lòng KHÔNG thanh toán lại cho đơn này và không dựa vào đơn này để làm thủ tục bay. Nếu vẫn cần đi, bạn có thể đặt chuyến mới. Nếu cần hỗ trợ thêm, vui lòng liên hệ kênh hỗ trợ kèm mã đơn."
          : "Khoản hoàn của đơn này đã được ghi nhận đầy đủ — vui lòng KHÔNG thanh toán lại cho đơn này và không dựa vào đơn này để làm thủ tục bay. Nếu vẫn cần đi, bạn có thể đặt chuyến mới. Nếu cần hỗ trợ thêm, vui lòng liên hệ kênh hỗ trợ kèm mã đơn.",
        actions: ["SEARCH_AGAIN", "CONTACT_SUPPORT"],
      };
    }
    // #409: the refund stage outranks ticketed in the confirmation
    // summary, so a ticketed order with a partial recorded refund
    // lands here too — it must not read "chưa có vé" (gateway tail)
    // or leave the issued ticket reading as still flyable; same
    // guard as the TICKET_ISSUED email (#405). Unticketed wording
    // is unchanged.
    const ticketedTail = status === "TICKETED"
      ? " Vé đã xuất cho đơn này — vui lòng chưa dựa vào vé/đơn này " +
        "để làm thủ tục bay cho tới khi bộ phận hỗ trợ xác nhận."
      : null;
    // #441: the web banner names a partial gateway refund (#437
    // unticketed / #439 ticketed); this nextStep still read as
    // plain payment reconciliation, and the unticketed branch on
    // both rails never warned not to fly on the printed hold/PNR
    // codes yet. Mirror the banner wording; the #329 support-owned
    // non-refund branch below keeps its reconciliation wording.
    const unticketedTail =
      " Vui lòng chưa dựa vào mã/đơn này để làm thủ tục bay cho " +
      "tới khi bộ phận hỗ trợ xác nhận.";
    return {
      nextStep: agency
        ? "Agency đã ghi nhận hoàn thủ công một phần cho đơn này; phần còn lại (nếu có) vẫn xử lý thủ công qua agency theo điều kiện gói cước, không cam kết trước số tiền/thời gian hoàn. Vui lòng KHÔNG thanh toán lại và không đặt lại — bộ phận hỗ trợ sẽ liên hệ với bạn." +
          (ticketedTail ?? unticketedTail)
        : "Một phần tiền của đơn này đã được ghi nhận hoàn; phần " +
          "còn lại bộ phận hỗ trợ đang xử lý, không cam kết trước " +
          "số tiền/thời gian hoàn. Vui lòng KHÔNG thanh toán lại " +
          "và không đặt lại — bộ phận hỗ trợ sẽ liên hệ với bạn." +
          (ticketedTail ?? " Đơn này chưa có vé." + unticketedTail),
      actions: ["CONTACT_SUPPORT"],
    };
  }
  // #171: the provider (Airdata QR) already recorded the payment.
  // providerPaid is the confirmed sub-case (HELD + PNR); recorded
  // without it (still AWAITING_PAYMENT, HELD without PNR, UNKNOWN,
  // EXPIRED…) must never read as "chưa thu tiền / chờ thanh toán" —
  // the QR/payBy gates already hide the means to pay again, the
  // wording must not invite it either. This outranks the
  // price-mismatch/schedule-change wording below, which also claims
  // nothing was charged. TICKETED keeps its own wording.
  if (opts.providerPaymentRecorded && status !== "TICKETED") {
    if (opts.providerPaid) {
      return { nextStep: "Đã ghi nhận thanh toán và giữ chỗ thành công — vui lòng không thanh toán lại và không đặt lại. Vé đang được xử lý xuất; chứng từ sẽ gửi qua kênh liên hệ đã đăng ký.", actions: [] };
    }
    return {
      nextStep: "Hãng/agency đã ghi nhận thanh toán cho đơn này, nhưng chưa xác nhận giữ chỗ/mã đặt chỗ. Vui lòng KHÔNG thanh toán lại và không đặt lại — hệ thống đang kiểm tra lại với hãng và bộ phận hỗ trợ sẽ liên hệ nếu cần. Đơn này chưa có vé; nếu cần hủy/hoàn, việc xử lý thực hiện thủ công qua agency theo điều kiện gói cước, không cam kết trước số tiền/thời gian hoàn.",
      actions: ["CONTACT_SUPPORT"],
    };
  }
  // #329: money already recorded through our own gateway
  // (confirmation stage past awaiting-payment) must never read as
  // "chưa thu tiền — thanh toán trước hạn" either — the provider-QR
  // branch above only covers Airdata-collected money. Refund/late
  // stages are support-owned; payment-received/ticketing is simply
  // paid awaiting ticketing. TICKETED keeps its own wording.
  if (status !== "TICKETED" && opts.confirmationStage &&
      opts.confirmationStage !== "awaiting-payment" &&
      opts.confirmationStage !== "ticketed") {
    if (opts.confirmationStage === "payment-received" ||
        opts.confirmationStage === "ticketing") {
      return { nextStep: "Đã ghi nhận thanh toán — vui lòng không thanh toán lại và không đặt lại. Vé đang được xử lý xuất; chứng từ sẽ gửi qua kênh liên hệ đã đăng ký.", actions: [] };
    }
    return {
      nextStep: "Khoản thanh toán của đơn này đã được ghi nhận và đang chờ bộ phận hỗ trợ đối soát/xử lý hoàn. Vui lòng KHÔNG thanh toán lại và không đặt lại — bộ phận hỗ trợ sẽ liên hệ với bạn. Đơn này chưa có vé.",
      actions: ["CONTACT_SUPPORT"],
    };
  }
  // OTA-044: a held order whose confirmed total differs from the
  // accepted total is NOT payable at either price — support resolves
  // the difference with the customer first (TC-12/TC-24).
  if (status === "HELD" && opts.priceMismatch) {
    return {
      nextStep: "Tổng tiền hãng xác nhận khác với tổng tiền bạn đã đồng ý. Vui lòng chưa thanh toán và không đặt lại — bộ phận hỗ trợ đang kiểm tra chênh lệch và sẽ liên hệ với bạn. Đơn này chưa có vé.",
      actions: ["CONTACT_SUPPORT"],
    };
  }
  // OTA-043: a held order whose departure moved is NOT payable until
  // the customer accepts the new time — support owns the conversation.
  if (status === "HELD" && opts.scheduleChanged) {
    return {
      nextStep: "Hãng đã thay đổi giờ khởi hành của chuyến bay. Vui lòng chưa thanh toán — bộ phận hỗ trợ sẽ liên hệ để xác nhận giờ bay mới với bạn. Đơn này chưa có vé.",
      actions: ["CONTACT_SUPPORT"],
    };
  }
  switch (status) {
    case "DRAFT":
      return { nextStep: "Đơn đã được lưu, chưa gửi yêu cầu giữ chỗ, chưa thu tiền và chưa có vé. Vui lòng xác nhận giữ chỗ để tiếp tục.", actions: ["BOOK"] };
    case "PENDING":
      return { nextStep: "Đang xử lý giữ chỗ — chưa thu tiền và chưa có vé. Vui lòng chờ trong giây lát và không đặt lại.", actions: ["WAIT"] };
    case "HELD":
      // #171: Airdata QR — provider already took the money and gave
      // a PNR; never invite a second payment while ticketing runs.
      if (opts.providerPaid) {
        return { nextStep: "Đã ghi nhận thanh toán và giữ chỗ thành công — vui lòng không thanh toán lại và không đặt lại. Vé đang được xử lý xuất; chứng từ sẽ gửi qua kênh liên hệ đã đăng ký.", actions: [] };
      }
      return { nextStep: "Đã giữ chỗ thành công — chưa thu tiền và chưa có vé. Vui lòng thanh toán trước hạn giữ chỗ để hãng xuất vé.", actions: [] };
    case "UNKNOWN":
      return { nextStep: "Đang xác minh trạng thái giữ chỗ với hãng — chưa rõ đã giữ được chỗ hay chưa, chưa thu tiền và chưa có vé. Vui lòng không đặt lại và chưa thanh toán.", actions: ["WAIT"] };
    case "REJECTED":
      return { nextStep: "Hãng đã từ chối giữ chỗ; chưa có khoản thanh toán nào phát sinh và chưa có vé. Vui lòng chọn chuyến khác.", actions: ["SEARCH_AGAIN"] };
    case "SUPPORT_REVIEW":
      // OTA-032: reconcile by reference stayed inconclusive past the
      // attempt limit. The support channel itself comes from
      // SystemConfig (FE renders it) — never hard-code it here.
      return {
        nextStep: "Chưa xác minh được trạng thái giữ chỗ với hãng sau nhiều lần kiểm tra. Bộ phận hỗ trợ đang xử lý đơn này, vui lòng không đặt lại và liên hệ kênh hỗ trợ để được kiểm tra. Đơn này chưa có vé và chưa thanh toán.",
        actions: ["CONTACT_SUPPORT"],
      };
    case "PARTIAL":
      // OTA-043: one direction held, the other refused. Payment is
      // blocked (payBy null) — support re-books/refunds, the customer
      // must not pay for a half trip or place a second booking.
      return {
        nextStep: "Chỉ một chiều của chuyến đi được giữ chỗ, chiều còn lại hãng chưa giữ được. Vui lòng chưa thanh toán và không đặt lại — bộ phận hỗ trợ đang xử lý đơn này và sẽ liên hệ với bạn. Đơn này chưa có vé.",
        actions: ["CONTACT_SUPPORT"],
      };
    case "AWAITING_PAYMENT":
      // #162: Airdata dev draft order — provider has the booking
      // request but NO PNR / hold deadline until payment (pay-first
      // flow). Payment/ticketing locks stay on; never re-book.
      return {
        nextStep: "Hãng đã nhận yêu cầu đặt vé và đang chờ thanh toán — chưa có mã đặt chỗ (PNR), chưa giữ chỗ và chưa có vé. Vui lòng không đặt lại; bộ phận hỗ trợ sẽ liên hệ về bước thanh toán.",
        actions: ["CONTACT_SUPPORT"],
      };
    case "TICKETED":
      return {
        nextStep: "Vé đã được xuất thành công. Vui lòng giữ lại mã đơn để tra cứu khi cần.",
        actions: [],
      };
    case "EXPIRED":
      return {
        nextStep: "Hạn giữ chỗ / khóa thanh toán đã hết; chỗ không còn được giữ và đơn này chưa có vé. Nếu đã thanh toán, vui lòng không thanh toán lại — liên hệ kênh hỗ trợ kèm mã đơn để đối soát. Nếu chưa thanh toán, vui lòng tìm chuyến và đặt lại.",
        actions: ["SEARCH_AGAIN"],
      };
  }
}
