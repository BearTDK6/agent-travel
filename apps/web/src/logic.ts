import {
  DEFAULT_SYSTEM_CONFIG,
  type CabinClass, type SystemConfig,
} from "@ota/contracts";
import type {
  Direction, DirectionPrice, FarePackage, Offer, OfferLeg, Order,
  OrderConfirmationStage, OrderConfirmationSummary, OrderLeg,
  PassengerCounts, PassengerType,
  PaymentStatusResponse, PaymentStatusSummary, ProviderPaymentInstructions,
  Quote,
  RetrieveComparison,
  SupportAction, SupportOrder, SupportOrderDetail, SupportQueue,
  AgencyRefundOutcome, SupportRefundReason, TripType,
} from "./types.js";

/** OTA-021: the search form never allows more than 9 travellers in total
 *  (the API rejects larger groups with the same limit). */
export const MAX_PASSENGERS = 9;

/** OTA-021: cabin options shown on the search form (Vietnamese labels). */
export const CABIN_OPTIONS: { id: CabinClass; label: string }[] = [
  { id: "ECONOMY", label: "Phổ thông" },
  { id: "PREMIUM_ECONOMY", label: "Phổ thông đặc biệt" },
  { id: "BUSINESS", label: "Thương gia" },
  { id: "FIRST", label: "Hạng nhất" },
];
export const CABIN_LABELS: Record<CabinClass, string> = Object.fromEntries(
  CABIN_OPTIONS.map((o) => [o.id, o.label]),
) as Record<CabinClass, string>;

/** "Hạng Thương gia" but never "Hạng Hạng nhất" (FIRST label already
 *  carries the prefix) — QA #179. */
export function cabinDisplayLabel(cabin: CabinClass): string {
  const label = CABIN_LABELS[cabin];
  return label.startsWith("Hạng ") ? label : `Hạng ${label}`;
}

/** OTA-RT-01 (#160): trip-type options on the search form. */
export const TRIP_TYPE_OPTIONS: { id: TripType; label: string }[] = [
  { id: "OW", label: "Một chiều" },
  { id: "RT", label: "Khứ hồi" },
];
export const DIRECTION_LABELS: Record<Direction, string> = {
  outbound: "Chiều đi",
  return: "Chiều về",
};
export function directionLabel(direction: string): string {
  return direction === "return" ? DIRECTION_LABELS.return
    : direction === "outbound" ? DIRECTION_LABELS.outbound
    : direction;
}

export interface SearchCriteria {
  origin: string;
  destination: string;
  departureDate: string; // YYYY-MM-DD, may be "" while the user edits
  counts: PassengerCounts;
  /** OTA-RT-01: absent = one-way (pre-RT callers). */
  tripType?: TripType;
  /** OTA-RT-01: YYYY-MM-DD, required for RT, ignored for OW. */
  returnDate?: string;
}
/** OTA-021 (TC-02/TC-03): the search form's own guard, mirroring the API
 *  rules so a bad date or an oversized group is blocked before any
 *  request is sent. Returns the Vietnamese error to show, or null when
 *  the criteria are valid. `today` is injectable for tests. */
export function validateSearchCriteria(c: SearchCriteria, today = new Date()): string | null {
  if (!c.origin || !c.destination) return "Vui lòng chọn điểm đi và điểm đến.";
  if (c.origin === c.destination) return "Điểm đi và điểm đến không được trùng nhau.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.departureDate)) return "Ngày bay chưa đúng định dạng ngày.";
  const dep = new Date(`${c.departureDate}T00:00:00`);
  if (Number.isNaN(dep.getTime())) return "Ngày bay chưa đúng định dạng ngày.";
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (dep < startOfToday) return "Ngày bay không được ở quá khứ.";
  // OTA-RT-01: a round trip needs a real return date on/after the
  // departure day (same-day return is allowed; the BE decides whether
  // a concrete return flight exists). Blocked here so no API call is
  // made with a missing/backwards return date.
  if (c.tripType === "RT") {
    if (!c.returnDate) return "Vui lòng chọn ngày về cho chuyến khứ hồi.";
    if (!isRealDate(c.returnDate)) return "Ngày về chưa đúng định dạng ngày.";
    if (c.returnDate < c.departureDate)
      return "Ngày về không được trước ngày đi. Vui lòng chọn lại ngày về.";
  }
  const total = totalPassengers(c.counts);
  if (total < 1) return "Vui lòng chọn ít nhất 1 hành khách.";
  if (total > MAX_PASSENGERS) return `Tối đa ${MAX_PASSENGERS} hành khách cho một lần tìm kiếm.`;
  if (c.counts.infants > c.counts.adults) return "Số em bé không được nhiều hơn số người lớn.";
  if (c.counts.adults < 1) return "Cần ít nhất 1 người lớn.";
  return null;
}

/** OTA-RT-01: when the departure date moves past the chosen return
 *  date, the return date is pushed forward to the departure day
 *  instead of leaving an invalid pair on screen (the traveller can
 *  still pick a later day; validateSearchCriteria remains the guard
 *  before any API call). An empty/invalid return date is left alone —
 *  validation reports it, we never invent a date the user cleared. */
export function adjustReturnDate(departureDate: string, returnDate: string): string {
  if (!isRealDate(departureDate) || !isRealDate(returnDate)) return returnDate;
  return returnDate < departureDate ? departureDate : returnDate;
}

/** #170 slice 9: cộng ngày trên chuỗi YYYY-MM-DD của ô date (chip
 *  chọn nhanh ngày về tính từ ngày đi). Ngày không thật thì trả
 *  nguyên chuỗi — không tự bịa ngày thay người dùng. */
export function addDaysToDateInput(date: string, days: number): string {
  if (!isRealDate(date)) return date;
  const [y, m, d] = date.split("-").map(Number);
  const next = new Date(y, m - 1, d + days);
  const mm = String(next.getMonth() + 1).padStart(2, "0");
  const dd = String(next.getDate()).padStart(2, "0");
  return `${next.getFullYear()}-${mm}-${dd}`;
}

/** OTA-RT-01: the legs to display for an offer, outbound first. RT
 *  offers carry both legs; OW / pre-RT payloads synthesise the single
 *  outbound leg from the top-level fields (which the contract defines
 *  as the outbound leg), so every screen renders legs uniformly. */
export function offerLegs(offer: Offer): OfferLeg[] {
  if (offer.legs && offer.legs.length > 0) {
    return [...offer.legs].sort((a, b) =>
      (a.direction === "return" ? 1 : 0) - (b.direction === "return" ? 1 : 0));
  }
  return [{
    direction: "outbound",
    airlineCode: offer.airlineCode, airlineName: offer.airlineName,
    flightNumber: offer.flightNumber,
    origin: offer.origin, destination: offer.destination,
    departureAt: offer.departureAt, arrivalAt: offer.arrivalAt,
    durationMinutes: offer.durationMinutes, stops: offer.stops,
  }];
}
/** OTA-RT-01: round-trip iff the BE says RT or a return leg is present. */
export function isRoundTripOffer(offer: Offer): boolean {
  return offer.tripType === "RT" ||
    (offer.legs?.some((l) => l.direction === "return") ?? false);
}

/** OTA-RT-01: per-direction pure fares of a package, outbound first;
 *  empty when the payload carries none (pre-RT OW packages). */
export function packageDirectionPrices(pkg: FarePackage): DirectionPrice[] {
  return [...(pkg.directionPrices ?? [])].sort((a, b) =>
    (a.direction === "return" ? 1 : 0) - (b.direction === "return" ? 1 : 0));
}
export interface PackagePriceSummary {
  directionPrices: DirectionPrice[];
  /** BE numbers, displayed as returned — never recomputed to decide. */
  serviceFeeVnd: number;
  totalPriceVnd: number;
  /** Display-only cross-check: direction fares + fee. Shown next to
   *  the BE total so a mismatch is visible, never used as the price. */
  displayCheckSumVnd: number | null;
  displayCheckMatches: boolean | null;
}
export function packagePriceSummary(pkg: FarePackage): PackagePriceSummary {
  const directionPrices = packageDirectionPrices(pkg);
  const displayCheckSumVnd = directionPrices.length > 0
    ? directionPrices.reduce((sum, d) => sum + d.totalPriceVnd, 0) + pkg.serviceFeeVnd
    : null;
  return {
    directionPrices,
    serviceFeeVnd: pkg.serviceFeeVnd,
    totalPriceVnd: pkg.totalPriceVnd,
    displayCheckSumVnd,
    displayCheckMatches: displayCheckSumVnd === null
      ? null : displayCheckSumVnd === pkg.totalPriceVnd,
  };
}

/** OTA-RT-01: one display row per order leg — provider state from
 *  order.legs joined with the flight facts from offer.legs (same
 *  direction). Falls back to offer legs alone (quote/review stage,
 *  or an order whose legs have not been created yet). */
export interface OrderLegRow {
  direction: string;
  label: string;
  status: string | null;
  pnr: string | null;
  holdCode: string | null;
  /** Pure fare of this direction as the BE recorded it (null = not yet). */
  totalPriceVnd: number | null;
  holdUntil: string | null;
  payBy: string | null;
  departureAt: string | null;
  scheduleChanged: boolean;
  previousDepartureAt: string | null;
  flight: OfferLeg | null;
}
export function orderLegRows(
  order: Pick<Order, "legs" | "offer">,
  opts: { hideHoldUntil?: boolean } = {},
): OrderLegRow[] {
  const flights = order.offer ? offerLegs(order.offer) : [];
  const flightOf = (direction: string) =>
    flights.find((l) => l.direction === direction) ?? null;
  const legs: OrderLeg[] = order.legs && order.legs.length > 0
    ? [...order.legs].sort((a, b) =>
        (a.direction === "return" ? 1 : 0) - (b.direction === "return" ? 1 : 0))
    : [];
  if (legs.length === 0) {
    // No per-leg provider state yet: show the itinerary legs only.
    return flights.map((flight) => ({
      direction: flight.direction,
      label: directionLabel(flight.direction),
      status: null, pnr: null, holdCode: null, totalPriceVnd: null,
      holdUntil: null, payBy: null,
      departureAt: flight.departureAt,
      scheduleChanged: false, previousDepartureAt: null,
      flight,
    }));
  }
  return legs.map((leg) => ({
    direction: leg.direction,
    label: directionLabel(leg.direction),
    status: leg.status,
    pnr: leg.pnr ?? null,
    holdCode: leg.holdCode ?? null,
    totalPriceVnd: typeof leg.totalPriceVnd === "number" ? leg.totalPriceVnd : null,
    // #369/#375: recorded refund — never print a per-leg hold or
    // pay deadline next to the refund notice (API masks both too;
    // this guards older payloads still carrying leg payBy).
    holdUntil: opts.hideHoldUntil ? null : (leg.holdUntil ?? null),
    payBy: opts.hideHoldUntil ? null : (leg.payBy ?? null),
    departureAt: leg.departureAt ?? flightOf(leg.direction)?.departureAt ?? null,
    scheduleChanged: leg.scheduleChanged,
    previousDepartureAt: leg.previousDepartureAt ?? null,
    flight: flightOf(leg.direction),
  }));
}

/** OTA-RT-01: display view of the Retrieve comparison; null when the
 *  order has never been retrieved (panel hidden). Amounts are the
 *  BE/provider numbers as returned. */
export interface RetrieveComparisonView {
  orderCode: string;
  status: string;
  matched: boolean;
  /** Vietnamese headline: khớp / chưa khớp với hãng. */
  label: string;
  checkedAt: string;
  retrieveVersion: number;
  totalPriceVnd: number;
  serviceFeeVnd: number;
  bookedTotalPriceVnd: number | null;
  legs: {
    direction: string; label: string; status: string;
    pnr: string | null; holdCode: string | null;
    totalPriceVnd: number | null; departureAt: string | null;
    segments: RetrieveComparison["legs"][number]["segments"];
  }[];
  passengers: {
    passengerIndex: number; type: PassengerType;
    firstName: string; lastName: string;
    directionLabels: string[];
  }[];
}
export function retrieveComparisonView(
  rc: RetrieveComparison | null | undefined,
): RetrieveComparisonView | null {
  if (!rc) return null;
  const byDirection = <T extends { direction: string }>(rows: T[]): T[] =>
    [...rows].sort((a, b) =>
      (a.direction === "return" ? 1 : 0) - (b.direction === "return" ? 1 : 0));
  return {
    orderCode: rc.orderCode,
    status: rc.status,
    matched: rc.matched,
    label: rc.matched
      ? "Đã đối chiếu với hãng: khớp"
      : "Đã đối chiếu với hãng: chưa khớp — cần kiểm tra thêm",
    checkedAt: rc.checkedAt,
    retrieveVersion: rc.retrieveVersion,
    totalPriceVnd: rc.totalPriceVnd,
    serviceFeeVnd: rc.serviceFeeVnd,
    bookedTotalPriceVnd: rc.bookedTotalPriceVnd,
    legs: byDirection(rc.legs).map((leg) => ({
      ...leg, label: directionLabel(leg.direction),
    })),
    passengers: [...rc.passengers]
      .sort((a, b) => a.passengerIndex - b.passengerIndex)
      .map((x) => ({
        passengerIndex: x.passengerIndex, type: x.type,
        firstName: x.firstName, lastName: x.lastName,
        directionLabels: x.directions.map(directionLabel),
      })),
  };
}

export type TimeBucket = "early" | "morning" | "afternoon" | "evening";
export const TIME_BUCKETS: { id: TimeBucket; label: string; from: number; to: number }[] = [
  { id: "early", label: "Sáng sớm (00–06h)", from: 0, to: 6 },
  { id: "morning", label: "Buổi sáng (06–12h)", from: 6, to: 12 },
  { id: "afternoon", label: "Buổi chiều (12–18h)", from: 12, to: 18 },
  { id: "evening", label: "Buổi tối (18–24h)", from: 18, to: 24 },
];
export function bucketOf(iso: string): TimeBucket {
  const h = new Date(iso).getHours();
  if (h < 6) return "early"; if (h < 12) return "morning";
  if (h < 18) return "afternoon"; return "evening";
}
export function cheapestPrice(offer: Offer): number {
  return Math.min(...offer.farePackages.map((p) => p.totalPriceVnd));
}
/** OTA-022 (TC-05): which empty state the results screen is in.
 *  - "results": at least one offer survives the active filters.
 *  - "no-offers": the source itself returned no offers for this route/day
 *    (not an error — the search succeeded, there is simply nothing to sell).
 *  - "no-match": offers exist, but every one is excluded by the active
 *    filters. The UI must tell these apart, because the fix differs
 *    (change the date/cabin vs. clear the filters). */
export type ResultsEmptyState = "results" | "no-offers" | "no-match";
export function resultsEmptyState(totalOffers: number, filteredCount: number): ResultsEmptyState {
  if (filteredCount > 0) return "results";
  if (totalOffers === 0) return "no-offers";
  return "no-match";
}
export type SortMode = "price" | "departure" | "duration";
/** #170 slice 5: one source for the sort labels — the desktop select
 *  and the mobile sort chips render the same options and drive the
 *  same `sort` state, so they can never drift apart. */
export const SORT_OPTIONS: { id: SortMode; label: string }[] = [
  { id: "price", label: "Giá thấp nhất" },
  { id: "departure", label: "Giờ bay sớm nhất" },
  { id: "duration", label: "Thời lượng ngắn nhất" },
];
export function filterAndSortOffers(
  offers: Offer[],
  opts: { airlines: Set<string>; buckets: Set<TimeBucket>; sort: SortMode },
): Offer[] {
  const filtered = offers.filter((o) =>
    (opts.airlines.size === 0 || opts.airlines.has(o.airlineCode)) &&
    (opts.buckets.size === 0 || opts.buckets.has(bucketOf(o.departureAt))));
  const sorted = [...filtered];
  if (opts.sort === "price") sorted.sort((a, b) => cheapestPrice(a) - cheapestPrice(b));
  else if (opts.sort === "departure") sorted.sort((a, b) => a.departureAt.localeCompare(b.departureAt));
  else sorted.sort((a, b) => a.durationMinutes - b.durationMinutes);
  return sorted;
}
/** OTA-069: render the results list in batches so a long provider
 *  response (dozens of offers, each with fare packages) does not build
 *  hundreds of DOM nodes up front on a small phone. Pure slicing — the
 *  offers, their order and their prices are exactly what
 *  filterAndSortOffers returned; "xem thêm" only reveals more of them. */
export const OFFER_PAGE_SIZE = 10;
export interface VisibleOffers<T> {
  visible: T[];
  /** Offers still hidden behind the "xem thêm" button. */
  hiddenCount: number;
  /** How many the next "xem thêm" press would reveal. */
  nextCount: number;
}
export function visibleOffers<T>(
  offers: T[], shownCount: number, pageSize: number = OFFER_PAGE_SIZE,
): VisibleOffers<T> {
  const page = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : OFFER_PAGE_SIZE;
  const shown = Number.isFinite(shownCount)
    ? Math.min(Math.max(Math.floor(shownCount), page), offers.length)
    : Math.min(page, offers.length);
  const hiddenCount = offers.length - shown;
  return {
    visible: offers.slice(0, shown),
    hiddenCount,
    nextCount: Math.min(page, hiddenCount),
  };
}
/** OTA-069: the shown count after one more "xem thêm" press, clamped
 *  to the list length so the button disappears exactly at the end. */
export function nextShownCount(
  shownCount: number, total: number, pageSize: number = OFFER_PAGE_SIZE,
): number {
  const page = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : OFFER_PAGE_SIZE;
  const shown = Number.isFinite(shownCount) ? Math.max(Math.floor(shownCount), page) : page;
  return Math.min(shown + page, Math.max(total, 0));
}
export function totalPassengers(c: PassengerCounts): number {
  return c.adults + c.children + c.infants;
}

/** OTA-023 (TC-08): one column per fare package of a single offer, so the
 *  traveller can compare them side by side. "Giá vé" is the fare before
 *  the service fee (total − fee); "Tổng" is what the traveller pays.
 *  The numbers come from the offer the API already returned — the FE
 *  never re-prices anything. */
export interface PackageComparisonRow {
  packageId: string; name: string; bookingClass: string;
  baggageKg: number; cabinBaggageKg: number;
  refundable: boolean; changeable: boolean;
  fareBeforeFeeVnd: number; serviceFeeVnd: number; totalPriceVnd: number;
  /** OTA-RT-01: pure fare per direction (empty on pre-RT payloads). */
  directionPrices: DirectionPrice[];
}
export function comparePackages(offer: Offer): PackageComparisonRow[] {
  return offer.farePackages.map((pkg) => ({
    packageId: pkg.packageId, name: pkg.name, bookingClass: pkg.bookingClass,
    baggageKg: pkg.baggageKg, cabinBaggageKg: pkg.cabinBaggageKg,
    refundable: pkg.conditions.refundable, changeable: pkg.conditions.changeable,
    fareBeforeFeeVnd: Math.max(0, pkg.totalPriceVnd - pkg.serviceFeeVnd),
    serviceFeeVnd: pkg.serviceFeeVnd, totalPriceVnd: pkg.totalPriceVnd,
    directionPrices: packageDirectionPrices(pkg),
  }));
}

/** OTA-023 (TC-08): a round-trip pair is two selected legs — outbound and
 *  return. A pair is valid only when the return flies the reverse route
 *  and departs after the outbound has landed; anything else is not a pair
 *  the system will ever let the traveller hold. The return leg is not
 *  offered in the one-way demo yet (see docs/package-comparison.md), but
 *  the rule is enforced here so it is testable before return search lands.
 *  ISO local-time strings sort chronologically, so a string comparison is
 *  enough for the departure/arrival check. */
export interface SelectedLeg { offer: Offer; pkg: FarePackage }
export interface PairSelection { outbound: SelectedLeg; returnLeg: SelectedLeg | null }
export function validatePair(outbound: SelectedLeg, returnLeg: SelectedLeg): string | null {
  if (
    returnLeg.offer.origin !== outbound.offer.destination ||
    returnLeg.offer.destination !== outbound.offer.origin
  ) return "Chiều về phải bay tuyến ngược lại với chuyến đi.";
  if (returnLeg.offer.departureAt <= outbound.offer.arrivalAt)
    return "Chuyến về phải khởi hành sau khi chuyến đi đã đến nơi.";
  return null;
}
export function isValidPair(outbound: SelectedLeg, returnLeg: SelectedLeg): boolean {
  return validatePair(outbound, returnLeg) === null;
}
/** Changing the outbound re-validates the return: a return that no longer
 *  satisfies the pair rule is dropped (and reported), a still-valid one is
 *  kept. An invalid pair is never kept silently. */
export function pairAfterOutboundChange(
  pair: PairSelection, newOutbound: SelectedLeg,
): { pair: PairSelection; invalidatedReturn: boolean } {
  if (!pair.returnLeg) return { pair: { outbound: newOutbound, returnLeg: null }, invalidatedReturn: false };
  const invalidatedReturn = !isValidPair(newOutbound, pair.returnLeg);
  return {
    pair: { outbound: newOutbound, returnLeg: invalidatedReturn ? null : pair.returnLeg },
    invalidatedReturn,
  };
}
/** Combined total of the pair (outbound only while no return is chosen). */
export function pairTotalVnd(pair: PairSelection): number {
  return pair.outbound.pkg.totalPriceVnd + (pair.returnLeg ? pair.returnLeg.pkg.totalPriceVnd : 0);
}
export function passengerTypeList(c: PassengerCounts): PassengerType[] {
  return [
    ...Array<PassengerType>(c.adults).fill("ADT"),
    ...Array<PassengerType>(c.children).fill("CHD"),
    ...Array<PassengerType>(c.infants).fill("INF"),
  ];
}
/** Tuổi (năm tròn) tại ngày bay; null nếu ngày sinh không hợp lệ. */
export function ageAt(dateOfBirth: string, atDate: string): number | null {
  const dob = new Date(`${dateOfBirth}T00:00:00`);
  const at = new Date(atDate);
  if (Number.isNaN(dob.getTime()) || Number.isNaN(at.getTime())) return null;
  let age = at.getFullYear() - dob.getFullYear();
  const m = at.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && at.getDate() < dob.getDate())) age -= 1;
  return age;
}
/** Cảnh báo tuổi/loại khách (OTA-033: biểu mẫu dùng validatePassengerForm
 *  chặn theo trường; hàm này giữ cho nơi chỉ cần cảnh báo). */
export function ageWarning(type: PassengerType, dateOfBirth: string, departureDate: string): string | null {
  const age = ageAt(dateOfBirth, departureDate);
  if (age === null) return null;
  if (type === "ADT" && age < 12) return "Khách này dưới 12 tuổi tại ngày bay — có thể thuộc loại Trẻ em.";
  if (type === "CHD" && (age < 2 || age >= 12)) return "Trẻ em thường từ 2 đến dưới 12 tuổi tại ngày bay.";
  if (type === "INF" && age >= 2) return "Em bé thường dưới 2 tuổi tại ngày bay.";
  return null;
}

/** OTA-033 (TC-13/TC-14, docs/passenger-form.md): per-field validation of
 *  the passenger + contact form. Every problem is keyed to the exact
 *  field (`p{i}.lastName`, `p{i}.dateOfBirth`, `p{i}.associatedAdult`,
 *  `contact.email`, …) so the UI can mark that field and focus the
 *  first one instead of showing a detached list. Age is checked at the
 *  selected leg's departure date — not today — because the fare type
 *  must still be right on the day of travel: ADT ≥ 12, CHD 2–<12,
 *  INF < 2 (turning 2/12 exactly on departure day counts as the older
 *  band). An infant must be linked to one adult in the same booking and
 *  each adult carries at most one infant. The API re-checks all of
 *  this; the FE check only saves a round trip. */
export type FieldErrors = Record<string, string>;
export interface PassengerFormInput {
  passengers: { type: PassengerType; firstName: string; lastName: string;
    dateOfBirth: string; associatedAdultIndex?: number | null }[];
  contact: { name: string; email: string; phone: string };
  /** Departure date (YYYY-MM-DD) of the selected leg. */
  departureDate: string;
  /** Traveller confirmed the display names shown on the form. */
  namesConfirmed: boolean;
  /** OTA-034: omit while validating the form before the review screen;
   *  consent is collected there, bound to the quote version. */
  acceptedTerms?: boolean;
  /** Injectable for tests; defaults to today (local). */
  today?: string;
}
const NAME_RE = /^[\p{L}][\p{L}\s'-]*$/u;
function isRealDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(`${value}T00:00:00`);
  return !Number.isNaN(d.getTime()) &&
    d.getFullYear() === Number(m[1]) && d.getMonth() + 1 === Number(m[2]) &&
    d.getDate() === Number(m[3]);
}
/** Display name as it will appear on the booking: family name first,
 *  upper-case, diacritics stripped (Đ→D), single spaces. */
export function displayName(lastName: string, firstName: string): string {
  return `${lastName} ${firstName}`
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d").replace(/Đ/g, "D")
    .toUpperCase().replace(/\s+/g, " ").trim();
}
export function validatePassengerForm(input: PassengerFormInput): FieldErrors {
  const errors: FieldErrors = {};
  const today = input.today ?? new Date().toISOString().slice(0, 10);
  const linkedAdults = new Map<number, number>();
  input.passengers.forEach((x, i) => {
    if (!x.lastName.trim()) errors[`p${i}.lastName`] = "Vui lòng nhập họ.";
    else if (!NAME_RE.test(x.lastName.trim()))
      errors[`p${i}.lastName`] = "Họ chỉ gồm chữ cái, khoảng trắng, dấu gạch nối hoặc dấu nháy.";
    if (!x.firstName.trim()) errors[`p${i}.firstName`] = "Vui lòng nhập tên đệm và tên.";
    else if (!NAME_RE.test(x.firstName.trim()))
      errors[`p${i}.firstName`] = "Tên chỉ gồm chữ cái, khoảng trắng, dấu gạch nối hoặc dấu nháy.";
    if (!x.dateOfBirth) errors[`p${i}.dateOfBirth`] = "Vui lòng nhập ngày sinh.";
    else if (!isRealDate(x.dateOfBirth))
      errors[`p${i}.dateOfBirth`] = "Ngày sinh chưa đúng định dạng ngày.";
    else if (x.dateOfBirth >= today)
      errors[`p${i}.dateOfBirth`] = "Ngày sinh phải ở quá khứ.";
    else {
      const age = ageAt(x.dateOfBirth, input.departureDate);
      if (age === null) errors[`p${i}.dateOfBirth`] = "Ngày sinh chưa đúng định dạng ngày.";
      else if (x.type === "ADT" && age < 12)
        errors[`p${i}.dateOfBirth`] =
          "Hành khách dưới 12 tuổi tại ngày bay — vui lòng chọn loại Trẻ em khi tìm chuyến.";
      else if (x.type === "CHD" && (age < 2 || age >= 12))
        errors[`p${i}.dateOfBirth`] =
          "Trẻ em phải từ 2 đến dưới 12 tuổi tại ngày bay — vui lòng kiểm tra ngày sinh hoặc loại khách.";
      else if (x.type === "INF" && age >= 2)
        errors[`p${i}.dateOfBirth`] =
          "Em bé phải dưới 2 tuổi tại ngày bay — vui lòng kiểm tra ngày sinh hoặc loại khách.";
    }
    if (x.type === "INF") {
      const a = x.associatedAdultIndex;
      if (a === null || a === undefined)
        errors[`p${i}.associatedAdult`] = "Vui lòng chọn người lớn đi cùng em bé.";
      else if (!Number.isInteger(a) || !input.passengers[a] || input.passengers[a].type !== "ADT")
        errors[`p${i}.associatedAdult`] = "Người đi cùng em bé phải là một người lớn trong cùng đơn.";
      else if (linkedAdults.has(a))
        errors[`p${i}.associatedAdult`] =
          "Người lớn này đã đi cùng một em bé khác — mỗi người lớn chỉ đi cùng tối đa 1 em bé.";
      else linkedAdults.set(a, i);
    }
  });
  if (!input.contact.name.trim()) errors["contact.name"] = "Vui lòng nhập tên người liên hệ.";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.contact.email.trim()))
    errors["contact.email"] = "Email liên hệ chưa đúng định dạng.";
  if (!/^\+?\d{9,12}$/.test(input.contact.phone.replace(/[\s.]/g, "")))
    errors["contact.phone"] = "Số điện thoại liên hệ chưa đúng (9–12 chữ số).";
  if (!input.namesConfirmed)
    errors.namesConfirmed = "Vui lòng xác nhận tên hiển thị của hành khách là đúng như giấy tờ.";
  if (input.acceptedTerms === false)
    errors.acceptedTerms = "Vui lòng tick chấp thuận điều khoản và điều kiện vé.";
  return errors;
}
/** First invalid field in visual order, for focusing after submit. */
export function firstErrorField(errors: FieldErrors, passengerCount: number): string | null {
  const order: string[] = [];
  for (let i = 0; i < passengerCount; i++)
    order.push(`p${i}.lastName`, `p${i}.firstName`, `p${i}.dateOfBirth`, `p${i}.associatedAdult`);
  order.push("contact.name", "contact.email", "contact.phone", "namesConfirmed", "acceptedTerms");
  return order.find((k) => errors[k]) ?? Object.keys(errors)[0] ?? null;
}

/** OTA-034 (docs/final-review.md): identity of the exact quote version the
 *  customer reviewed — quote id, total, service fee, expiry and the terms
 *  version shown next to the consent tick. Any quote change (a re-quote,
 *  an accepted price change, a terms update) yields a different key, so a
 *  consent recorded for the old key no longer counts. */
export function quoteVersionKey(quote: Quote, termsVersion: string): string {
  return [quote.quoteId, quote.totalPriceVnd, quote.serviceFeeVnd,
    quote.expiresAt, termsVersion].join(":");
}
/** OTA-034 acceptance: the hold button is usable only while the recorded
 *  consent matches the current quote version, the quote is ACTIVE and it
 *  has not expired. `nowMs` is injectable for tests. */
export function reviewConsentValid(
  acceptedForKey: string | null, quote: Quote, termsVersion: string,
  nowMs: number = Date.now(),
): boolean {
  return acceptedForKey !== null &&
    acceptedForKey === quoteVersionKey(quote, termsVersion) &&
    quote.status === "ACTIVE" &&
    new Date(quote.expiresAt).getTime() > nowMs;
}
export interface PassengerReviewRow {
  index: number; type: PassengerType;
  /** Fare for this one passenger before the service fee, from the
   *  package breakdown the API returned; null when the breakdown has no
   *  line for the type (the UI then shows the group total only). */
  fareVnd: number | null;
}
/** OTA-034: per-passenger fare rows for the final review, expanded from
 *  the selected package's priceBreakdown (BE-priced; FE never re-prices).
 *  Rows follow the passenger list order. */
export function passengerReviewRows(
  passengers: { type: PassengerType }[], pkg: FarePackage,
): PassengerReviewRow[] {
  const unit = new Map(pkg.priceBreakdown.map((l) => [l.passengerType, l.unitPriceVnd]));
  return passengers.map((x, index) => ({
    index, type: x.type, fareVnd: unit.get(x.type) ?? null,
  }));
}

/** OTA-035 (docs/order-tracking.md): the six tracking groups the order
 *  screen distinguishes. The API status alone is not enough: a HELD order
 *  whose provider confirmation is incomplete (no hold code, no PNR or no
 *  confirmed total yet) is only PARTIALLY confirmed, and an unrecognised
 *  status must be treated as unknown — never as payable. */
export type OrderTrackingCategory =
  | "processing" // PENDING: hold request sent, waiting for the provider
  | "not-sent" // DRAFT: saved locally, hold request never sent
  | "held" // HELD with complete provider confirmation
  | "partial" // HELD but confirmation incomplete
  | "unknown" // UNKNOWN / SUPPORT_REVIEW / unrecognised status
  | "expired" // EXPIRED: hold / payment-lock deadline passed
  | "ticketed" // TICKETED: documents verified for every passenger (OTA-056)
  | "awaiting-payment" // AWAITING_PAYMENT: Airdata draft, no PNR/hold yet (#162)
  | "failed"; // REJECTED: definite provider refusal

export interface OrderTrackingView {
  category: OrderTrackingCategory;
  /** Payment UI may be shown ONLY for a fully confirmed hold. It stays
   *  hidden while the outcome is partial or unknown (acceptance), and
   *  also while processing, expired or definitely failed. */
  showPayment: boolean;
  /** Keep re-reading the order (GET only) while the outcome can still
   *  change on its own. Reloading / re-reading never re-sends Book. */
  shouldPoll: boolean;
  /** The traveller must not place a second booking for this order. */
  doNotRebook: boolean;
  /** Confirmation pieces still missing (partial only), for the banner. */
  missingConfirmation: string[];
}

/** #171: provider paymentStatus values that mean the airline/agency
 * already took the money (mirrors the API/worker PAID-like checks).
 * DONE is the Airdata Order enum's paid state (spec: PENDING_PAYMENT|
 * DONE|CANCELED|CONFIRMING) — without it a paid QR order still
 * invited a second payment. */
export function isProviderPaidStatus(
  status: string | null | undefined,
): boolean {
  return /^(PAID|PAID[_\s-]+(IN[_\s-]+)?FULL|FULLY[_\s-]+(PAID|SETTLED)|SUCCESS|SUCCESSFUL|PAYMENT[_\s-]+(SUCCESS(FUL)?|PAID|COMPLETED|COMPLETE|DONE|SETTLED|IN[_\s-]+FULL)|COMPLETED|COMPLETE|DONE|SETTLED)$/.test(
    (status ?? "").trim().toUpperCase());
}
/** #171: provider (Airdata QR) already took the money — HELD with
 * a PNR and a PAID-like provider paymentStatus. */
export function isProviderPaid(order: {
  status: string; pnr?: string | null;
  providerPaymentStatus?: string | null;
}): boolean {
  // #171: whitespace-only PNR is not a confirmed hold.
  return order.status === "HELD" && Boolean(order.pnr?.trim()) &&
    isProviderPaidStatus(order.providerPaymentStatus);
}
/** #171: provider already took the money but the hold is NOT
 * confirmed (not HELD+PNR, not TICKETED) — mirrors the API support
 * discrepancy PROVIDER_PAID_NOT_HELD. The customer page must never
 * invite a second QR payment in this state: no QR, no bank details,
 * no "pay before the deadline" wording. */
export function isProviderPaidNotHeld(order: {
  status: string; pnr?: string | null;
  providerPaymentStatus?: string | null;
}): boolean {
  return isProviderPaidStatus(order.providerPaymentStatus) &&
    !isProviderPaid(order) && order.status !== "TICKETED";
}
/** #171: lookup (OTP) view — provider already took the money in ANY
 *  order state (HELD+PNR, paid-not-held, even TICKETED). The lookup
 *  deadline row and the read-only gateway payment box must never
 *  read as "chưa thanh toán / đang chờ thanh toán" then: the API
 *  masks payBy once paid, so a paid HELD order otherwise fell into
 *  the "deadline unconfirmed — do not pay yet" branch, and a stale
 *  OPEN gateway session still invited a second payment. */
export function lookupProviderPaid(order: {
  providerPaymentStatus?: string | null;
}): boolean {
  return isProviderPaidStatus(order.providerPaymentStatus);
}
/** #171: the API's paymentBlocked flag also fires for ordinary
 *  states — AWAITING_PAYMENT (waiting for the provider QR scan),
 *  TICKETED, and provider-already-paid — not only for the exception
 *  states (PARTIAL / schedule change / price mismatch) where staff
 *  must intervene and the traveller must not pay. Surfaces that
 *  print "blocked / do not pay / exception process" wording gate on
 *  this, never on paymentBlocked alone, or a normal awaiting-QR or
 *  ticketed order reads as a payment exception. */
export function paymentBlockedException(order: {
  status: string;
  scheduleChanged?: boolean;
  priceMismatch?: boolean;
}): boolean {
  return order.status === "PARTIAL" ||
    Boolean(order.scheduleChanged || order.priceMismatch);
}
/** #329: money already recorded through our own gateway — the
 *  server confirmation stage is past awaiting-payment (but the
 *  order is not ticketed yet). Provider-QR gates above do not cover
 *  this rail, so guidance/banner/lookup wording keyed only on
 *  isProviderPaid still read "chưa thu tiền — thanh toán trước hạn"
 *  for a customer who already paid. */
export function recordedPaymentStage(order: {
  confirmation?: { stage?: string } | null;
}): string | null {
  const stage = order.confirmation?.stage;
  return stage && stage !== "awaiting-payment" && stage !== "ticketed"
    ? stage : null;
}
export function isRecordedPayment(order: {
  confirmation?: { stage?: string } | null;
}): boolean {
  return recordedPaymentStage(order) !== null;
}
/** #337: suffix of the partial-hold banner's "cần kiểm tra thêm"
 *  line. Schedule/price wording keeps its own reason; the generic
 *  "trước khi thanh toán" tail only fits an order nobody has paid
 *  yet — a PARTIAL order whose money was already recorded (provider
 *  QR or our gateway) must not read as still awaiting payment. */
export function partialBannerCheckSuffix(order: {
  status: string;
  pnr?: string | null;
  providerPaymentStatus?: string | null;
  confirmation?: { stage?: string } | null;
  paymentBlocked?: boolean;
  scheduleChanged?: boolean;
  priceMismatch?: boolean;
}): string {
  if (order.scheduleChanged) return " vì giờ bay đã thay đổi";
  if (order.priceMismatch) return " vì giá hãng xác nhận có chênh lệch";
  if (!order.paymentBlocked) return "";
  if (isProviderPaidNotHeld(order) || isRecordedPayment(order)) return "";
  return " trước khi thanh toán";
}
export const RECORDED_PAYMENT_NOT_TICKETED_NOTICE =
  "Đã ghi nhận thanh toán — vui lòng không thanh toán lại và không " +
  "đặt lại. Vé chưa được xuất; chứng từ sẽ gửi qua kênh liên hệ đã đăng ký.";
export const RECORDED_PAYMENT_SUPPORT_NOTICE =
  "Khoản thanh toán của đơn này đã được ghi nhận và đang chờ bộ phận " +
  "hỗ trợ đối soát/xử lý hoàn. Vui lòng KHÔNG thanh toán lại và " +
  "không đặt lại — bộ phận hỗ trợ sẽ liên hệ với bạn. Đơn này chưa có vé.";
export const PROVIDER_PAID_NOT_HELD_NOTICE =
  "Hãng/agency đã ghi nhận thanh toán cho đơn này, nhưng chưa xác " +
  "nhận giữ chỗ/mã đặt chỗ. Vui lòng KHÔNG thanh toán lại và không " +
  "đặt lại — hệ thống đang kiểm tra lại với hãng và bộ phận hỗ trợ " +
  "sẽ liên hệ nếu cần. Nếu cần hủy/hoàn, việc xử lý thực hiện thủ " +
  "công qua agency theo điều kiện gói cước, không cam kết trước số " +
  "tiền/thời gian hoàn.";
export const PROVIDER_PAID_NOT_TICKETED_NOTICE =
  "Đã ghi nhận thanh toán — vui lòng không thanh toán lại và không " +
  "đặt lại. Vé chưa được xuất; chứng từ sẽ gửi qua kênh liên hệ đã đăng ký.";
/** #359: recorded-refund guidance, channel-true like the API
 *  nextStep — the manual-agency claim only when an agency refund
 *  was recorded (#349), never for gateway money. */
/** #397: a fully recorded refund must not forbid rebooking — the
 *  API nextStep (#395), email (#361/#383) and lookup footer (#387)
 *  already allow a new trip; only paying again for THIS order and
 *  flying on it stay forbidden. Recorded is not banked. */
export const AGENCY_REFUNDED_NOTICE =
  "Agency đã ghi nhận hoàn thủ công đủ cho đơn này — vui lòng " +
  "KHÔNG thanh toán lại cho đơn này và không dựa vào đơn này " +
  "để làm thủ tục bay. Nếu vẫn cần đi, bạn có thể đặt chuyến " +
  "mới. Nếu cần hỗ trợ thêm, vui lòng liên hệ kênh hỗ trợ kèm " +
  "mã đơn.";
export const REFUNDED_NOTICE =
  "Khoản hoàn của đơn này đã được ghi nhận đầy đủ — vui lòng " +
  "KHÔNG thanh toán lại cho đơn này và không dựa vào đơn này " +
  "để làm thủ tục bay. Nếu vẫn cần đi, bạn có thể đặt chuyến " +
  "mới. Nếu cần hỗ trợ thêm, vui lòng liên hệ kênh hỗ trợ kèm " +
  "mã đơn.";
export const AGENCY_REFUND_PROCESSING_NOTICE =
  "Agency đã ghi nhận hoàn thủ công một phần cho đơn này; phần " +
  "còn lại (nếu có) vẫn xử lý thủ công qua agency theo điều kiện " +
  "gói cước, không cam kết trước số tiền/thời gian hoàn. Vui lòng " +
  "KHÔNG thanh toán lại và không đặt lại — bộ phận hỗ trợ sẽ " +
  "liên hệ với bạn.";
/** #363: status-banner copy for a recorded refund. Guidance
 *  (#359) already outranks provider-paid/ticketed, but the HELD /
 *  TICKETED banners and the lookup HELD sub-notice still read
 *  "đang chờ hỗ trợ đối soát" / "✓ Đã có vé" / "chứng từ sẽ gửi"
 *  after a manual agency refund was recorded — a fully refunded
 *  traveller must not think the ticket is still usable. Channel
 *  is true: the agency claim only when an agency refund was
 *  recorded (#349), never for gateway money. Null when no refund
 *  stage, so every non-refund banner keeps its prior wording. */
export function recordedRefundBanner(order: {
  status?: string;
  confirmation?: {
    stage?: string; agencyRefundedTotalVnd?: number;
  } | null;
}): { label: string; notice: string } | null {
  const stage = order.confirmation?.stage;
  if (stage !== "refunded" && stage !== "refund-processing") return null;
  const agency = (order.confirmation?.agencyRefundedTotalVnd ?? 0) > 0;
  if (stage === "refunded") {
    return {
      label: agency
        ? "Agency đã ghi nhận hoàn thủ công đủ"
        : "Đã ghi nhận hoàn tiền đầy đủ",
      notice: agency ? AGENCY_REFUNDED_NOTICE : REFUNDED_NOTICE,
    };
  }
  // #413: the refund stage outranks ticketed, so a TICKETED order
  // with a partial recorded refund lands here too — the gateway
  // notice must not read "chưa có vé" and the issued ticket must
  // not read as still flyable (mirrors API nextStep #409, the
  // TICKET_ISSUED email #405 and the itinerary link #411).
  // Unticketed wording is unchanged.
  const ticketedTail = order.status === "TICKETED"
    ? " Vé đã xuất cho đơn này — vui lòng chưa dựa vào vé/đơn này " +
      "để làm thủ tục bay cho tới khi bộ phận hỗ trợ xác nhận."
    : null;
  // #437: unticketed partial — the banner prints the hold/PNR
  // codes right above this notice, so both rails must warn not
  // to fly on them yet (mirrors #413/#415/#417/#435), and the
  // gateway branch must say a partial refund was recorded
  // instead of reading as plain payment reconciliation.
  const unticketedTail =
    " Vui lòng chưa dựa vào mã/đơn này để làm thủ tục bay cho " +
    "tới khi bộ phận hỗ trợ xác nhận.";
  return {
    label: agency
      ? "Agency đã ghi nhận hoàn thủ công một phần"
      : "Đã ghi nhận hoàn một phần — đang chờ hỗ trợ xử lý phần còn lại",
    notice: agency
      ? AGENCY_REFUND_PROCESSING_NOTICE + (ticketedTail ?? unticketedTail)
      : ticketedTail
        // #439: ticketed gateway partial must name the partial
        // refund like the unticketed branch (#437), not read as
        // plain payment reconciliation awaiting ticketing.
        ? "Một phần tiền của đơn này đã được ghi nhận hoàn; phần " +
          "còn lại bộ phận hỗ trợ đang xử lý, không cam kết trước " +
          "số tiền/thời gian hoàn. Vui lòng KHÔNG thanh toán lại " +
          "và không đặt lại — bộ phận hỗ trợ sẽ liên hệ với bạn." +
          ticketedTail
        : "Một phần tiền của đơn này đã được ghi nhận hoàn; phần " +
          "còn lại bộ phận hỗ trợ đang xử lý, không cam kết trước " +
          "số tiền/thời gian hoàn. Vui lòng KHÔNG thanh toán lại " +
          "và không đặt lại — bộ phận hỗ trợ sẽ liên hệ với bạn. " +
          "Đơn này chưa có vé." + unticketedTail,
  };
}
/** #377: lookup (OTP) payment wording — the facts row and the
 *  read-only payment box. A recorded refund (#363 banner) outranks
 *  the plain "payment recorded" reading: after a manual agency
 *  refund the lookup still said "Đã ghi nhận thanh toán qua
 *  hãng/agency" as if the money were awaiting ticketing. Channel
 *  stays true via recordedRefundBanner; non-refund provider/gateway
 *  wording is unchanged, and no recorded money returns null so the
 *  lookup keeps its hold/pay deadline branch. */
export function lookupPaymentWording(order: {
  providerPaymentStatus?: string | null;
  confirmation?: {
    stage?: string; agencyRefundedTotalVnd?: number;
  } | null;
}): string | null {
  const refund = recordedRefundBanner(order);
  if (refund) {
    // #445: this line prints in the lookup facts table and the
    // read-only payment box, next to the PNR/total — it carried
    // only the do-not-pay guard while the banner (#413/#437), the
    // footer (#419) and the PNR note (#435) also warn not to fly
    // on the codes/order. Partial keeps the not-yet guard and
    // never invites a new trip; full may book a new trip
    // (#395/#397). Recorded is not banked: no timing promise.
    return order.confirmation?.stage === "refunded"
      ? `${refund.label} — vui lòng không thanh toán lại cho đơn ` +
        "này và không dựa vào các mã/đơn này để làm thủ tục bay. " +
        "Nếu vẫn cần đi, bạn có thể đặt chuyến mới"
      : `${refund.label} — vui lòng không thanh toán lại, chưa ` +
        "dựa vào các mã/đơn này để làm thủ tục bay và chưa đặt " +
        "lại cho tới khi bộ phận hỗ trợ xác nhận";
  }
  if (lookupProviderPaid(order)) {
    return "Đã ghi nhận thanh toán qua hãng/agency — vui lòng " +
      "không thanh toán lại cho đơn này";
  }
  if (isRecordedPayment(order)) {
    return "Đã ghi nhận thanh toán — vui lòng không thanh toán " +
      "lại cho đơn này";
  }
  return null;
}
/** #385: Retrieve-comparison panel note under a recorded refund.
 *  The panel still prints the airline PNR/hold code and, when the
 *  comparison mismatched, "chưa thanh toán thêm và không đặt lại"
 *  — after a fully recorded refund that both invites flying on a
 *  dead PNR and forbids the rebooking the refund notice allows.
 *  Channel stays true via the agency amount (#349); a partial
 *  refund keeps the do-not-pay/rebook guard while support owns
 *  the remainder. Null when no refund stage, so the panel keeps
 *  its prior mismatch note. */
export function retrieveComparisonRefundNote(order: {
  confirmation?: {
    stage?: string; agencyRefundedTotalVnd?: number;
  } | null;
}): string | null {
  const stage = order.confirmation?.stage;
  if (stage !== "refunded" && stage !== "refund-processing") return null;
  const agency = (order.confirmation?.agencyRefundedTotalVnd ?? 0) > 0;
  if (stage === "refunded") {
    return (agency
      ? "Agency đã ghi nhận hoàn thủ công đủ cho đơn này"
      : "Đơn này đã được ghi nhận hoàn tiền đầy đủ") +
      " — PNR/mã giữ chỗ ở trên chỉ còn để đối chiếu, vui lòng " +
      "không dựa vào đơn này để làm thủ tục bay. Bạn có thể đặt " +
      "chuyến khác nếu vẫn cần đi.";
  }
  // #415: the panel prints each leg's PNR/hold code above this
  // note, so a partial refund must also warn not to fly on them
  // yet (mirrors the per-leg note #389, API #409, itinerary #411
  // and the ticketed banner #413) — the pay/rebook guard alone
  // left the codes reading as still flyable.
  return (agency
    ? "Agency đã ghi nhận hoàn thủ công một phần cho đơn này; " +
      "phần còn lại (nếu có) vẫn xử lý thủ công qua agency"
    : "Một phần tiền của đơn này đã được ghi nhận hoàn; phần " +
      "còn lại bộ phận hỗ trợ đang xử lý") +
    " — PNR/mã giữ chỗ ở trên chỉ để đối chiếu, vui lòng chưa " +
    "dựa vào các mã/đơn này để làm thủ tục bay; chưa thanh toán " +
    "thêm và không đặt lại cho tới khi bộ phận hỗ trợ xác nhận.";
}
/** #389: per-leg panel note under a recorded refund. The legs
 *  panel (order screen + OTP lookup) still prints each leg's
 *  PNR/hold code bare, far below the refund banner (#363/#365) —
 *  only its deadlines were hidden (#369/#375). A fully refunded
 *  traveller must not read those codes as still flyable, and a
 *  partial refund keeps the do-not-pay/rebook guard next to the
 *  codes themselves. Channel stays true via the agency amount
 *  (#349); null when no refund stage, so the panel is unchanged.
 *  Recorded is not banked: no arrival/timing promise. */
export function recordedRefundLegsCodeNote(order: {
  confirmation?: {
    stage?: string; agencyRefundedTotalVnd?: number;
  } | null;
}): string | null {
  const stage = order.confirmation?.stage;
  if (stage !== "refunded" && stage !== "refund-processing") return null;
  const agency = (order.confirmation?.agencyRefundedTotalVnd ?? 0) > 0;
  if (stage === "refunded") {
    return (agency
      ? "Agency đã ghi nhận hoàn thủ công đủ cho đơn này"
      : "Đơn này đã được ghi nhận hoàn tiền đầy đủ") +
      " — PNR/mã giữ chỗ từng chiều ở trên chỉ còn để đối chiếu, " +
      "vui lòng không dựa vào các mã này để làm thủ tục bay. " +
      "Nếu vẫn cần đi, bạn có thể đặt chuyến mới.";
  }
  // #417: the partial branch warned only against paying/rebooking
  // — next to the printed per-leg codes it must also say not to
  // fly on them yet (mirrors the Retrieve note #415, the ticketed
  // banner #413 and the itinerary #411). Full-refund wording and
  // the null case are unchanged.
  return (agency
    ? "Agency đã ghi nhận hoàn thủ công một phần cho đơn này; " +
      "phần còn lại (nếu có) vẫn xử lý thủ công qua agency"
    : "Một phần tiền của đơn này đã được ghi nhận hoàn; phần " +
      "còn lại bộ phận hỗ trợ đang xử lý") +
    " — PNR/mã giữ chỗ từng chiều ở trên chỉ để đối chiếu, vui " +
    "lòng chưa dựa vào các mã/đơn này để làm thủ tục bay, chưa " +
    "thanh toán thêm và không đặt lại cho tới khi bộ phận hỗ " +
    "trợ xác nhận.";
}
/** #387: confirmation-panel support line. The refunded banner /
 *  guidance (#359/#363) tell a fully refunded traveller to contact
 *  the support channel with the order code if needed, but the panel
 *  only printed the actual SystemConfig channel for
 *  refund-processing / late-payment-support — and the manual
 *  cancel/refund notice that carried it is hidden once the refund
 *  is full (#351). A recorded-full refund is not proof the money
 *  reached the traveller, so the channel must stay reachable.
 *  Every other stage keeps its prior panel (no support line). */
export function confirmationSupportVisible(
  stage: string | null | undefined,
): boolean {
  return stage === "refund-processing" || stage === "refunded" ||
    stage === "late-payment-support";
}
/** #387: lookup-screen footer under a recorded refund. The footer
 *  still read "thanh toán đã được ghi nhận" as if the money were
 *  awaiting ticketing, and never said a fully refunded traveller
 *  may book a new trip. Channel-true via the agency amount (#349);
 *  a partial refund keeps the do-not-rebook guard while support
 *  owns the remainder. Null when no refund stage, so the footer
 *  keeps its prior paid/unpaid wording. Recorded is not banked:
 *  no arrival/timing promise. */
export function lookupRefundFooterWording(order: {
  confirmation?: {
    stage?: string; agencyRefundedTotalVnd?: number;
  } | null;
}): string | null {
  const stage = order.confirmation?.stage;
  if (stage !== "refunded" && stage !== "refund-processing") return null;
  const agency = (order.confirmation?.agencyRefundedTotalVnd ?? 0) > 0;
  // #419: the lookup screen still prints the PNR in its facts
  // table, so this footer — its last word — must also warn not
  // to fly on the codes/order (full) or not yet (partial),
  // mirroring the per-leg note #389/#417 and the banner #413.
  if (stage === "refunded") {
    return "Tra cứu chỉ để xem đơn — " + (agency
      ? "agency đã ghi nhận hoàn thủ công đủ"
      : "khoản hoàn đã được ghi nhận đầy đủ") +
      " cho đơn này, vui lòng không thanh toán lại và không dựa " +
      "vào các mã/đơn này để làm thủ tục bay. Nếu vẫn cần đi, " +
      "bạn có thể đặt chuyến mới.";
  }
  return "Tra cứu chỉ để xem đơn — " + (agency
    ? "agency đã ghi nhận hoàn thủ công một phần"
    : "một phần tiền đã được ghi nhận hoàn") +
    " cho đơn này; phần còn lại bộ phận hỗ trợ đang xử lý, vui " +
    "lòng không thanh toán lại, chưa dựa vào các mã/đơn này để " +
    "làm thủ tục bay và chưa đặt lại cho tới khi bộ phận hỗ trợ " +
    "xác nhận.";
}
/** #433: the new-booking button at the foot of the order screen
 *  and the OTP lookup order step. A partial recorded refund
 *  (agency or gateway) keeps the do-not-rebook guard in every
 *  wording surface (#409/#413/#419) while support owns the
 *  remainder, so the button inviting a new trip must not sit
 *  under that wording. A fully recorded refund may book a new
 *  trip (#395/#397) and no refund keeps the prior button. */
export function newBookingActionVisible(order: {
  confirmation?: { stage?: string } | null;
}): boolean {
  return order.confirmation?.stage !== "refund-processing";
}
/** #435: the OTP lookup facts table prints the order PNR bare at
 *  the top of the screen. The reference-only code note (#389/#417)
 *  lives in the per-leg panel, which does not render for a one-way
 *  payload without leg detail and sits far below the facts row
 *  when it does; the footer warning (#419) is the screen's last
 *  word. The note must sit next to the PNR itself. Channel stays
 *  true via the agency amount (#349); a partial refund keeps the
 *  not-yet guard while support owns the remainder. Null when no
 *  refund stage, so the facts row is unchanged. Recorded is not
 *  banked: no arrival/timing promise. */
export function lookupPnrRefundNote(order: {
  confirmation?: {
    stage?: string; agencyRefundedTotalVnd?: number;
  } | null;
}): string | null {
  const stage = order.confirmation?.stage;
  if (stage !== "refunded" && stage !== "refund-processing") return null;
  const agency = (order.confirmation?.agencyRefundedTotalVnd ?? 0) > 0;
  if (stage === "refunded") {
    return (agency
      ? "Agency đã ghi nhận hoàn thủ công đủ"
      : "Khoản hoàn đã được ghi nhận đầy đủ") +
      " — mã này chỉ còn để đối chiếu, vui lòng không dựa vào " +
      "mã này để làm thủ tục bay.";
  }
  return (agency
    ? "Agency đã ghi nhận hoàn thủ công một phần"
    : "Một phần tiền đã được ghi nhận hoàn") +
    " — mã này chỉ để đối chiếu, vui lòng chưa dựa vào mã này " +
    "để làm thủ tục bay cho tới khi bộ phận hỗ trợ xác nhận.";
}
/** #475: the order/lookup facts tables printed a bare "Tổng
 *  tiền" label next to the amount after a recorded refund —
 *  readable as an amount still due, contradicting the do-not-pay
 *  guard (mirrors the email total line #473). Reference-only once
 *  a refund is recorded (partial or full, either rail — the stage
 *  already encodes it); no refund keeps the prior label. */
export function orderTotalLabel(order: {
  confirmation?: { stage?: string } | null;
}, base: string): string {
  const stage = order.confirmation?.stage;
  return stage === "refunded" || stage === "refund-processing"
    ? `${base} (chỉ để đối chiếu)` : base;
}
/** #477: the awaiting-payment panel kept a bare "Tổng tiền đơn
 *  hàng" — or worse, "Số tiền cần thanh toán" when no payment/QR
 *  was recorded — next to the refund banner. A recorded refund
 *  (partial or full) makes the amount reference-only either way;
 *  no refund keeps the prior recorded/QR-dependent label. */
export function awaitingAmountLabel(order: {
  confirmation?: { stage?: string } | null;
}, recordedOrQr: boolean): string {
  const stage = order.confirmation?.stage;
  if (stage === "refunded" || stage === "refund-processing") {
    return "Tổng tiền đơn hàng (chỉ để đối chiếu)";
  }
  return recordedOrQr ? "Tổng tiền đơn hàng" : "Số tiền cần thanh toán";
}
/** #477: the support detail printed bare total labels after a
 *  recorded refund — reference-only once any refund is recorded
 *  (either rail; refundedTotalVnd already sums both). */
export function supportTotalLabel(payment: {
  refundedTotalVnd?: number;
} | undefined, base: string): string {
  return (payment?.refundedTotalVnd ?? 0) > 0
    ? `${base} (chỉ để đối chiếu)` : base;
}
/** #171: cancel/refund for provider-paid (Airdata QR) orders is a
 *  manual agency flow — the partner has no cancel/refund API and the
 *  money sits with the agency/airline, not the OTA gateway. The page
 *  must say so plainly instead of implying an in-page automatic
 *  refund, and must never promise a refund amount or timeline: both
 *  depend on the fare conditions and the agency's handling. The
 *  support channel itself comes from SystemConfig at render time. */
/** #341: who sees the manual-agency cancel/refund notice below.
 *  HELD+PNR provider-paid as before, plus TICKETED provider-paid:
 *  the ticketed banner/lookup gated only on isProviderPaid (HELD),
 *  so a traveller with a ticket paid by provider QR never saw that
 *  cancel/refund is manual through the agency (mirrors #339). */
export function providerPaidCancelRefundVisible(order: {
  status: string; pnr?: string | null;
  providerPaymentStatus?: string | null;
  confirmation?: { stage?: string } | null;
}): boolean {
  // #351: a fully recorded manual agency refund (#349 stage
  // "refunded") must not keep inviting the traveller to contact
  // support to request cancel/refund again. A partial refund
  // ("refund-processing") still shows it: the remainder is still
  // handled manually through the agency.
  if (order.confirmation?.stage === "refunded") return false;
  return isProviderPaid(order) ||
    (order.status === "TICKETED" &&
      isProviderPaidStatus(order.providerPaymentStatus));
}
export const PROVIDER_PAID_CANCEL_REFUND_NOTICE =
  "Nếu cần hủy hoặc hoàn tiền: khoản đã trả đang do hãng/agency giữ, " +
  "việc hủy/hoàn được xử lý thủ công qua agency theo điều kiện gói cước " +
  "của hãng — không hủy/hoàn tự động trên trang này. Vui lòng liên hệ " +
  "hỗ trợ kèm mã đơn để được hướng dẫn; số tiền và thời gian hoàn (nếu " +
  "được hoàn) do hãng/agency xác nhận theo từng trường hợp.";

/** #171: AWAITING_PAYMENT QR panel facts. The panel shows only what
 *  the server actually reported — amount, order codes, the
 *  provider-issued payment deadline and, when the provider issued
 *  one, its QR payment instructions (re-validated here: https URL +
 *  positive amount, else no QR at all). A missing/invalid deadline
 *  stays "none": the page must never invent a deadline (or a QR). */
export interface AwaitingPaymentPanelView {
  /** Amount the traveller must match on the QR: provider-confirmed
   *  total first, local total as fallback; null when neither exists. */
  amountVnd: number | null;
  orderCode: string | null;
  providerBookingCode: string | null;
  /** Provider deadline ISO string, only when it parses as a date. */
  deadlineIso: string | null;
  deadlineState: "none" | "pending" | "passed";
  /** #171: provider QR instructions, validated; all null when the
   *  server sent none or they do not validate. qrAmountVnd is the
   *  amount encoded in the QR (provider fare — the amount to
   *  transfer, service fee not included). */
  qrCodeUrl: string | null;
  bankCode: string | null;
  bankAccountNo: string | null;
  bankAccountName: string | null;
  paymentCode: string | null;
  qrAmountVnd: number | null;
  /** #171: order total minus the QR amount when both are known, the
   *  QR validated and the difference is positive (verified on dev:
   *  the provider QR is the fare only, our service fee sits outside
   *  it). Null when equal, QR higher, total unknown or no valid QR —
   *  the page never invents a remainder. */
  amountOutsideQrVnd: number | null;
  /** #171: provider already recorded the payment (PAID-like) while
   * the order is still AWAITING_PAYMENT — every QR/bank field above
   * is forced null so the page cannot invite a second payment. */
  providerPaid: boolean;
  /** #335: money already recorded through ANY channel (provider QR
   *  or our gateway confirmation stage) — same QR/bank suppression
   *  and no "đang chờ thanh toán"/deadline wording. providerPaid
   *  stays channel-specific for the agency-held-money notice. */
  recordedPayment: boolean;
}
export function awaitingPaymentPanelView(order: {
  orderCode?: string | null; orderId?: string | null;
  providerBookingCode?: string | null;
  providerPaymentInstructions?: ProviderPaymentInstructions | null;
  providerPaymentStatus?: string | null;
  bookedTotalPriceVnd?: number | null; totalPriceVnd?: number | null;
  payBy?: string | null; holdUntil?: string | null;
  confirmation?: { stage?: string } | null;
}, now: Date = new Date()): AwaitingPaymentPanelView {
  const providerPaid = isProviderPaidStatus(order.providerPaymentStatus);
  const recordedPayment = providerPaid || isRecordedPayment(order);
  const amount = typeof order.bookedTotalPriceVnd === "number"
    ? order.bookedTotalPriceVnd
    : typeof order.totalPriceVnd === "number" ? order.totalPriceVnd : null;
  const rawDeadline = order.payBy ?? order.holdUntil ?? null;
  const deadlineMs = rawDeadline ? Date.parse(rawDeadline) : Number.NaN;
  const deadlineIso = Number.isNaN(deadlineMs) ? null : rawDeadline;
  // #171: re-validate the provider QR here too — the panel renders
  // an <img> from this URL, so only a credential-free https URL with
  // a positive amount may pass; anything else shows no QR.
  const instructions = order.providerPaymentInstructions ?? null;
  let qrCodeUrl: string | null = null;
  // #171: payment already recorded — suppress the QR entirely, even
  // a still-valid one, so nothing on the page invites paying again.
  // #171: a sub-đồng amount that rounds to 0 (0.4) is no amount —
  // never render a QR labelled 0đ; past MAX_SAFE_INTEGER the
  // figure cannot be matched exactly either.
  if (!recordedPayment && instructions && typeof instructions.qrCodeUrl === "string" &&
      typeof instructions.paymentAmountVnd === "number" &&
      Number.isFinite(instructions.paymentAmountVnd) &&
      Math.round(instructions.paymentAmountVnd) >= 1 &&
      Math.round(instructions.paymentAmountVnd) <= Number.MAX_SAFE_INTEGER) {
    try {
      const url = new URL(instructions.qrCodeUrl.trim());
      if (url.protocol === "https:" && url.hostname &&
          !url.username && !url.password) {
        qrCodeUrl = url.href;
      }
    } catch {
      qrCodeUrl = null;
    }
  }
  const qrText = (v: string | null | undefined): string | null =>
    qrCodeUrl === null ? null : (v?.trim() || null);
  const qrAmountVnd = qrCodeUrl === null || !instructions
    ? null
    : Math.round(instructions.paymentAmountVnd);
  return {
    amountVnd: amount,
    orderCode: order.orderCode?.trim() || order.orderId?.trim() || null,
    providerBookingCode: order.providerBookingCode?.trim() || null,
    deadlineIso,
    deadlineState: deadlineIso === null ? "none"
      : deadlineMs > now.getTime() ? "pending" : "passed",
    qrCodeUrl,
    bankCode: qrText(instructions?.bankCode),
    bankAccountNo: qrText(instructions?.bankAccountNo),
    bankAccountName: qrText(instructions?.bankAccountName),
    paymentCode: qrText(instructions?.paymentCode),
    qrAmountVnd,
    amountOutsideQrVnd: amount !== null && qrAmountVnd !== null &&
        amount - qrAmountVnd > 0
      ? amount - qrAmountVnd
      : null,
    providerPaid,
    recordedPayment,
  };
}
/** #171: label for the AWAITING_PAYMENT re-check (retrieve) button.
 *  "Tôi đã quét QR" only makes sense while a validated provider QR is
 *  actually on the page and its deadline has not passed. Once the
 *  deadline passed the QR is hidden and the traveller is told NOT to
 *  pay, and with no QR there was nothing to scan — in both cases the
 *  button gets a neutral label so it never reads as an invitation to
 *  scan an expired (or non-existent) QR. The retrieve behaviour
 *  itself is unchanged. */
export function awaitingPaymentRecheckLabel(
  view: Pick<AwaitingPaymentPanelView, "deadlineState" | "qrCodeUrl">,
): string {
  return view.qrCodeUrl !== null && view.deadlineState !== "passed"
    ? "Tôi đã quét QR — kiểm tra lại"
    : "Kiểm tra lại trạng thái với hãng";
}
export const AWAITING_PAYMENT_QR_NOTICE =
  "Mã QR thanh toán chưa được hiển thị trên trang này. Chỉ thanh toán " +
  "bằng mã QR được cấp qua kênh chính thức, đúng số tiền và mã đơn " +
  "ở trên; không chuyển khoản theo thông tin nhận được từ nguồn khác.";
/** #171: shown instead of AWAITING_PAYMENT_QR_NOTICE when the
 *  provider QR is on the page. The QR amount is the amount to
 *  transfer to the provider; it does not claim to include any
 *  service fee. */
export const AWAITING_PAYMENT_QR_SCAN_NOTICE =
  "Chỉ quét mã QR hiển thị ngay trên trang này. Trước khi xác nhận, " +
  "kiểm tra đúng số tiền trên mã QR — đó là số tiền cần chuyển khoản " +
  "cho hãng — và đúng nội dung chuyển khoản ở trên; không chuyển " +
  "khoản theo mã QR hay thông tin nhận được từ nguồn khác.";

/** #171: shown when the order total exceeds the QR amount. The
 *  remainder (e.g. service fee) is not in this QR; adding it to the
 *  QR transfer would break provider reconciliation, so the page
 *  tells the traveller not to top it up and to let support guide
 *  the remainder. Support channel comes from SystemConfig. */
/** #171: shown when the provider QR image itself fails to load
 *  (expired URL, network, CDN). The broken image is hidden; the
 *  traveller reloads or asks support instead of hunting for a QR
 *  from another source. Support channel comes from SystemConfig. */
export const AWAITING_PAYMENT_QR_IMAGE_ERROR_NOTICE =
  "Ảnh mã QR chưa tải được. Vui lòng tải lại trang để thử lại; " +
  "nếu vẫn không hiện, liên hệ hỗ trợ kèm mã đơn để được kiểm tra. " +
  "Không thanh toán bằng mã QR nhận được từ nguồn khác.";

export const AWAITING_PAYMENT_QR_REMAINDER_NOTICE =
  "Phần còn lại ngoài mã QR chưa gồm trong mã QR này — vui lòng " +
  "không tự cộng thêm vào khoản chuyển khoản QR. Hỗ trợ sẽ hướng " +
  "dẫn phần còn lại; quét mã QR chỉ thanh toán đúng số tiền trên mã.";

/** #171: fields a traveller transferring by hand may copy from the
 *  provider QR panel instead of retyping — the QR amount, the bank
 *  account number and the transfer content (paymentCode). Only real
 *  provider values from the validated panel view are copyable: a
 *  missing or blank value yields no field, so the page never offers
 *  to copy something it does not actually show. The amount copies as
 *  plain digits (no thousand separators or currency suffix) so it
 *  pastes cleanly into a banking app's amount field; a mistyped
 *  amount is the classic cause of provider reconciliation drift. */
export interface AwaitingPaymentQrCopyField {
  key: "qrAmount" | "bankAccountNo" | "paymentCode";
  /** Lowercase Vietnamese label, used in the button and the result
   *  notice; the value itself never goes into the notice. */
  label: string;
  value: string;
}
export function awaitingPaymentQrCopyFields(
  view: Pick<AwaitingPaymentPanelView,
    "qrAmountVnd" | "bankAccountNo" | "paymentCode">,
): AwaitingPaymentQrCopyField[] {
  const fields: AwaitingPaymentQrCopyField[] = [];
  if (typeof view.qrAmountVnd === "number" &&
      Number.isFinite(view.qrAmountVnd) && view.qrAmountVnd > 0) {
    fields.push({ key: "qrAmount", label: "số tiền trên mã QR",
      value: String(Math.round(view.qrAmountVnd)) });
  }
  const bankAccountNo = view.bankAccountNo?.trim();
  if (bankAccountNo) {
    fields.push({ key: "bankAccountNo", label: "số tài khoản",
      value: bankAccountNo });
  }
  const paymentCode = view.paymentCode?.trim();
  if (paymentCode) {
    fields.push({ key: "paymentCode", label: "nội dung chuyển khoản",
      value: paymentCode });
  }
  return fields;
}
/** #171: copy result feedback for the QR panel. Failure (clipboard
 *  unavailable or permission denied) points back to copying the
 *  value shown on the page by hand — never to another source. */
export function awaitingPaymentQrCopyNotice(
  label: string, copied: boolean,
): string {
  return copied
    ? `Đã sao chép ${label}. Vui lòng kiểm tra lại ${label} trong ` +
      "ứng dụng ngân hàng trước khi xác nhận chuyển khoản."
    : `Chưa sao chép được ${label} tự động. Vui lòng sao chép thủ ` +
      "công giá trị hiển thị ngay trên trang này và kiểm tra lại " +
      "trước khi xác nhận chuyển khoản.";
}

/** #171: whether the order screen must keep a ticking clock for the
 *  provider payment deadline. The GET poll stops after ~5 minutes,
 *  so without a clock a page left open past `payBy`/`holdUntil`
 *  would keep showing the provider QR as scannable after it expired.
 *  True only while AWAITING_PAYMENT with a parseable deadline still
 *  in the future — a missing/invalid deadline is never invented, and
 *  at the deadline itself the panel already reads "passed". */
export function awaitingPaymentDeadlinePending(order: {
  status: string;
  payBy?: string | null; holdUntil?: string | null;
}, now: Date = new Date()): boolean {
  if (order.status !== "AWAITING_PAYMENT") return false;
  const rawDeadline = order.payBy ?? order.holdUntil ?? null;
  const deadlineMs = rawDeadline ? Date.parse(rawDeadline) : Number.NaN;
  return !Number.isNaN(deadlineMs) && deadlineMs > now.getTime();
}

/** #171: human "time left" label next to the provider payment
 *  deadline, so the traveller does not have to compute it from the
 *  absolute timestamp. Derived only from the panel's validated
 *  deadline: missing/invalid ("none") or already passed yields
 *  null — the page never invents remaining time, and the passed
 *  state keeps its own do-not-pay alert. Minutes are rounded up so
 *  the label never understates the time actually left; the order
 *  screen's 1s deadline tick keeps it current. */
export function awaitingPaymentDeadlineRemainingLabel(
  view: Pick<AwaitingPaymentPanelView, "deadlineIso" | "deadlineState">,
  now: Date = new Date(),
): string | null {
  if (view.deadlineState !== "pending" || view.deadlineIso === null) {
    return null;
  }
  const deadlineMs = Date.parse(view.deadlineIso);
  const remainingMs = deadlineMs - now.getTime();
  if (Number.isNaN(deadlineMs) || remainingMs <= 0) return null;
  if (remainingMs < 60_000) return "còn dưới 1 phút để thanh toán";
  const totalMinutes = Math.ceil(remainingMs / 60_000);
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0
      ? `còn khoảng ${days} ngày ${hours} giờ để thanh toán`
      : `còn khoảng ${days} ngày để thanh toán`;
  }
  if (hours > 0) {
    return minutes > 0
      ? `còn khoảng ${hours} giờ ${minutes} phút để thanh toán`
      : `còn khoảng ${hours} giờ để thanh toán`;
  }
  return `còn khoảng ${minutes} phút để thanh toán`;
}

/** #171: urgent warning when the provider QR payment deadline is
 *  almost up (≤5 minutes left). A transfer started now but completed
 *  after the deadline is the hardest manual-reconciliation case, so
 *  the traveller is told to finish before the deadline — or not pay
 *  at all once it passes. Only for a validated provider QR with a
 *  pending, parseable deadline: no QR, no/invalid deadline, more
 *  than 5 minutes left or already passed (that state keeps its own
 *  do-not-pay alert) yields null. Support channel comes from
 *  SystemConfig at render time. */
export const AWAITING_PAYMENT_DEADLINE_URGENT_MS = 5 * 60_000;
export function awaitingPaymentDeadlineUrgentNotice(
  view: Pick<AwaitingPaymentPanelView,
    "deadlineIso" | "deadlineState" | "qrCodeUrl">,
  now: Date = new Date(),
): string | null {
  if (view.qrCodeUrl === null || view.deadlineState !== "pending" ||
      view.deadlineIso === null) {
    return null;
  }
  const remainingMs = Date.parse(view.deadlineIso) - now.getTime();
  if (Number.isNaN(remainingMs) || remainingMs <= 0 ||
      remainingMs > AWAITING_PAYMENT_DEADLINE_URGENT_MS) {
    return null;
  }
  return "Sắp hết hạn thanh toán — vui lòng hoàn tất chuyển khoản " +
    "trước hạn ở trên. Nếu không kịp, đừng thanh toán sau khi hết " +
    "hạn; liên hệ hỗ trợ kèm mã đơn để được kiểm tra.";
}

export function orderTrackingView(order: {
  status: string;
  holdCode?: string | null;
  pnr?: string | null;
  bookedTotalPriceVnd?: number | null;
  /** OTA-043: payment stopped (partial trip / schedule change). */
  paymentBlocked?: boolean;
  scheduleChanged?: boolean;
  /** OTA-044: post-hold price mismatch — payment stopped, support owns it. */
  priceMismatch?: boolean;
  /** #171: provider paymentStatus (Airdata QR). */
  providerPaymentStatus?: string | null;
}): OrderTrackingView {
  const base = { showPayment: false, shouldPoll: false, doNotRebook: false, missingConfirmation: [] as string[] };
  switch (order.status) {
    case "DRAFT":
      return { ...base, category: "not-sent" };
    case "PENDING":
      return { ...base, category: "processing", shouldPoll: true, doNotRebook: true };
    case "PARTIAL":
      // OTA-043: half-held trip — support owns it, never payable,
      // never re-book; polling will not resolve it quickly.
      return { ...base, category: "partial", doNotRebook: true };
    case "HELD": {
      // #171: provider already paid via QR — paymentBlocked now
      // reports true for exactly that reason; it must not demote
      // the order to partial or stop polling for ticketing.
      if (isProviderPaid(order)) {
        return { ...base, category: "held", shouldPoll: true, doNotRebook: true };
      }
      // #171 QA #319: provider recorded payment but no PNR yet —
      // paymentBlocked is true for that reason alone, so keep the
      // pre-block partial+poll reading (missing PNR listed) instead
      // of stopping the poll that surfaces the PNR/ticketing.
      if (isProviderPaidNotHeld(order) &&
        !order.scheduleChanged && !order.priceMismatch) {
        const missing: string[] = [];
        if (!order.holdCode) missing.push("mã giữ chỗ");
        if (!order.pnr?.trim()) missing.push("mã đặt chỗ (PNR)");
        if (typeof order.bookedTotalPriceVnd !== "number") missing.push("tổng tiền hãng xác nhận");
        return { ...base, category: "partial", shouldPoll: true, doNotRebook: true, missingConfirmation: missing };
      }
      if (order.paymentBlocked || order.scheduleChanged || order.priceMismatch) {
        // OTA-043/044: departure moved / price mismatch — hide payment.
        return { ...base, category: "partial", doNotRebook: true };
      }
      const missing: string[] = [];
      if (!order.holdCode) missing.push("mã giữ chỗ");
      if (!order.pnr?.trim()) missing.push("mã đặt chỗ (PNR)");
      if (typeof order.bookedTotalPriceVnd !== "number") missing.push("tổng tiền hãng xác nhận");
      if (missing.length > 0) {
        return { ...base, category: "partial", shouldPoll: true, doNotRebook: true, missingConfirmation: missing };
      }
      return { ...base, category: "held", showPayment: true };
    }
    case "AWAITING_PAYMENT":
      // #162: provider draft awaiting payment — not held, no PNR,
      // never payable here, never re-book. #171: keep polling (GET
      // only) so the post-QR-payment transition to HELD with a PNR
      // appears without a manual reload.
      return { ...base, category: "awaiting-payment", shouldPoll: true, doNotRebook: true };
    case "TICKETED":
      // OTA-056: issued and verified — no payment, no polling, and
      // never a second booking for the same trip.
      return { ...base, category: "ticketed", doNotRebook: true };
    case "EXPIRED":
      return { ...base, category: "expired" };
    case "REJECTED":
      return { ...base, category: "failed" };
    case "UNKNOWN":
      return { ...base, category: "unknown", shouldPoll: true, doNotRebook: true };
    case "SUPPORT_REVIEW":
      // Support owns it; polling will not resolve it quickly, but a
      // manual re-read (GET) is always safe.
      return { ...base, category: "unknown", doNotRebook: true };
    default:
      // Unrecognised status: safest reading is "unknown" — hide payment,
      // keep re-reading, tell the traveller not to re-book.
      return { ...base, category: "unknown", shouldPoll: true, doNotRebook: true };
  }
}

/** OTA-035: poll backoff for the order screen — quick at first (the
 *  worker usually settles in seconds), then slower, capped. `attempt`
 *  is 0-based. Pure so the schedule is testable. */
export function orderPollDelayMs(attempt: number): number {
  return Math.min(1500 * 2 ** Math.max(0, attempt), 15_000);
}

/** OTA-046: cross-device order lookup (FE over the OTA-040 API).
 *  Anti-enumeration is a UI rule too: the sent/failed copy is identical
 *  whether the code+contact matched an order or not, so the screen can
 *  never confirm that an order exists. The grant and OTP live only in
 *  component memory — never localStorage, never the URL hash. */
export const LOOKUP_SENT_MESSAGE =
  "Nếu mã và thông tin liên hệ khớp với một đơn, mã OTP sẽ được gửi tới liên hệ đó. Vui lòng kiểm tra và nhập mã trong 5 phút.";
export const LOOKUP_OTP_ERROR_MESSAGE =
  "Mã OTP chưa đúng hoặc đã hết hạn. Vui lòng kiểm tra lại, hoặc gửi lại mã mới.";
export const LOOKUP_GRANT_EXPIRED_MESSAGE =
  "Quyền xem đơn đã hết hạn. Vui lòng nhập lại mã đơn và mã OTP để xem tiếp.";
/** Sends per lookup flow, mirroring the server's 3-per-15-minutes cap
 *  for one code+contact (OTA-040); the server stays authoritative. */
export const LOOKUP_MAX_SENDS = 3;

export interface LookupFieldErrors { code?: string; contact?: string }

/** Shape-only validation (same plausibility rules as the API): it must
 *  not hint whether a well-formed code/contact actually matches. */
export function validateLookupRequest(code: string, contact: string): LookupFieldErrors {
  const errors: LookupFieldErrors = {};
  const normalizedCode = code.replace(/[\s-]/g, "").toUpperCase();
  if (!normalizedCode) errors.code = "Vui lòng nhập mã đơn hoặc mã đặt chỗ (PNR).";
  else if (!/^[A-Z0-9]{4,20}$/.test(normalizedCode))
    errors.code = "Mã đơn/PNR gồm 4–20 ký tự chữ và số.";
  const trimmed = contact.trim();
  if (!trimmed) errors.contact = "Vui lòng nhập email hoặc số điện thoại đã dùng khi đặt vé.";
  else if (trimmed.includes("@")) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed.toLowerCase()))
      errors.contact = "Email chưa đúng định dạng.";
  } else {
    let digits = trimmed.replace(/\D/g, "");
    if (digits.startsWith("84") && digits.length >= 11) digits = `0${digits.slice(2)}`;
    if (digits.length < 9 || digits.length > 11)
      errors.contact = "Số điện thoại chưa đúng định dạng.";
  }
  return errors;
}

/** OTP input keeps digits only, at most the 6 the API issues. */
export function normalizeLookupOtpInput(raw: string): string {
  return raw.replace(/\D/g, "").slice(0, 6);
}
export function isCompleteLookupOtp(otp: string): boolean {
  return /^\d{6}$/.test(otp);
}

/** Resend cooldown after `sends` sends so far: 30s, then 60s, capped.
 *  Together with LOOKUP_MAX_SENDS this bounds resends in the UI; the
 *  server limit applies regardless of what the client does. */
export function lookupResendCooldownSeconds(sends: number): number {
  if (sends <= 1) return 30;
  return 60;
}
export function canResendLookupOtp(sends: number, cooldownSecondsLeft: number): boolean {
  return sends < LOOKUP_MAX_SENDS && cooldownSecondsLeft <= 0;
}

/** Whole seconds until an ISO instant, never negative; NaN-safe. */
export function secondsUntil(iso: string, nowMs: number): number {
  const at = new Date(iso).getTime();
  if (Number.isNaN(at)) return 0;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}
export function formatCountdown(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Map a lookup API failure to copy that leaks nothing: every verify
 *  failure (wrong/expired/used/too many attempts/decoy) reads the
 *  same, and an invalid grant always reads as "expired". */
export function lookupErrorMessage(
  status: number, code: string | undefined, fallback: string,
): string {
  if (status === 401 && code === "LOOKUP_FAILED") return LOOKUP_OTP_ERROR_MESSAGE;
  if (status === 401 && code === "LOOKUP_GRANT_INVALID") return LOOKUP_GRANT_EXPIRED_MESSAGE;
  return fallback;
}

/** Recognisable-but-masked echo of the contact the traveller typed,
 *  for the OTP step ("gửi tới a***@example.com / ***4567"). */
export function maskLookupContactInput(contact: string): string {
  const trimmed = contact.trim();
  const at = trimmed.indexOf("@");
  if (at > 0) return `${trimmed[0]}***${trimmed.slice(at)}`;
  const digits = trimmed.replace(/\D/g, "");
  return digits.length >= 4 ? `***${digits.slice(-4)}` : "***";
}

/** OTA-047: internal support console (FE over the OTA-042 API,
 *  docs/support-console.md). The staff token lives only in component
 *  memory — never localStorage/sessionStorage/cookie/URL.
 *
 *  OTA-060: the console renders ONLY the actions the server offers.
 *  record-refund (evidence recording, no money moves) and
 *  issue-ticket / reconcile-ticketing (fake provider) join the
 *  allowlist, but the server only lists them while the matching fake
 *  mode is enabled and the order is eligible — and allowedSupportActions
 *  still drops anything else (pay, collect, book, real refund…), so a
 *  hostile/buggy payload can never surface a collect-payment or
 *  re-book button. */
export const SUPPORT_ACTIONS: SupportAction[] = [
  "claim", "note", "sync", "release",
  "record-refund", "issue-ticket", "reconcile-ticketing",
  "record-agency-refund",
];
export const SUPPORT_ACTION_LABELS: Record<SupportAction, string> = {
  claim: "Nhận việc",
  note: "Ghi chú",
  sync: "Đồng bộ với hãng",
  release: "Trả việc",
  "record-refund": "Ghi nhận hoàn tiền",
  "issue-ticket": "Xuất vé giả",
  "reconcile-ticketing": "Đối soát xuất vé",
  "record-agency-refund": "Ghi nhận hoàn agency",
};
/** Keep only the allowlisted support actions, in canonical order,
 *  de-duped. Anything else is dropped, never shown. */
export function allowedSupportActions(actions: string[] | undefined): SupportAction[] {
  const present = new Set(actions ?? []);
  return SUPPORT_ACTIONS.filter((a) => present.has(a));
}

/** Order statuses the support search accepts (OTA-042 ORDER_STATUSES). */
export const SUPPORT_STATUSES: { id: string; label: string }[] = [
  { id: "DRAFT", label: "Nháp (chưa gửi giữ chỗ)" },
  { id: "PENDING", label: "Đang giữ chỗ" },
  { id: "HELD", label: "Đã giữ chỗ" },
  { id: "UNKNOWN", label: "Chưa rõ kết quả giữ chỗ" },
  { id: "REJECTED", label: "Hãng từ chối" },
  { id: "SUPPORT_REVIEW", label: "Chờ hỗ trợ kiểm tra" },
  { id: "EXPIRED", label: "Hết hạn giữ" },
  { id: "PARTIAL", label: "Giữ một phần" },
  { id: "TICKETED", label: "Đã xuất vé" },
  { id: "AWAITING_PAYMENT", label: "Chờ thanh toán (chưa có PNR)" },
];
export function supportStatusLabel(status: string): string {
  return SUPPORT_STATUSES.find((s) => s.id === status)?.label ?? status;
}

export interface SupportFilters {
  /** Exact order code or PNR (case-insensitive on the API). */
  code: string;
  status: string; // "" = any
  assignee: "" | "me" | "unassigned";
  createdFrom: string; // YYYY-MM-DD or ""
  createdTo: string; // YYYY-MM-DD or ""
  /** OTA-060 operations queue; "" = every case. */
  queue: "" | SupportQueue;
}
/** Default queue: unassigned cases — the API requires ≥1 criterion, so
 *  the console never fires an unfiltered search. */
export const DEFAULT_SUPPORT_FILTERS: SupportFilters = {
  code: "", status: "", assignee: "unassigned", createdFrom: "", createdTo: "",
  queue: "",
};
/** OTA-060 queue tabs ("" = all cases, the two server queues). */
export const SUPPORT_QUEUES: { id: "" | SupportQueue; label: string }[] = [
  { id: "", label: "Tất cả ca" },
  { id: "paid-not-ticketed", label: "Đã thu chưa xuất" },
  { id: "discrepancy", label: "Chênh lệch" },
];
/** Client-side mirror of the API rules: ≥1 criterion, code ≤64 chars,
 *  queue is a fixed enum, createdFrom ≤ createdTo. Returns the
 *  Vietnamese error or null. */
export function validateSupportFilters(f: SupportFilters): string | null {
  const hasCriterion = Boolean(
    f.code.trim() || f.status || f.assignee || f.createdFrom || f.createdTo ||
    f.queue);
  if (!hasCriterion)
    return "Cần ít nhất một tiêu chí lọc (mã đơn/PNR, trạng thái, người phụ trách, hàng chờ vận hành hoặc khoảng ngày tạo).";
  if (f.code.trim().length > 64) return "Mã đơn/PNR quá dài (tối đa 64 ký tự).";
  if (f.queue && !SUPPORT_QUEUES.some((q) => q.id === f.queue))
    return "Hàng chờ vận hành không hợp lệ.";
  if (f.createdFrom && f.createdTo && f.createdFrom > f.createdTo)
    return "Ngày tạo từ không được sau ngày tạo đến.";
  return null;
}
/** Query string for GET /api/v1/support/orders — only the six criteria
 *  the API allows, empties omitted, code trimmed. */
export function buildSupportQuery(f: SupportFilters): string {
  const params = new URLSearchParams();
  if (f.code.trim()) params.set("code", f.code.trim());
  if (f.status) params.set("status", f.status);
  if (f.assignee) params.set("assignee", f.assignee);
  if (f.createdFrom) params.set("createdFrom", f.createdFrom);
  if (f.createdTo) params.set("createdTo", f.createdTo);
  if (f.queue) params.set("queue", f.queue);
  return params.toString();
}

function validTimeMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? null : ms;
}
/** #371: fully recorded refund (either channel — the server
 *  derivation reads payment.state "refunded", #355). The hold/pay
 *  deadlines are then history, not work: no queue urgency, no
 *  overdue badge, no deadline facts/timeline events. A partial
 *  refund keeps them — the remainder is still held. */
export function supportFullyRefunded(payment: {
  state?: string;
} | undefined): boolean {
  return payment?.state === "refunded";
}
/** The deadline that drives the queue: the earlier of payBy / holdUntil
 *  (whichever the API sent), or null when the case has no deadline
 *  (#371: or the recorded refund already covers everything). */
export function supportDeadline(
  order: Pick<SupportOrder, "payBy" | "holdUntil"> & {
    operations?: { payment?: { state?: string } };
  },
): { at: string; kind: "payBy" | "holdUntil" } | null {
  if (supportFullyRefunded(order.operations?.payment)) return null;
  const payByMs = validTimeMs(order.payBy);
  const holdMs = validTimeMs(order.holdUntil);
  if (payByMs === null && holdMs === null) return null;
  if (holdMs === null || (payByMs !== null && payByMs <= holdMs))
    return { at: order.payBy as string, kind: "payBy" };
  return { at: order.holdUntil as string, kind: "holdUntil" };
}
/** Queue order (OTA-047 acceptance): nearest deadline first, cases
 *  without a deadline last; ties break by oldest created, then code.
 *  Returns a new array — the API order is left untouched. */
export function sortSupportCasesByDeadline<T extends
  Pick<SupportOrder, "payBy" | "holdUntil" | "createdAt" | "orderCode"> & {
    operations?: { payment?: { state?: string } };
  }>(orders: T[]): T[] {
  return [...orders].sort((a, b) => {
    const da = supportDeadline(a);
    const db = supportDeadline(b);
    if (da && db) {
      const diff = new Date(da.at).getTime() - new Date(db.at).getTime();
      if (diff !== 0) return diff;
    } else if (da) return -1;
    else if (db) return 1;
    const created = a.createdAt.localeCompare(b.createdAt);
    return created !== 0 ? created : a.orderCode.localeCompare(b.orderCode);
  });
}
export type SupportDeadlineState = "overdue" | "soon" | "ok" | "none";
/** Urgency badge for a deadline: overdue, due within 2 hours, later,
 *  or no deadline at all. `nowMs` is injectable for tests. */
export function supportDeadlineState(
  order: Pick<SupportOrder, "payBy" | "holdUntil"> & {
    operations?: { payment?: { state?: string } };
  }, nowMs: number = Date.now(),
): SupportDeadlineState {
  const deadline = supportDeadline(order);
  if (!deadline) return "none";
  const diff = new Date(deadline.at).getTime() - nowMs;
  if (diff < 0) return "overdue";
  if (diff <= 2 * 3600_000) return "soon";
  return "ok";
}
/** "Lần kiểm tra cuối" (OTA-047 acceptance): when the order was last
 *  synced back from the provider, or null = never checked yet. */
export function supportLastCheckedAt(
  order: Pick<SupportOrder, "lastRetrievedAt">,
): string | null {
  return validTimeMs(order.lastRetrievedAt) === null ? null : order.lastRetrievedAt;
}

export interface SupportTimelineEvent { at: string; label: string; detail?: string }
/** Case timeline built ONLY from timestamps the API actually returns
 *  (created, escalated to support, last provider check, deadlines,
 *  staff notes) — no invented events. Oldest first. */
export function supportTimeline(detail: SupportOrderDetail): SupportTimelineEvent[] {
  const events: SupportTimelineEvent[] = [];
  const push = (at: string | null, label: string, detailText?: string) => {
    if (validTimeMs(at) !== null) events.push({ at: at as string, label, detail: detailText });
  };
  push(detail.createdAt, "Tạo đơn");
  // OTA-060: when the collected result was recorded (server fact).
  push(detail.operations?.payment.resultAt ?? null, "Đã ghi nhận thu tiền");
  push(detail.supportEscalatedAt, "Chuyển bộ phận hỗ trợ");
  push(supportLastCheckedAt(detail), "Kiểm tra cuối với hãng");
  // #371: fully refunded — deadlines are not timeline events.
  // #491: partial recorded refund — deadline labels reference-only.
  if (!supportFullyRefunded(detail.operations?.payment)) {
    push(detail.holdUntil,
      supportTotalLabel(detail.operations?.payment, "Hạn giữ chỗ"));
    if (detail.payBy && detail.payBy !== detail.holdUntil)
      push(detail.payBy, supportTotalLabel(detail.operations?.payment,
        supportPayByLabel(detail.operations?.payment)));
  }
  for (const note of detail.notes)
    push(note.createdAt, `Ghi chú của ${note.author}`, note.body);
  return events.sort((a, b) => a.at.localeCompare(b.at));
}

/** Note body rule mirrored from the API: 1..2000 chars after trim. */
export const SUPPORT_NOTE_MAX_CHARS = 2000;
export function validateSupportNote(body: string): string | null {
  const text = body.trim();
  if (!text) return "Vui lòng nhập nội dung ghi chú.";
  if (text.length > SUPPORT_NOTE_MAX_CHARS)
    return `Ghi chú tối đa ${SUPPORT_NOTE_MAX_CHARS} ký tự.`;
  return null;
}

/** OTA-060: Vietnamese labels for the server-derived operations
 *  state. Unknown values pass through unchanged (never hidden), the
 *  same rule as supportStatusLabel. */
const SUPPORT_PAYMENT_STATE_LABELS: Record<string, string> = {
  none: "Chưa thu tiền",
  open: "Đang chờ thanh toán",
  expired: "Phiên thanh toán đã hết hạn",
  failed: "Thanh toán thất bại",
  paid: "Đã thu tiền",
  "late-paid": "Thu tiền muộn (sau hết hạn)",
  "partially-refunded": "Đã ghi hoàn một phần",
  refunded: "Đã ghi hoàn đủ",
  // #171: agency/airline already took the QR money, hold not yet
  // confirmed — never "Chưa thu tiền" / "Đang chờ thanh toán".
  "provider-paid-not-held":
    "Đã thu qua hãng/agency — chưa xác nhận giữ chỗ",
};
export function supportPaymentStateLabel(state: string): string {
  return SUPPORT_PAYMENT_STATE_LABELS[state] ?? state;
}
/** #171: true when the money sits with the provider/agency (Airdata
 *  QR) rather than our gateway — cancel/refund is then the manual
 *  agency flow; there is no record-refund action for it and staff
 *  must not promise an automatic refund. Older API payloads without
 *  the field read as gateway-collected. */
export function supportProviderPaidAmountVnd(
  payment: { providerPaidAmountVnd?: number } | undefined,
): number {
  const value = payment?.providerPaidAmountVnd;
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value : 0;
}
/** #171: provider recorded the QR payment but no confirmed hold yet.
 *  paidAmountVnd/providerPaidAmountVnd are 0 because no amount is
 *  asserted — the console must never render that as "đã thu 0đ" or
 *  hide the manual-agency notice behind the amount gate. */
export function supportProviderPaidNotHeld(
  payment: { state?: string } | undefined,
): boolean {
  return payment?.state === "provider-paid-not-held";
}
/** #171: label for the payBy deadline in the support console. For
 *  provider-paid-not-held the customer already paid the provider QR,
 *  so the stored deadline (provider timeHold) is the limit to get
 *  the hold confirmed / re-checked, never a payment deadline staff
 *  should chase the customer for. The instant itself, the urgency
 *  badge and the queue sort are unchanged. */
export function supportPayByLabel(
  payment: { state?: string } | undefined,
): string {
  return supportProviderPaidNotHeld(payment)
    ? "Hạn xác nhận giữ chỗ" : "Hạn thanh toán";
}
/** #171: recorded manual agency refund summary from the detail view;
 *  tolerant of older payloads without the field. */
export function supportAgencyRefundSummary(
  payment: {
    agencyRefund?: {
      recordedRefundedVnd: number; remainingVnd: number;
      latestOutcome: string | null;
    };
  } | undefined,
): { recordedRefundedVnd: number; remainingVnd: number | null;
     latestOutcome: string | null } {
  const summary = payment?.agencyRefund;
  const recorded = summary?.recordedRefundedVnd;
  const remaining = summary?.remainingVnd;
  return {
    recordedRefundedVnd:
      typeof recorded === "number" && Number.isFinite(recorded) && recorded > 0
        ? recorded : 0,
    remainingVnd:
      typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0
        ? remaining : null,
    latestOutcome: summary?.latestOutcome ?? null,
  };
}
export const SUPPORT_PROVIDER_PAID_NOTICE =
  "Tiền do agency/provider giữ (khách đã trả qua QR phía hãng), không nằm ở cổng thanh toán của OTA. " +
  "Không có API hủy/hoàn: cần hủy/hoàn thì xử lý thủ công qua agency, không ghi hoàn gateway " +
  "và không hứa khách hoàn tự động; ghi lại mã đối chiếu đã làm sạch vào ghi chú ca.";
/** #367: support-console wording for agency-held money once a manual
 *  agency refund was recorded (#349/#355 derivation). A fully
 *  refunded case must not keep reading "agency đang giữ tiền" or
 *  inviting another manual cancel/refund; a partial refund still
 *  leaves a remainder with the agency. Gateway money (no provider
 *  amount) and provider-paid-not-held (no amount asserted) keep
 *  their prior wording. Null list suffix / notice = render nothing
 *  agency-specific. */
export interface SupportAgencyMoneyView {
  fullyRefunded: boolean;
  partiallyRefunded: boolean;
  /** Suffix for the case-list money line, or null for gateway money. */
  listSuffix: string | null;
  /** Detail fact label for the still-held / recordable amount. */
  heldLabel: string;
  /** Alert notice, or null when no agency money is involved. */
  notice: string | null;
  /** Agency money still held: provider-paid minus recorded refund. */
  agencyHeldAmountVnd: number;
}
export function supportAgencyMoneyView(payment: {
  state?: string;
  providerPaidAmountVnd?: number;
  refundedTotalVnd?: number;
  refundableVnd?: number;
} | undefined): SupportAgencyMoneyView {
  const providerPaid = supportProviderPaidAmountVnd(payment);
  const refunded = typeof payment?.refundedTotalVnd === "number" &&
    Number.isFinite(payment.refundedTotalVnd)
    ? Math.max(0, payment.refundedTotalVnd) : 0;
  const refundable = typeof payment?.refundableVnd === "number" &&
    Number.isFinite(payment.refundableVnd)
    ? Math.max(0, payment.refundableVnd) : null;
  const fullyRefunded = providerPaid > 0 && refunded >= providerPaid &&
    refundable === 0;
  const partiallyRefunded = providerPaid > 0 && refunded > 0 &&
    !fullyRefunded;
  // On the agency rail refundableVnd is exactly the remainder still
  // held (rails never mix, #355); fall back to provider minus refund.
  const agencyHeldAmountVnd = providerPaid > 0
    ? refundable ?? Math.max(0, providerPaid - refunded) : 0;
  if (fullyRefunded) {
    return {
      fullyRefunded, partiallyRefunded, agencyHeldAmountVnd,
      listSuffix: " · agency đã hoàn thủ công đủ",
      heldLabel: "Agency còn giữ (đã hoàn đủ)",
      notice: "Agency đã ghi nhận hoàn thủ công đủ cho ca này — agency " +
        "không còn giữ tiền của đơn và không xử lý hủy/hoàn lại. " +
        "Không ghi hoàn gateway, không thu lại tiền và không hướng " +
        "dẫn khách dựa vào đơn/vé này để làm thủ tục bay.",
    };
  }
  if (partiallyRefunded) {
    return {
      fullyRefunded, partiallyRefunded, agencyHeldAmountVnd,
      listSuffix: " · agency còn giữ phần còn lại (hoàn thủ công)",
      heldLabel: "Agency còn giữ phần còn lại (hoàn thủ công)",
      // #431: the partial branch must carry the same customer guard
      // as the fully-refunded notice above and every customer
      // surface (#413/#421/#427/#429) — staff reading this notice
      // must not tell the traveller to fly on the old order/ticket
      // or rebook while the remainder is still being settled.
      notice: "Agency đã ghi nhận hoàn thủ công một phần; phần còn lại " +
        "vẫn do agency/provider giữ, không nằm ở cổng thanh toán của OTA. " +
        "Không có API hủy/hoàn: phần còn lại xử lý thủ công qua agency, " +
        "không ghi hoàn gateway và không hứa khách hoàn tự động; ghi lại " +
        "mã đối chiếu đã làm sạch vào ghi chú ca. Không thu lại tiền và " +
        "chưa hướng dẫn khách dựa vào đơn/vé này để làm thủ tục bay " +
        "hoặc đặt lại cho tới khi phần còn lại được xác nhận.",
    };
  }
  if (providerPaid > 0 || supportProviderPaidNotHeld(payment)) {
    return {
      fullyRefunded, partiallyRefunded, agencyHeldAmountVnd,
      listSuffix: providerPaid > 0
        ? " · agency giữ tiền (hoàn thủ công)" : null,
      heldLabel: "Agency đang giữ (hoàn thủ công)",
      notice: SUPPORT_PROVIDER_PAID_NOTICE,
    };
  }
  // #443: gateway-rail recorded refund — the agency branches above
  // carry a customer guard (#367/#431) but gateway money returned
  // notice=null, so staff saw no warning against guiding the
  // traveller onto the old order/ticket or a rebook while the
  // remainder is unsettled (customer surfaces #409/#437/#441).
  // Never claim the agency holds gateway money; recorded is not
  // banked, so no amount/timing promise. Unknown refundableVnd
  // (older payload) keeps the prior null notice.
  if (refunded > 0 && refundable !== null) {
    return {
      fullyRefunded, partiallyRefunded, agencyHeldAmountVnd,
      listSuffix: null,
      heldLabel: "Còn có thể ghi hoàn",
      notice: refundable === 0
        ? "Đơn này đã được ghi nhận hoàn đủ qua cổng thanh toán. " +
          "Không thu lại tiền và không hướng dẫn khách dựa vào " +
          "đơn/vé này để làm thủ tục bay; nếu vẫn cần đi, khách " +
          "có thể đặt chuyến mới. Thời điểm tiền về tài khoản " +
          "phụ thuộc ngân hàng/cổng thanh toán xử lý."
        : "Một phần tiền của đơn này đã được ghi nhận hoàn qua " +
          "cổng thanh toán; phần còn lại bộ phận hỗ trợ đang xử " +
          "lý, không cam kết trước số tiền/thời gian hoàn. Không " +
          "thu lại tiền và chưa hướng dẫn khách dựa vào đơn/vé " +
          "này để làm thủ tục bay hoặc đặt lại cho tới khi phần " +
          "còn lại được xác nhận.",
    };
  }
  return {
    fullyRefunded, partiallyRefunded, agencyHeldAmountVnd,
    listSuffix: null,
    heldLabel: "Còn có thể ghi hoàn",
    notice: null,
  };
}
const SUPPORT_TICKETING_STATE_LABELS: Record<string, string> = {
  "not-started": "Chưa xuất vé",
  issuing: "Đang xuất vé",
  unknown: "Xuất vé chưa rõ kết quả",
  failed: "Xuất vé thất bại (chưa xuất)",
  ticketed: "Đã xuất vé",
};
export function supportTicketingStateLabel(state: string): string {
  return SUPPORT_TICKETING_STATE_LABELS[state] ?? state;
}
const SUPPORT_DISCREPANCY_LABELS: Record<string, string> = {
  LATE_PAID: "Thu tiền muộn cần xử lý",
  PARTIAL_REFUND: "Hoàn một phần, còn tiền đang giữ",
  PRICE_MISMATCH: "Giá hãng xác nhận chênh lệch",
  SCHEDULE_CHANGED: "Giờ bay đã thay đổi",
  PAYMENT_BLOCKED: "Đang chặn thanh toán (giữ một phần)",
  TICKETING_UNKNOWN: "Xuất vé chưa rõ kết quả — đối soát trước",
  TICKETING_FAILED: "Xuất vé thất bại, tiền vẫn đang giữ",
  PAID_NOT_TICKETABLE: "Đã thu nhưng chưa đủ điều kiện xuất vé",
  DUPLICATE_PAYMENT: "Thu tiền trùng nhiều giao dịch",
  REFUNDED_AFTER_TICKETING: "Đã ghi hoàn đủ nhưng vé đã xuất",
  AWAITING_PAYMENT_EXPIRED:
    "Chờ thanh toán QR đã quá hạn hãng — kiểm tra lại với hãng",
  PROVIDER_PAID_NOT_HELD:
    "Hãng/agency đã thu tiền nhưng chưa giữ chỗ — kiểm tra lại, không thu lại",
};
export function supportDiscrepancyReasonLabel(reason: string): string {
  return SUPPORT_DISCREPANCY_LABELS[reason] ?? reason;
}

/** OTA-060 refund-evidence form (OTA-055 recording). Staff type the
 *  amount as plain digits; the server caps the cumulative total at
 *  the paid amount, the FE mirrors that cap against refundableVnd so
 *  an over-cap entry is caught before sending. evidenceRef is an
 *  opaque evidence code (same charset the API enforces) — it must
 *  never carry customer PII. */
export const SUPPORT_REFUND_REASONS: { id: SupportRefundReason; label: string }[] = [
  { id: "LATE_PAYMENT", label: "Thu tiền muộn" },
  { id: "CUSTOMER_REQUEST", label: "Khách yêu cầu" },
  { id: "DUPLICATE_PAYMENT", label: "Thu trùng" },
  { id: "SERVICE_FAILURE", label: "Không cung cấp được dịch vụ" },
  { id: "OTHER", label: "Lý do khác" },
];
export interface SupportRefundForm {
  amountVnd: string;
  reason: string;
  evidenceRef: string;
}
export const EMPTY_SUPPORT_REFUND_FORM: SupportRefundForm = {
  amountVnd: "", reason: "CUSTOMER_REQUEST", evidenceRef: "",
};
/** Parsed positive integer VND, or null when the text is not plain
 *  digits (separators/signs/decimals are rejected, never guessed). */
export function parseSupportRefundAmount(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
export function validateSupportRefund(
  form: SupportRefundForm, refundableVnd: number,
): string | null {
  const amount = parseSupportRefundAmount(form.amountVnd);
  if (amount === null)
    return "Số tiền hoàn phải là số nguyên dương (chỉ nhập chữ số, ví dụ 500000).";
  if (amount > refundableVnd)
    return "Số tiền hoàn vượt quá số tiền còn có thể ghi hoàn của giao dịch này.";
  if (!SUPPORT_REFUND_REASONS.some((r) => r.id === form.reason))
    return "Vui lòng chọn lý do hoàn.";
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(form.evidenceRef.trim()))
    return "Mã bằng chứng phải dài 1..128 ký tự an toàn (chữ, số, . _ : / -), không chứa thông tin cá nhân của khách.";
  return null;
}

/** #171: manual agency refund outcome form. The agency holds the
 *  money (Airdata QR) and there is no cancel/refund API — staff only
 *  record what the agency reported; nothing here moves money. The
 *  amount is capped at the agency-held sum, mirroring the API. */
export const AGENCY_REFUND_OUTCOMES: { id: AgencyRefundOutcome; label: string }[] = [
  { id: "REQUESTED", label: "Đã gửi yêu cầu tới agency" },
  { id: "APPROVED", label: "Agency đã duyệt hoàn" },
  { id: "REFUNDED", label: "Agency đã hoàn cho khách" },
  { id: "REJECTED", label: "Agency từ chối hoàn" },
];
export interface AgencyRefundForm {
  outcome: string;
  amountVnd: string;
  evidenceRef: string;
}
export const EMPTY_AGENCY_REFUND_FORM: AgencyRefundForm = {
  outcome: "REQUESTED", amountVnd: "", evidenceRef: "",
};
export function validateAgencyRefund(
  form: AgencyRefundForm, agencyHeldVnd: number,
  recordedRefundedVnd = 0,
): string | null {
  if (!AGENCY_REFUND_OUTCOMES.some((o) => o.id === form.outcome))
    return "Vui lòng chọn kết quả xử lý của agency.";
  const amount = parseSupportRefundAmount(form.amountVnd);
  if (amount === null)
    return "Số tiền ghi nhận phải là số nguyên dương (chỉ nhập chữ số, ví dụ 500000).";
  if (amount > agencyHeldVnd)
    return "Số tiền ghi nhận vượt quá số tiền agency/provider đang giữ của đơn này.";
  // REFUNDED records accumulate server-side; mirror that cap here so
  // staff see the remaining sum instead of a late API rejection.
  if (form.outcome === "REFUNDED" &&
      recordedRefundedVnd + amount > agencyHeldVnd)
    return "Tổng số tiền đã ghi nhận hoàn (REFUNDED) vượt quá số tiền " +
      "agency/provider đang giữ của đơn này.";
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(form.evidenceRef.trim()))
    return "Mã bằng chứng phải dài 1..128 ký tự an toàn (chữ, số, . _ : / -), không chứa thông tin cá nhân của khách.";
  return null;
}

/**
 * OTA-060: Idempotency-Key keeper for deliberate staff writes.
 * Retrying the SAME form content (double-tap, network retry after an
 * unclear failure) reuses the key, so the server replays instead of
 * double-recording; editing the content mints a fresh key; clear()
 * after success makes the next deliberate identical action a new
 * recording, not a replay. Keys live only in component memory.
 */
export class SupportIdempotencyKeeper {
  private entry: { fingerprint: string; key: string } | null = null;
  constructor(
    private readonly generate: () => string = () =>
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `key-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`,
  ) {}
  keyFor(fingerprint: string): string {
    if (this.entry?.fingerprint !== fingerprint) {
      this.entry = { fingerprint, key: this.generate() };
    }
    return this.entry.key;
  }
  clear(): void {
    this.entry = null;
  }
}
export function supportRefundFingerprint(
  orderId: string, paymentTransactionId: string,
  amountVnd: number, reason: string, evidenceRef: string,
): string {
  return ["refund", orderId, paymentTransactionId, amountVnd, reason,
    evidenceRef.trim()].join("|");
}
export function supportTicketingFingerprint(
  orderId: string, paymentTransactionId: string,
): string {
  return ["issue-ticket", orderId, paymentTransactionId].join("|");
}

/** Map a support API failure to clear Vietnamese copy. The staff token
 *  is never part of any message; unknown failures use the caller's
 *  generic fallback rather than raw server text. */
export function supportErrorMessage(
  status: number, code: string | undefined, fallback: string,
): string {
  if (status === 401 || code === "SUPPORT_UNAUTHORIZED")
    return "Mã xác thực nhân viên chưa đúng hoặc đã bị thu hồi. Vui lòng đăng nhập lại bằng mã được cấp.";
  if (status === 403 || code === "SUPPORT_FORBIDDEN")
    return "Ca này đang do nhân viên khác phụ trách. Chỉ người phụ trách hoặc trưởng ca mới ghi chú/đồng bộ/trả việc/ghi hoàn/xuất vé được.";
  if (code === "TICKETING_ALREADY_INITIATED")
    return "Đơn này đã có lượt xuất vé đang xử lý hoặc đã xuất. Không khởi tạo lượt thứ hai — hãy đối soát lượt hiện tại trước.";
  if (code === "IDEMPOTENCY_CONFLICT")
    return "Yêu cầu này trùng mã chống gửi lặp với nội dung khác. Vui lòng tải lại chi tiết ca rồi thử lại.";
  if (status === 409 || code === "SUPPORT_CASE_CLAIMED")
    return "Ca này vừa được nhân viên khác nhận. Vui lòng tải lại danh sách để xem người phụ trách hiện tại.";
  if (status === 503 || code === "SUPPORT_NOT_CONFIGURED")
    return "Bàn hỗ trợ nội bộ chưa được cấu hình trên máy chủ (thiếu SUPPORT_STAFF). Liên hệ quản trị hệ thống.";
  if (code === "PAYMENT_REFUND_EXCEEDS_PAID")
    return "Tổng số tiền ghi hoàn vượt quá số tiền đã thu của giao dịch. Vui lòng kiểm tra lại số tiền.";
  if (code === "PAYMENT_REFUND_NOT_ALLOWED")
    return "Giao dịch này không ghi hoàn được (chưa thu, đã hoàn đủ, hoặc vé đã xuất). Vui lòng tải lại chi tiết ca.";
  if (code === "TICKETING_NOT_ALLOWED" || code === "TICKETING_PAYMENT_NOT_PAID")
    return "Đơn chưa đủ điều kiện xuất vé (giữ chỗ/chặn thanh toán/hạn giữ/giao dịch đã thu). Vui lòng tải lại chi tiết ca.";
  if (status === 422)
    return "Đơn chưa gửi yêu cầu giữ chỗ nên chưa đồng bộ với hãng được.";
  if (status === 404)
    return "Không tìm thấy đơn này, hoặc thao tác chưa được bật trên máy chủ. Vui lòng tải lại danh sách/chi tiết ca.";
  if (status === 400)
    return "Tiêu chí lọc hoặc nội dung gửi lên chưa hợp lệ. Vui lòng kiểm tra lại.";
  if (status === 0)
    return "Không kết nối được tới máy chủ. Vui lòng kiểm tra mạng và thử lại.";
  return fallback;
}

/** OTA-013 (#14): customer copy that keeps three states apart —
 *  held (chưa thu tiền, chưa có vé) vs paid (đã thu, chờ xuất vé)
 *  vs ticketed (đã có vé). The held banner and the checkout review
 *  both carry this notice verbatim so a hold code / PNR can never
 *  be misread as a ticket. Wording is pending PO/operations
 *  approval — see docs/content-approval.md. */
export const HELD_NOT_PAID_NOT_TICKETED_NOTICE =
  "Đã giữ chỗ chưa phải đã có vé: đơn chưa được thu tiền và vé " +
  "chưa được xuất. Vé chỉ có sau khi thanh toán thành công trước " +
  "hạn giữ và hãng xuất vé.";
export const CHECKOUT_HOLD_NOTICE =
  "Giữ chỗ ở bước này chưa thu tiền và chưa phải có vé. Hạn giữ " +
  "chỗ / thanh toán chỉ có sau khi hãng xác nhận và sẽ hiện trên " +
  "màn hình đơn; quá hạn đó chỗ không còn được giữ.";

/** OTA-013: how the service fee reads next to a total, per
 *  SystemConfig.serviceFeeDisplay. "separate" itemises the fee
 *  inside the total; "included" must still say the total already
 *  contains it, otherwise the traveller cannot tell whether the
 *  fee is extra. No fee (0 / unknown) reads as no note at all. */
export type ServiceFeeNote = "separate" | "included" | null;
export function serviceFeeNote(
  display: "separate" | "included",
  feeVnd: number | null | undefined,
): ServiceFeeNote {
  if (typeof feeVnd !== "number" || !Number.isFinite(feeVnd) || feeVnd <= 0) return null;
  return display;
}

/** OTA-048 (docs/accessibility.md): every order state the traveller can
 *  land on — including an unrecognised status and a HELD order whose
 *  payment is blocked (OTA-043/044) — carries a non-empty next step, so
 *  no screen is ever a dead end and the order code stays the reference
 *  for support. `apiNextStep` (BE wording) wins when present; the FE
 *  fallback only fills the gap, it never invents a payment/hold action:
 *  states that must not be re-booked or paid say so explicitly. */
export interface OrderStatusGuidance {
  /** Short Vietnamese status label for headings / live announcements. */
  label: string;
  /** What the traveller should do next — never empty. */
  nextStep: string;
  /** True when placing a second booking could duplicate the hold. */
  doNotRebook: boolean;
  /** True only for a fully confirmed, unblocked HELD order. */
  mayPay: boolean;
}
export function orderStatusGuidance(order: {
  status: string;
  holdCode?: string | null;
  pnr?: string | null;
  bookedTotalPriceVnd?: number | null;
  paymentBlocked?: boolean;
  scheduleChanged?: boolean;
  priceMismatch?: boolean;
  providerPaymentStatus?: string | null;
  /** #329: server confirmation summary (gateway-recorded money). */
  confirmation?: {
    stage?: string;
    /** #349 recorded manual agency refund total, when any. */
    agencyRefundedTotalVnd?: number;
  } | null;
  nextStep?: string | null;
  /** OTA-046 lookup view has no holdCode field; the caller states
   *  whether provider confirmation is complete (PNR + booked total)
   *  so a fully held order is not mislabelled partial there. */
  confirmationComplete?: boolean;
}): OrderStatusGuidance {
  const tracking = orderTrackingView(
    order.confirmationComplete && order.status === "HELD"
      ? { ...order, holdCode: order.holdCode ?? "confirmed" }
      : order);
  const fallback: Record<OrderTrackingCategory, { label: string; nextStep: string }> = {
    held: {
      label: "Đã giữ chỗ thành công",
      nextStep: "Đơn mới ở bước giữ chỗ — chưa thu tiền và chưa có vé. Vui lòng thanh toán trước hạn giữ để xuất vé, và giữ lại mã đơn để tra cứu khi cần.",
    },
    partial: {
      label: "Đã giữ chỗ một phần — đang chờ xác nhận đầy đủ",
      nextStep: "Vui lòng không đặt lại và chưa thanh toán. Bấm “Tải lại trạng thái” để kiểm tra lại, hoặc liên hệ hỗ trợ và cung cấp mã đơn.",
    },
    processing: {
      label: "Đang xử lý giữ chỗ",
      nextStep: "Vui lòng chờ trong giây lát — trạng thái sẽ tự cập nhật, vui lòng không đặt lại; tải lại trang cũng không gửi thêm yêu cầu nào.",
    },
    "not-sent": {
      label: "Đơn chưa gửi yêu cầu giữ chỗ",
      nextStep: "Chưa có yêu cầu giữ chỗ nào được gửi và chưa phát sinh thanh toán. Bạn có thể tìm chuyến và đặt lại từ đầu; giữ lại mã đơn nếu cần hỗ trợ đối chiếu.",
    },
    unknown: {
      label: "Đang kiểm tra đặt chỗ",
      nextStep: "Vui lòng không đặt lại và chưa thanh toán. Hệ thống đang đối soát với hãng; bấm “Tải lại trạng thái” sau ít phút hoặc liên hệ hỗ trợ kèm mã đơn.",
    },
    ticketed: {
      label: "Đã xuất vé thành công",
      nextStep: "Vé đã được xuất. Vui lòng giữ lại mã đơn để tra cứu khi cần và không đặt lại chuyến này.",
    },
    expired: {
      label: "Hạn giữ chỗ đã hết",
      nextStep: "Hạn giữ chỗ / thanh toán đã hết nên chỗ không còn được giữ và chưa có vé cho đơn này. Vui lòng tìm chuyến và đặt lại; nếu bạn đã thanh toán, đừng thanh toán lại — liên hệ hỗ trợ kèm mã đơn để đối soát.",
    },
    "awaiting-payment": {
      label: "Đang chờ thanh toán — chưa có mã đặt chỗ",
      nextStep: "Hãng đã nhận yêu cầu đặt vé và đang chờ thanh toán — chưa có mã đặt chỗ (PNR), chưa giữ chỗ và chưa có vé. Vui lòng không đặt lại; bộ phận hỗ trợ sẽ liên hệ về bước thanh toán.",
    },
    failed: {
      label: "Giữ chỗ không thành công",
      nextStep: "Hãng đã từ chối giữ chỗ và chưa có khoản thanh toán nào phát sinh. Vui lòng chọn chuyến khác; giữ lại mã đơn nếu cần hỗ trợ đối chiếu.",
    },
  };
  const base = fallback[tracking.category];
  // #359: a recorded refund outranks provider-paid and the
  // ticketed fallback — a fully agency-refunded order must not
  // read "đang chờ xuất vé" / "đã xuất vé thành công" or invite a
  // second manual cancel/refund request (mirrors API nextStep).
  const refundBanner = recordedRefundBanner(order);
  if (refundBanner) {
    return {
      label: refundBanner.label,
      nextStep: refundBanner.notice,
      // #397: full refund may book a new trip (mirrors API #395);
      // a partial refund keeps the guard while support owns rest.
      doNotRebook: order.confirmation?.stage !== "refunded",
      mayPay: false,
    };
  }
  // #171: provider-paid but hold unconfirmed outranks every stale
  // "chưa thanh toán / chờ thanh toán" wording and any API nextStep —
  // the customer must never be told to pay (again) or re-book.
  if (isProviderPaidNotHeld(order)) {
    return {
      label: "Đã ghi nhận thanh toán — đang chờ hãng xác nhận giữ chỗ",
      nextStep: PROVIDER_PAID_NOT_HELD_NOTICE,
      doNotRebook: true,
      mayPay: false,
    };
  }
  // #171: provider-paid HELD outranks any stale "chưa thu tiền"
  // nextStep — the customer must never be told to pay again.
  if (tracking.category === "held" && isProviderPaid(order)) {
    return {
      label: "Đã ghi nhận thanh toán — đang chờ xuất vé",
      nextStep: PROVIDER_PAID_NOT_TICKETED_NOTICE,
      doNotRebook: true,
      mayPay: false,
    };
  }
  // #329: gateway-recorded money outranks the stale "chưa thu
  // tiền" held wording and any API nextStep, exactly like the
  // provider-paid branches above. Ticketed keeps its own guidance
  // (recordedPaymentStage excludes it).
  const recordedStage = recordedPaymentStage(order);
  if (recordedStage) {
    const supportOwned = recordedStage !== "payment-received" &&
      recordedStage !== "ticketing";
    return {
      label: supportOwned
        ? "Đã ghi nhận thanh toán — đang chờ hỗ trợ đối soát"
        : "Đã ghi nhận thanh toán — đang chờ xuất vé",
      nextStep: supportOwned
        ? RECORDED_PAYMENT_SUPPORT_NOTICE
        : RECORDED_PAYMENT_NOT_TICKETED_NOTICE,
      doNotRebook: true,
      mayPay: false,
    };
  }
  const apiNextStep = order.nextStep?.trim();
  return {
    label: base.label,
    nextStep: apiNextStep ? apiNextStep : base.nextStep,
    doNotRebook: tracking.doNotRebook,
    mayPay: tracking.showPayment,
  };
}

/** OTA-058 (#59): customer payment screen decisions (docs/
 *  payment-screen.md). Pure so every state is testable without a
 *  DOM. Hard rules baked in here:
 *  - Only a server-reported PAID may ever read as paid. A gateway
 *    return URL (?payment=success) is a hint to poll the server,
 *    never a result (parsePaymentReturnHint).
 *  - The SystemConfig payment flag gates OPENING a session; it
 *    never hides a result the server already recorded (PAID /
 *    LATE_PAID / REFUNDED / a live OPEN session stay visible).
 *  - Blocked orders (OTA-043/044) and non-payable orders never get
 *    a pay action, whatever the transaction history says — except
 *    a recorded PAID/LATE_PAID/REFUNDED, which support must see. */
export type PaymentScreenState =
  | "disabled-flag-off" // flag off: demo note, no POST, no session
  | "ready" // payable, no transaction yet: may open a session
  | "open-countdown" // OPEN session live: amount + countdown + link
  | "expired" // session expired: may open a fresh one
  | "waiting-reconciliation" // customer says paid / return hint: poll server
  | "paid" // server recorded PAID: chờ xuất vé
  | "failed-retry" // server recorded FAILED: may open a new session
  | "late-refunded-support" // LATE_PAID / REFUNDED: support owns it
  | "blocked"; // payment blocked / order not payable

export interface PaymentScreenInput {
  /** SystemConfig.featureFlags.payment as advertised by the API. */
  paymentFlagEnabled: boolean;
  /** orderTrackingView(order).showPayment — fully confirmed HELD. */
  payable: boolean;
  paymentBlocked?: boolean;
  scheduleChanged?: boolean;
  priceMismatch?: boolean;
  /** Latest server status; null/undefined = none opened / not read. */
  paymentStatus?: PaymentStatusSummary | PaymentStatusResponse | null;
  /** Customer pressed "Tôi đã thanh toán" or arrived via a gateway
   *  return hint: we are polling the server for the real result. */
  waitingReconciliation?: boolean;
  /** Server-clock now (api.serverNowMs) for the expiry decision. */
  nowMs: number;
}

export function paymentScreenState(input: PaymentScreenInput): PaymentScreenState {
  const status = input.paymentStatus?.status ?? null;
  // Recorded results first: they stay true whatever the flag or a
  // later block says, and only the server can produce them.
  if (status === "PAID") return "paid";
  if (status === "LATE_PAID" || status === "REFUNDED") return "late-refunded-support";
  const blocked = !input.payable || Boolean(
    input.paymentBlocked || input.scheduleChanged || input.priceMismatch,
  );
  if (blocked) return "blocked";
  const waiting = Boolean(input.waitingReconciliation);
  switch (status) {
    case "OPEN": {
      const expiresAt = input.paymentStatus?.expiresAt;
      const expired = !expiresAt || new Date(expiresAt).getTime() <= input.nowMs;
      if (expired) return input.paymentFlagEnabled ? "expired" : "disabled-flag-off";
      return waiting ? "waiting-reconciliation" : "open-countdown";
    }
    case "EXPIRED":
      return input.paymentFlagEnabled ? "expired" : "disabled-flag-off";
    case "FAILED":
      return input.paymentFlagEnabled ? "failed-retry" : "disabled-flag-off";
    case null:
      // A return hint with no transaction on record still waits for
      // the server read — it must never read as success (or as a
      // fresh payable session) on the URL's word alone.
      if (waiting) return "waiting-reconciliation";
      return input.paymentFlagEnabled ? "ready" : "disabled-flag-off";
    default:
      // Unrecognised status: safest reading is blocked, never payable.
      return "blocked";
  }
}

/** Vietnamese label for a server payment status (lookup + order
 *  screens). Unknown values echo back rather than inventing copy. */
export function paymentStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case "OPEN": return "Đang chờ thanh toán";
    case "EXPIRED": return "Phiên thanh toán đã hết hạn";
    case "PAID": return "Đã ghi nhận thanh toán";
    case "FAILED": return "Thanh toán không thành công";
    case "LATE_PAID": return "Thanh toán đến muộn — đang chờ hỗ trợ đối soát";
    case "REFUNDED": return "Đã ghi nhận hoàn tiền";
    default: return status ?? "Chưa mở phiên thanh toán";
  }
}

/** OTA-058: does this hash/search carry a gateway-return hint?
 *  Accepts a full hash ("#/don-hang/<id>?payment=success"), a bare
 *  query ("?payment=failed") or a search string. ANY payment* value
 *  (success, failed, cancel, …) is only a hint to ask the server —
 *  this function deliberately returns a boolean, never a result,
 *  so no caller can turn "?payment=success" into "paid". */
export function parsePaymentReturnHint(hashOrSearch: string): boolean {
  const qIndex = hashOrSearch.indexOf("?");
  if (qIndex < 0) return false;
  const params = new URLSearchParams(hashOrSearch.slice(qIndex + 1));
  for (const key of params.keys()) {
    if (/^payment/i.test(key)) return true;
  }
  return false;
}

/** OTA-058: order id from the SPA hash, tolerating a gateway-return
 *  query after the id ("#/don-hang/<id>?payment=success"). The query
 *  is stripped, never interpreted — see parsePaymentReturnHint. */
export function parseOrderIdFromHash(hash: string): string | null {
  const m = hash.match(/^#\/don-hang\/([^/?&#]+)/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

/** OTA-008: the SPA hash-route convention in one pure parser.
 *  - "" / "#" / "#/"            -> search (also where Back lands)
 *  - "#/don-hang/<id>[?hint]"   -> order (query is a hint only, OTA-058)
 *  - "#/don-hang[/][?hint]"     -> order with empty id (#170 slice 20
 *    QA #191: a truncated order link shows "Thiếu mã đơn", not 404)
 *  - "#/tra-cuu" / "#/ho-tro"   -> lookup / support (no query: a query
 *    there could only carry a token, which must never ride the URL)
 *  - "#noi-dung"                -> in-page anchor (skip link), not a route
 *  - anything else              -> unknown (show not-found, never keep
 *    rendering the previous screen under a foreign hash) */
export type HashRoute =
  | { kind: "search" }
  | { kind: "order"; orderId: string }
  | { kind: "lookup" }
  | { kind: "support" }
  | { kind: "anchor" }
  | { kind: "unknown" };

export function parseHashRoute(hash: string): HashRoute {
  if (hash === "" || hash === "#" || hash === "#/") return { kind: "search" };
  if (hash === "#noi-dung") return { kind: "anchor" };
  if (hash === "#/tra-cuu" || hash === "#/tra-cuu/") return { kind: "lookup" };
  if (hash === "#/ho-tro" || hash === "#/ho-tro/") return { kind: "support" };
  // #170 slice 20 QA #191: order route without an id (truncated link)
  // still belongs to the order screen, which explains the missing id;
  // only the exact empty shape qualifies, malformed stays unknown.
  if (/^#\/don-hang\/?(\?[^#]*)?$/.test(hash)) return { kind: "order", orderId: "" };
  const orderId = parseOrderIdFromHash(hash);
  // parseOrderIdFromHash tolerates a trailing query but also a trailing
  // path segment ("#/don-hang/<id>/extra"); only the exact shape (id
  // plus optional query) is a route this app ever generates.
  if (orderId && /^#\/don-hang\/[^/?&#]+(\?[^#]*)?$/.test(hash)) {
    return { kind: "order", orderId };
  }
  return { kind: "unknown" };
}

/** OTA-058: may the UI link to this gateway redirect? Only https,
 *  no embedded credentials, and never a `.invalid` host (the fake
 *  gateway of OTA-053 — linking there would strand the customer on
 *  a name that cannot resolve; the UI explains it is a demo fake
 *  instead). Anything unparsable is refused. */
export function validateGatewayRedirect(url: string | null | undefined): boolean {
  if (!url || url !== url.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (host === "invalid" || host.endsWith(".invalid")) return false;
  return host.length > 0;
}

/** True for the OTA-053 fake gateway host — the UI says "cổng giả
 *  demo" instead of navigating. */
export function isFakeGatewayRedirect(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "invalid" || host.endsWith(".invalid");
  } catch {
    return false;
  }
}

/** Whole seconds left in a payment session on the SERVER clock
 *  (pass api.serverNowMs()); never negative, NaN-safe. */
export function paymentCountdownSeconds(
  expiresAt: string | null | undefined, serverNowMsValue: number,
): number {
  if (!expiresAt) return 0;
  return secondsUntil(expiresAt, serverNowMsValue);
}

/** OTA-059 (#60): confirmation screen decisions (docs/
 *  confirmation-screen.md). The stage comes from the SERVER
 *  (OrderConfirmationSummary) — these pure helpers only word it.
 *  Four states must never blur: money received (payment-received),
 *  ticketing in progress (ticketing), ticketed with documents per
 *  leg x passenger, and refund in progress (refund-processing /
 *  refunded). A recorded refund is not proof money reached the
 *  bank (OTA-055 recordedOnly), so refund copy says "đang xử lý",
 *  never "đã về tài khoản". No public link is ever produced here:
 *  documents arrive via the registered contact channel (OTA-057). */
export interface ConfirmationStep {
  id: "held" | "paid" | "ticketing" | "ticketed" | "refund";
  label: string;
  state: "done" | "current" | "todo" | "attention";
}
export interface ConfirmationView {
  stage: OrderConfirmationStage;
  /** Short status label — the only text put in an aria-live region. */
  label: string;
  /** One plain sentence: what happened + what happens next. */
  detail: string;
  steps: ConfirmationStep[];
  /** Re-read the order (GET only) while the stage can still move
   *  on its own: ticketing, refund recording, late-payment review,
   *  or paid-but-not-yet-ticketing. Terminal stages never poll. */
  shouldPoll: boolean;
  /** Show the panel at all (awaiting-payment is the payment box's
   *  job; a missing summary from an older payload hides it too). */
  visible: boolean;
}

const CONFIRMATION_COPY: Record<OrderConfirmationStage, { label: string; detail: string }> = {
  "awaiting-payment": {
    label: "Chờ thanh toán",
    detail: "Chưa ghi nhận khoản thanh toán nào cho đơn này.",
  },
  "payment-received": {
    label: "Đã nhận tiền — chờ xuất vé",
    detail: "Máy chủ đã ghi nhận thanh toán. Vé chưa được xuất; " +
      "chúng tôi sẽ xuất vé và gửi chứng từ qua kênh liên hệ đã đăng ký. " +
      "Vui lòng không thanh toán lại cho đơn này.",
  },
  ticketing: {
    label: "Đang xuất vé",
    detail: "Tiền đã về và vé đang được xuất. Chứng từ chỉ được xác nhận " +
      "khi đủ cho từng khách trên từng chặng — vui lòng không đặt lại " +
      "và không thanh toán lại.",
  },
  ticketed: {
    label: "Đã có vé",
    detail: "Vé đã xuất và chứng từ đã đủ cho từng khách trên từng chặng. " +
      "Chứng từ hành trình được gửi qua kênh liên hệ đã đăng ký; " +
      "màn hình này không tạo liên kết công khai.",
  },
  "refund-processing": {
    label: "Đang xử lý hoàn tiền",
    detail: "Một phần tiền đã được ghi nhận hoàn và đang được xử lý. " +
      "Thời điểm tiền về tài khoản phụ thuộc ngân hàng/cổng thanh toán — " +
      "vui lòng không thanh toán lại cho đơn này.",
  },
  refunded: {
    label: "Đã ghi nhận hoàn toàn bộ",
    detail: "Toàn bộ số tiền đã thanh toán đã được ghi nhận hoàn. " +
      "Thời điểm tiền về tài khoản phụ thuộc ngân hàng/cổng thanh toán.",
  },
  "late-payment-support": {
    label: "Thanh toán đến muộn — đang đối soát",
    detail: "Khoản thanh toán đến sau khi phiên hết hạn nên bộ phận hỗ trợ " +
      "đang đối soát trước khi xuất vé hoặc hoàn tiền. " +
      "Vui lòng không thanh toán lại cho đơn này.",
  },
};

export function confirmationView(
  confirmation: OrderConfirmationSummary | null | undefined,
  /** #381: the order's own status, when the caller has it. The
   *  confirmation stage alone cannot say whether a hold ever
   *  happened — a provider-QR order paid but never held, then
   *  refunded manually through the agency (#349), still read
   *  "✓ Giữ chỗ". Absent (older payloads) keeps the prior reading. */
  orderStatus?: string | null,
): ConfirmationView | null {
  if (!confirmation) return null;
  const stage = confirmation.stage;
  // #349: a recorded manual agency refund never travelled through
  // our bank/gateway — wording must not claim it did.
  const agencyRefund = (confirmation.agencyRefundedTotalVnd ?? 0) > 0;
  const copy = agencyRefund && stage === "refunded" ? {
    label: "Đã ghi nhận hoàn toàn bộ",
    detail: "Toàn bộ số tiền đã trả qua hãng/agency đã được ghi nhận " +
      "hoàn thủ công qua agency. Thời điểm tiền về phụ thuộc hãng/agency " +
      "xử lý — vui lòng không thanh toán lại cho đơn này.",
  } : agencyRefund && stage === "refund-processing" ? {
    label: "Đang xử lý hoàn tiền",
    detail: "Một phần tiền đã trả qua hãng/agency đã được ghi nhận hoàn " +
      "thủ công qua agency và đang được xử lý. Thời điểm tiền về phụ " +
      "thuộc hãng/agency xử lý — vui lòng không thanh toán lại cho đơn này.",
  } : CONFIRMATION_COPY[stage] ?? {
    label: "Đang kiểm tra trạng thái",
    detail: "Hệ thống đang kiểm tra trạng thái tiền/vé của đơn này. " +
      "Vui lòng không đặt lại và không thanh toán lại.",
  };
  const paidDone = stage !== "awaiting-payment" && stage !== "late-payment-support";
  // #381: the hold step follows the order status — done only for a
  // confirmed hold (HELD/TICKETED), attention while a hold is
  // partial or still being confirmed, todo once it can no longer
  // happen (EXPIRED/REJECTED/DRAFT). No status = prior reading.
  const heldState: ConfirmationStep["state"] =
    orderStatus === undefined || orderStatus === null ||
      orderStatus === "HELD" || orderStatus === "TICKETED"
      ? "done"
      : orderStatus === "EXPIRED" || orderStatus === "REJECTED" ||
          orderStatus === "DRAFT"
        ? "todo"
        : "attention";
  // #381: a refund stage outranks ticketing in the stage, but the
  // ticketing fact survives it — a ticket issued before the refund
  // was recorded keeps its done steps, and an unticketed refund
  // must not read as ticketing still in progress.
  const refundStage = stage === "refund-processing" || stage === "refunded";
  const wasTicketed = confirmation.ticketingStatus === "ticketed";
  const steps: ConfirmationStep[] = [
    { id: "held", label: "Giữ chỗ", state: heldState },
    {
      id: "paid", label: "Tiền về",
      state: paidDone ? "done"
        : stage === "late-payment-support" ? "attention" : "current",
    },
    {
      id: "ticketing", label: "Xuất vé",
      state: stage === "ticketed" || wasTicketed ? "done"
        : refundStage
          ? confirmation.ticketingStatus === "not-started"
            ? "todo" : "attention"
          : stage === "ticketing" ? "current"
          : stage === "payment-received" ? "current" : "todo",
    },
    {
      id: "ticketed", label: "Đã có vé",
      state: stage === "ticketed" || wasTicketed ? "done" : "todo",
    },
  ];
  if (stage === "refund-processing" || stage === "refunded") {
    steps.push({
      id: "refund", label: "Hoàn tiền",
      state: stage === "refunded" ? "done" : "current",
    });
  }
  // #421: this panel still shows the done "Đã có vé" step when a
  // ticket was issued before the refund was recorded, so its
  // detail must carry the same not-to-fly warning as the banner
  // (#413) / API (#409) / email (#405) — full refund may book a
  // new trip, partial keeps the do-not-rebook guard. The gateway
  // full-refund copy also lacked "không thanh toán lại".
  const refundSubject = wasTicketed ? "vé/đơn" : "đơn/mã đặt chỗ";
  const refundDetailTail = stage === "refunded"
    ? ` Vui lòng không dựa vào ${refundSubject} này để làm thủ tục bay` +
      (copy.detail.includes("không thanh toán lại")
        ? "" : " và không thanh toán lại cho đơn này") +
      ". Nếu vẫn cần đi, bạn có thể đặt chuyến mới."
    : stage === "refund-processing"
      ? ` Vui lòng chưa dựa vào ${refundSubject} này để làm thủ tục ` +
        "bay và chưa đặt lại cho tới khi bộ phận hỗ trợ xác nhận."
      : "";
  return {
    stage,
    label: copy.label,
    detail: copy.detail + refundDetailTail,
    steps,
    shouldPoll: stage === "ticketing" || stage === "payment-received" ||
      stage === "refund-processing" || stage === "late-payment-support",
    visible: stage !== "awaiting-payment",
  };
}

export interface ConfirmationDocumentRow {
  direction: "outbound" | "return";
  passengerIndex: number;
  /** Masked document (***last4) or null when none is on file for
   *  this passenger x leg — shown as "chưa có chứng từ", never
   *  fabricated. */
  documentMasked: string | null;
}
/** OTA-059: documents grouped leg-by-leg, one row per passenger in
 *  passenger order (acceptance: đúng từng chặng và khách). Legs
 *  come from the order; with no leg list, fall back to the
 *  directions present in the documents (outbound only for one-way).
 *  #423: a refund recorded after ticketing moves the stage to
 *  refund-processing/refunded but the issued documents (masked)
 *  stay listed for reference — the panel pairs them with
 *  confirmationDocumentRefundNote so they never read as a usable
 *  ticket. A refund with no ticket issued still lists nothing. */
export function confirmationDocumentRows(
  legs: { direction: string }[] | undefined,
  passengerCount: number,
  confirmation: OrderConfirmationSummary | null | undefined,
): ConfirmationDocumentRow[] {
  if (!confirmation) return [];
  const refundAfterTicketing =
    (confirmation.stage === "refund-processing" ||
      confirmation.stage === "refunded") &&
    confirmation.ticketingStatus === "ticketed";
  if (confirmation.stage !== "ticketed" && !refundAfterTicketing) return [];
  const directions = (legs && legs.length > 0
    ? legs.map((l) => l.direction)
    : [...new Set(confirmation.documents.map((d) => d.direction))])
    .filter((d): d is "outbound" | "return" => d === "outbound" || d === "return");
  const rows: ConfirmationDocumentRow[] = [];
  for (const direction of directions) {
    for (let passengerIndex = 0; passengerIndex < passengerCount; passengerIndex++) {
      const doc = confirmation.documents.find(
        (d) => d.direction === direction && d.passengerIndex === passengerIndex,
      );
      rows.push({ direction, passengerIndex, documentMasked: doc?.documentMasked ?? null });
    }
  }
  return rows;
}

/** #423: reference-only note printed under the masked documents
 *  when a refund was recorded after ticketing (mirrors the panel
 *  detail #421 and the per-leg code note #389/#417). Full refund
 *  may book a new trip; a partial refund keeps the guard while
 *  support owns the remainder. Null in every other stage, and
 *  when no ticket was ever issued (nothing to reference). */
export function confirmationDocumentRefundNote(
  confirmation: OrderConfirmationSummary | null | undefined,
): string | null {
  if (!confirmation || confirmation.ticketingStatus !== "ticketed") return null;
  if (confirmation.stage === "refunded") {
    return "Chứng từ trên chỉ còn để đối chiếu — vui lòng không dựa " +
      "vào chứng từ/vé này để làm thủ tục bay. Nếu vẫn cần đi, " +
      "bạn có thể đặt chuyến mới.";
  }
  if (confirmation.stage === "refund-processing") {
    return "Chứng từ trên chỉ để đối chiếu — vui lòng chưa dựa vào " +
      "chứng từ/vé này để làm thủ tục bay và chưa đặt lại cho tới " +
      "khi bộ phận hỗ trợ xác nhận.";
  }
  return null;
}

/** OTA-071 (#72, docs/release-rollback.md): release readiness on the FE.
 *
 * 1) Kill-switch cờ mở bán: `featureFlags.hold=false` nghĩa là chưa mở
 *    bán giữ chỗ trực tuyến — nút giữ chỗ bị khóa và hold() không được
 *    gọi API tạo đơn. Cờ thanh toán/xuất vé đã có cổng riêng
 *    (paymentScreenState, OTA-058); ở đây chỉ thêm cổng giữ chỗ.
 * 2) Link hỗ trợ/điều khoản từ SystemConfig chỉ render khi là URL
 *    https sạch; URL xấu hiện text thường, không bao giờ thành link.
 * 3) Payload SystemConfig hỏng không được làm crash FE và không được
 *    tự bật cờ nào: chuẩn hóa từng trường, trường sai kiểu về mặc
 *    định seed — riêng featureFlags theo nguyên tắc fail-closed, chỉ
 *    giá trị `true` tường minh mới bật cờ. */
export interface HoldGate {
  /** True only when SystemConfig explicitly enables hold sales. */
  enabled: boolean;
  /** Vietnamese "chưa mở bán" notice incl. the support channel from
   *  SystemConfig; null while hold sales are open. */
  message: string | null;
}
export function holdGate(
  config: Pick<SystemConfig,
    "featureFlags" | "supportChannelLabel" | "supportPhone" | "supportEmail">,
): HoldGate {
  if (config.featureFlags.hold === true) return { enabled: true, message: null };
  const channel = [config.supportChannelLabel, config.supportPhone, config.supportEmail]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(" · ");
  return {
    enabled: false,
    message: "Chưa mở bán giữ chỗ trực tuyến — bạn vẫn xem được chuyến bay và giá, " +
      `nhưng chưa giữ chỗ tại đây được. Vui lòng liên hệ ${channel} để được hỗ trợ.`,
  };
}

/** OTA-071: a config URL (supportContactUrl / termsUrl) may become a
 *  link ONLY when it is a clean https URL: no credentials embedded, no
 *  `.invalid` placeholder host (the seed/docs use .invalid for "chưa
 *  cấu hình"), no whitespace/control characters. Anything else —
 *  javascript:, http:, data:, relative paths, empty/null, non-strings —
 *  returns null and the UI renders plain text instead. Returns the
 *  normalized href so what renders is exactly what was validated. */
export function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if ([...trimmed].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))
    return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host || host === "invalid" || host.endsWith(".invalid")) return null;
  return url.href;
}

/** OTA-071: optional build identifier (VITE_BUILD_ID, set by the
 *  release pipeline) shown in the footer so support/rollback can tell
 *  exactly which FE build a traveller is on. Only a short, inert token
 *  is ever displayed; anything else (unset, empty, markup, very long)
 *  renders nothing. */
export function buildIdLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed) ? trimmed : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nonEmptyString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}
function nullableString(value: unknown, fallback: string | null): string | null {
  if (value === null) return null;
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}
function hexColor(value: unknown, fallback: string): string {
  // OTA-009: only #RGB / #RRGGBB brand colours. 4/5/7/8-digit forms
  // (alpha hex) are rejected to the seed fallback — a translucent
  // brand colour would silently break the contrast the design
  // tokens assume (docs/design-system.md).
  return typeof value === "string" &&
      /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value.trim())
    ? value.trim()
    : fallback;
}

/** OTA-071: normalize an untrusted GET /api/v1/system-config payload.
 *  Each field that is present AND well-typed wins; a missing or
 *  mistyped field falls back to the seed default, so a partial/broken
 *  payload degrades to the demo defaults instead of crashing the page
 *  (the old code cast the JSON straight to SystemConfig).
 *
 *  featureFlags is the one deliberate exception — fail-closed: a flag
 *  is on ONLY when the payload says boolean `true`. A missing
 *  featureFlags object, a mistyped flag ("true", 1, …) or an absent
 *  flag all read as OFF, so a broken payload can never switch hold,
 *  payment or ticketing on by accident (the seed default has
 *  hold=true, which is exactly why flags must not merge from it).
 *  The API-down path in systemConfig.ts still returns the seed
 *  defaults wholesale, keeping the demo behaviour unchanged. */
export function normalizeSystemConfig(payload: unknown): SystemConfig {
  const d = DEFAULT_SYSTEM_CONFIG;
  if (!isRecord(payload)) {
    return { ...d, featureFlags: { hold: false, payment: false, ticketing: false } };
  }
  const flags = isRecord(payload.featureFlags) ? payload.featureFlags : {};
  const passengerTypes = isRecord(payload.passengerTypesEnabled)
    ? payload.passengerTypesEnabled
    : {};
  const featuredRoutes = Array.isArray(payload.featuredRoutes)
    ? payload.featuredRoutes.flatMap((route) =>
        isRecord(route) &&
        typeof route.origin === "string" && route.origin.trim() &&
        typeof route.destination === "string" && route.destination.trim() &&
        typeof route.roundTrip === "boolean"
          ? [{
              origin: route.origin.trim(),
              destination: route.destination.trim(),
              roundTrip: route.roundTrip,
            }]
          : [])
    : d.featuredRoutes;
  return {
    version: typeof payload.version === "number" &&
        Number.isInteger(payload.version) && payload.version >= 1
      ? payload.version
      : d.version,
    brandName: nonEmptyString(payload.brandName, d.brandName),
    brandTagline: nonEmptyString(payload.brandTagline, d.brandTagline),
    logoUrl: nullableString(payload.logoUrl, d.logoUrl),
    primaryColor: hexColor(payload.primaryColor, d.primaryColor),
    accentColor: hexColor(payload.accentColor, d.accentColor),
    serviceFeeDisplay: payload.serviceFeeDisplay === "included" ||
        payload.serviceFeeDisplay === "separate"
      ? payload.serviceFeeDisplay
      : d.serviceFeeDisplay,
    passengerTypesEnabled: {
      ADT: typeof passengerTypes.ADT === "boolean"
        ? passengerTypes.ADT : d.passengerTypesEnabled.ADT,
      CHD: typeof passengerTypes.CHD === "boolean"
        ? passengerTypes.CHD : d.passengerTypesEnabled.CHD,
      INF: typeof passengerTypes.INF === "boolean"
        ? passengerTypes.INF : d.passengerTypesEnabled.INF,
    },
    featuredRoutes,
    supportChannelLabel: nonEmptyString(
      payload.supportChannelLabel, d.supportChannelLabel),
    supportContactUrl: nullableString(payload.supportContactUrl, d.supportContactUrl),
    supportPhone: nullableString(payload.supportPhone, d.supportPhone),
    supportEmail: nullableString(payload.supportEmail, d.supportEmail),
    featureFlags: {
      hold: flags.hold === true,
      payment: flags.payment === true,
      ticketing: flags.ticketing === true,
    },
    termsVersion: nonEmptyString(payload.termsVersion, d.termsVersion),
    termsUrl: nullableString(payload.termsUrl, d.termsUrl),
  };
}

/** PO 2026-12-15 (#163): the demo flow is hidden by default; pressing
 *  the logo 5 times in quick succession toggles demo mode. Pure click
 *  counter so the rule is unit-testable: clicks older than the window
 *  drop out, and the 5th click inside the window toggles + resets. */
export const DEMO_MODE_CLICKS = 5;
export const DEMO_MODE_CLICK_WINDOW_MS = 3000;
export function registerLogoClick(
  clicks: number[], now: number,
): { clicks: number[]; toggle: boolean } {
  const recent = clicks.filter((t) => now - t < DEMO_MODE_CLICK_WINDOW_MS);
  recent.push(now);
  if (recent.length >= DEMO_MODE_CLICKS) return { clicks: [], toggle: true };
  return { clicks: recent, toggle: false };
}
