/**
 * #162: Airdata dev provider — API side (search).
 *
 * Talks to the Airdata **dev** retail API (docs/airdata-adapter.md
 * §8/§10): POST /flights/search returns an async operation id, poll
 * GET /flights/search/{searchId}, then GET each
 * /flights/search/resources/{resourceId} (one resource per
 * source × direction). Trips/fareOptions are mapped onto the
 * internal contract through normalize.ts; the provider tokens needed
 * to book (fareValue, clientId, segmentValue, fare breakdown) are
 * kept ONLY in the server-side provider snapshot keyed by
 * packageId — they never enter the offer/package objects returned
 * to the FE.
 *
 * Book/retrieve live in the worker (apps/worker/src/airdata.ts);
 * this module never books, never charges, never issues tickets.
 * The API key and fareValue are never logged.
 */
import type {
  CabinClass,
  DirectionPrice,
  FarePackage,
  FlightOffer,
  FlightSegment,
  OfferLeg,
  PassengerCounts,
  PriceBreakdownLine,
  TripDirection,
} from "@ota/contracts";
import { SERVICE_FEE_PER_PASSENGER_VND } from "./domain.js";
import {
  buildPackageKey,
  fareGroupCode,
  normalizeOffer,
} from "./normalize.js";
import type { AirdataConfig } from "./provider-mode.js";

export const AIRDATA_USER_AGENT = "MuseTravel/1.0 (agent-travel; airdata-dev)";
/** Sources verified on dev 2026-12-10/14; `sources` is required in
 *  practice (omitting it 500s provider-side). */
export const AIRDATA_SOURCES = ["QH", "VJ", "VU", "VN1A", "9G"];
/** Response-size guards: cheapest first, deterministic order. */
export const AIRDATA_MAX_OFFERS = 60;
export const AIRDATA_MAX_PACKAGES_PER_OFFER = 8;

const AIRLINE_NAMES: Record<string, string> = {
  VN: "Vietnam Airlines",
  VJ: "Vietjet Air",
  QH: "Bamboo Airways",
  VU: "Vietravel Airlines",
  "9G": "Sun PhuQuoc Airways",
  BL: "Pacific Airlines",
};

export class AirdataError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "AirdataError";
  }
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

/** ISO UTC -> ISO +07:00 (contract format, same as fake offers). */
export function toVnIso(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 19)}+07:00`;
}

export interface AirdataSearchInput {
  origin: string;
  destination: string;
  departureDate: string;
  tripType: "OW" | "RT";
  returnDate: string | null;
  passengers: PassengerCounts;
}

/** Server-only book snapshot for one selected package. Stored in
 *  provider_snapshot columns; never returned to the FE. */
export interface AirdataPackageSnapshot {
  provider: "airdata-dev";
  flightType: "OW" | "RT";
  /** BookingReqItinerary[] ready for POST /flights/book (worker
   *  adds passengers/contact). Contains fareValue — server only. */
  itineraries: Rec[];
  /** Pure fare total (no service fee) the snapshot was priced at. */
  fareTotalVnd: number;
}

export interface AirdataSearchSnapshot {
  provider: "airdata-dev";
  packages: Record<string, AirdataPackageSnapshot>;
}

export interface AirdataSearchResult {
  offers: FlightOffer[];
  providerRef: string;
  snapshot: AirdataSearchSnapshot;
}

export interface AirdataSearchProvider {
  search(input: AirdataSearchInput): Promise<AirdataSearchResult>;
}

interface FareOption {
  raw: Rec;
  totalAdult: number;
  totalChild: number;
  totalInfant: number;
  directionTotalVnd: number;
  priceBreakdown: PriceBreakdownLine[];
}

function priceFareOption(raw: Rec, pax: PassengerCounts): FareOption | null {
  const totalAdult = Math.round(num(raw.totalAdult));
  if (totalAdult <= 0) return null;
  // Child/infant totals are 0 in a 1-ADT search sample; when the
  // party includes them the provider prices them. Never price a
  // requested passenger at 0 on a missing field — fall back to the
  // adult total (CHD) / 10% (INF) so the total stays honest-high
  // rather than silently free.
  const totalChild = Math.round(num(raw.totalChild)) || totalAdult;
  const totalInfant =
    Math.round(num(raw.totalInfant)) || Math.round(totalAdult * 0.1);
  const lines: PriceBreakdownLine[] = [];
  const add = (type: PriceBreakdownLine["passengerType"], count: number, unit: number) => {
    if (count > 0) lines.push({ passengerType: type, count, unitPriceVnd: unit, totalVnd: unit * count });
  };
  add("ADT", pax.adults, totalAdult);
  add("CHD", pax.children, totalChild);
  add("INF", pax.infants, totalInfant);
  return {
    raw,
    totalAdult,
    totalChild,
    totalInfant,
    directionTotalVnd: lines.reduce((s, l) => s + l.totalVnd, 0),
    priceBreakdown: lines,
  };
}

function baggageOf(raw: Rec): {
  baggageKg: number; cabinBaggageKg: number; checkedPieces: number; cabinPieces: number;
} {
  let baggageKg = 0, cabinBaggageKg = 0, checkedPieces = 0, cabinPieces = 0;
  const allowances = Array.isArray(raw.baggageAllowances) ? raw.baggageAllowances : [];
  for (const a of allowances) {
    if (!isRec(a)) continue;
    const measurement = isRec(a.measurement) ? a.measurement : {};
    const value = num(measurement.value);
    const quantity = Math.round(num(a.quantity));
    if (a.baggageType === "CHECKED_BAGGAGE" && value >= baggageKg) {
      baggageKg = value;
      checkedPieces = quantity;
    }
    if (a.baggageType === "CARRY_ON" && value >= cabinBaggageKg) {
      cabinBaggageKg = value;
      cabinPieces = quantity;
    }
  }
  return { baggageKg, cabinBaggageKg, checkedPieces, cabinPieces };
}

function conditionsOf(raw: Rec): FarePackage["conditions"] {
  const penalties = (key: string): Rec[] =>
    (Array.isArray(raw[key]) ? raw[key] : []).filter(isRec);
  const cancel = penalties("cancelPenalties");
  const change = penalties("changePenalties");
  // Conservative on the known noRefund/penalty contradiction
  // (docs §8.4): noRefund=true wins — never promise a refund the
  // provider flagged away.
  const refundable = raw.noRefund !== true &&
    (cancel.length === 0 || cancel.some((p) => p.nonRefundable !== true));
  const changeable = change.length > 0;
  const feeText = (list: Rec[]): string => {
    const amounts = list.map((p) => num(p.amount)).filter((a) => a > 0);
    return amounts.length
      ? ` có phí từ ${Math.min(...amounts).toLocaleString("vi-VN")} VND`
      : "";
  };
  const description =
    `${refundable ? `Hoàn vé${feeText(cancel)}.` : "Không hoàn vé."} ` +
    `${changeable ? `Đổi ngày${feeText(change)}.` : "Không đổi ngày."}`;
  return { refundable, changeable, description };
}

function cabinOf(raw: Rec): CabinClass {
  const text = `${str(raw.fareBrand)} ${str(raw.fareType)} ${str(raw.groupClass)}`.toUpperCase();
  if (text.includes("FIRST")) return "FIRST";
  if (text.includes("BUSINESS")) return "BUSINESS";
  if (text.includes("PREMIUM")) return "PREMIUM_ECONOMY";
  return "ECONOMY";
}

interface Trip {
  raw: Rec;
  source: string;
  airlineCode: string;
  direction: TripDirection;
  leg: OfferLeg;
  segments: FlightSegment[];
  fareOptions: FareOption[];
}

function flightNumberOf(airlineCode: string, rawNumber: string): string {
  const n = rawNumber.trim();
  if (!n) return airlineCode;
  return n.toUpperCase().startsWith(airlineCode) ? n.toUpperCase() : `${airlineCode}${n}`;
}

function parseTrip(
  raw: Rec,
  direction: TripDirection,
  pax: PassengerCounts,
): Trip | null {
  const airlineCode = str(raw.airline) || str(raw.operator);
  const rawSegments = Array.isArray(raw.segments) ? raw.segments.filter(isRec) : [];
  if (!airlineCode || rawSegments.length === 0) return null;
  const segments: FlightSegment[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const s = rawSegments[i];
    const dep = isRec(s.departure) ? s.departure : {};
    const arr = isRec(s.arrival) ? s.arrival : {};
    const segAirline = str(s.airline) || airlineCode;
    const departureAt = toVnIso(str(dep.at));
    const arrivalAt = toVnIso(str(arr.at));
    const span = Math.round(
      (new Date(arrivalAt).getTime() - new Date(departureAt).getTime()) / 60_000,
    );
    segments.push({
      leg: i + 1,
      airlineCode: segAirline,
      flightNumber: flightNumberOf(segAirline, str(s.flightNumber) || str(s.flightNOP)),
      origin: str(dep.IATACode),
      destination: str(arr.IATACode),
      departureAt,
      arrivalAt,
      durationMinutes: Math.round(num(s.duration)) || span,
      ...(str(s.operating) && str(s.operating) !== segAirline
        ? { operatingAirlineCode: str(s.operating) }
        : {}),
      ...(str(s.airCraft) ? { aircraft: str(s.airCraft) } : {}),
    });
  }
  const fareOptions = (Array.isArray(raw.fareOptions) ? raw.fareOptions : [])
    .filter(isRec)
    .map((f) => priceFareOption(f, pax))
    .filter((f): f is FareOption => f !== null)
    .sort((a, b) => a.directionTotalVnd - b.directionTotalVnd);
  if (fareOptions.length === 0) return null;
  const first = segments[0];
  const last = segments[segments.length - 1];
  const durationMinutes =
    Math.round(num(raw.duration)) ||
    Math.round((new Date(last.arrivalAt).getTime() - new Date(first.departureAt).getTime()) / 60_000);
  const leg: OfferLeg = {
    direction,
    airlineCode,
    airlineName: AIRLINE_NAMES[airlineCode] ?? airlineCode,
    flightNumber: first.flightNumber,
    origin: first.origin,
    destination: last.destination,
    departureAt: first.departureAt,
    arrivalAt: last.arrivalAt,
    durationMinutes,
    stops: segments.length - 1,
    segments,
  };
  return {
    raw,
    source: str(raw.source),
    airlineCode,
    direction,
    leg,
    segments,
    fareOptions,
  };
}

/** BookingReqItinerary for one direction from the search snapshot
 *  (spec §3.3 + runtime findings: paxssr/paxSeat required). */
function bookItinerary(trip: Trip, fare: FareOption, pax: PassengerCounts): Rec {
  const raw = trip.raw;
  const f = fare.raw;
  const breakdown = (
    paxType: string, count: number, net: number, total: number,
  ): Rec[] => count > 0
    ? [{
        paxType,
        netFare: Math.round(net),
        // net + tax == total exactly (retrieve pricingInfo shape).
        tax: Math.round(total) - Math.round(net),
        total: Math.round(total),
        fareValue: str(f.fareValue),
      }]
    : [];
  const rawSegments = Array.isArray(raw.segments) ? raw.segments.filter(isRec) : [];
  return {
    source: trip.source,
    clientId: str(raw.clientId),
    airline: trip.airlineCode,
    itineraryId: str(raw.itineraryId),
    fareBreakdowns: [
      ...breakdown("ADULT", pax.adults, num(f.fareAdult), fare.totalAdult),
      ...breakdown("CHILD", pax.children, num(f.fareChild) || fare.totalChild, fare.totalChild),
      ...breakdown("INFANT", pax.infants, num(f.fareInfant) || fare.totalInfant, fare.totalInfant),
    ],
    segments: rawSegments.map((s, i) => {
      const dep = isRec(s.departure) ? s.departure : {};
      const arr = isRec(s.arrival) ? s.arrival : {};
      return {
        leg: i + 1,
        airline: str(s.airline) || trip.airlineCode,
        airCraft: str(s.airCraft),
        departure: str(dep.IATACode),
        arrival: str(arr.IATACode),
        departureTime: str(dep.at),
        arrivalTime: str(arr.at),
        flightNumber: str(s.flightNumber) || str(s.flightNOP),
        fareType: str(f.fareType),
        fareBasisCode: str(f.fareBasisCode) || str(s.fareBasisCode),
        bookingClass: str(f.bookingClass) || str(s.bookingClass),
        groupClass: str(f.groupClass) || str(s.groupClass),
        marriageGrp: str(s.marriageGrp),
        segmentValue: str(s.segmentValue),
        status: "NN",
      };
    }),
    paxssr: [],
    paxSeat: [],
  };
}

interface PackageDraft {
  pkg: FarePackage;
  snapshot: AirdataPackageSnapshot;
}

function buildPackage(
  offerKey: string,
  packageId: string,
  parts: { trip: Trip; fare: FareOption }[],
  pax: PassengerCounts,
  tripType: "OW" | "RT",
): PackageDraft {
  const directionPrices: DirectionPrice[] = parts.map(({ trip, fare }) => ({
    direction: trip.direction,
    totalPriceVnd: fare.directionTotalVnd,
    priceBreakdown: fare.priceBreakdown,
  }));
  const merged = new Map<string, PriceBreakdownLine>();
  for (const d of directionPrices) {
    for (const line of d.priceBreakdown) {
      const prev = merged.get(line.passengerType);
      if (prev) {
        prev.unitPriceVnd += line.unitPriceVnd;
        prev.totalVnd += line.totalVnd;
      } else {
        merged.set(line.passengerType, { ...line });
      }
    }
  }
  const serviceFeeVnd =
    SERVICE_FEE_PER_PASSENGER_VND * (pax.adults + pax.children);
  const fareTotalVnd = directionPrices.reduce((s, d) => s + d.totalPriceVnd, 0);
  const head = parts[0].fare.raw;
  const name = str(head.fareType) || str(head.groupClass) || str(head.fareBrand) || "Economy";
  const pkg: FarePackage = {
    packageId,
    packageKey: "",
    name,
    fareGroup: fareGroupCode(name, str(head.groupClass)),
    bookingClass: str(head.bookingClass),
    ...baggageOf(head),
    totalPriceVnd: fareTotalVnd + serviceFeeVnd,
    serviceFeeVnd,
    priceBreakdown: [...merged.values()],
    directionPrices,
    conditions: conditionsOf(head),
  };
  pkg.packageKey = buildPackageKey(offerKey, pkg);
  return {
    pkg,
    snapshot: {
      provider: "airdata-dev",
      flightType: tripType,
      itineraries: parts.map(({ trip, fare }) => bookItinerary(trip, fare, pax)),
      fareTotalVnd,
    },
  };
}

/**
 * Map provider trips onto offers. OW: one trip = one offer.
 * RT: each outbound trip pairs with the cheapest return trip from
 * the SAME source (mixed-source RT book is unverified); a package
 * combines an outbound fareOption with the same-booking-class (else
 * cheapest) return fareOption. Duplicate offerKeys (same flight
 * from overlapping sources) merge their packages, cheapest wins per
 * packageKey. Invalid trips are skipped, never guessed.
 */
export function mapAirdataTrips(
  rawTrips: Rec[],
  input: AirdataSearchInput,
): { offers: FlightOffer[]; snapshot: AirdataSearchSnapshot } {
  const outbound: Trip[] = [];
  const returns: Trip[] = [];
  for (const raw of rawTrips) {
    const dep = isRec(raw.departure) ? str(raw.departure.IATACode) : "";
    const arr = isRec(raw.arrival) ? str(raw.arrival.IATACode) : "";
    const direction: TripDirection | null =
      dep === input.origin && arr === input.destination
        ? "outbound"
        : dep === input.destination && arr === input.origin
          ? "return"
          : null;
    if (!direction) continue;
    if (input.tripType === "OW" && direction === "return") continue;
    const trip = parseTrip(raw, direction, input.passengers);
    if (trip) (direction === "outbound" ? outbound : returns).push(trip);
  }

  const byOfferKey = new Map<string, { offer: FlightOffer; drafts: PackageDraft[] }>();
  const cheapestReturn = (source: string): Trip | null => {
    const candidates = returns
      .filter((t) => t.source === source)
      .sort((a, b) =>
        a.fareOptions[0].directionTotalVnd - b.fareOptions[0].directionTotalVnd ||
        a.leg.departureAt.localeCompare(b.leg.departureAt) ||
        a.leg.flightNumber.localeCompare(b.leg.flightNumber));
    return candidates[0] ?? null;
  };

  for (const out of outbound) {
    const ret = input.tripType === "RT" ? cheapestReturn(out.source) : null;
    if (input.tripType === "RT" && !ret) continue;
    const legs = ret ? [out.leg, ret.leg] : [out.leg];
    let normalized;
    try {
      normalized = normalizeOffer({
        tripType: input.tripType,
        direction: "outbound",
        cabinClass: cabinOf(out.fareOptions[0].raw),
        segments: out.segments,
        legs,
        returnDate: input.returnDate,
        origin: out.leg.origin,
        destination: out.leg.destination,
        departureAt: out.leg.departureAt,
        arrivalAt: out.leg.arrivalAt,
        durationMinutes: out.leg.durationMinutes,
      });
    } catch {
      continue; // malformed provider trip — skip, never guess
    }
    const offerId =
      `offer-${input.origin}-${input.destination}-${input.departureDate}` +
      (input.tripType === "RT" ? `-rt-${input.returnDate}` : "") +
      `-${out.leg.flightNumber}-${out.leg.departureAt.slice(11, 16).replace(":", "")}` +
      `-${normalized.offerKey.slice(0, 8)}`;
    const drafts: PackageDraft[] = [];
    const seenPairs = new Set<string>();
    out.fareOptions.forEach((fare, i) => {
      let parts = [{ trip: out, fare }];
      if (ret) {
        const match =
          ret.fareOptions.find(
            (r) => str(r.raw.bookingClass) === str(fare.raw.bookingClass),
          ) ?? ret.fareOptions[0];
        const pairKey = `${i}:${ret.fareOptions.indexOf(match)}`;
        if (seenPairs.has(pairKey)) return;
        seenPairs.add(pairKey);
        parts = [...parts, { trip: ret, fare: match }];
      }
      drafts.push(buildPackage(
        normalized.offerKey, `${offerId}-pkg${i + 1}`, parts,
        input.passengers, input.tripType,
      ));
    });
    const existing = byOfferKey.get(normalized.offerKey);
    if (existing) {
      existing.drafts.push(...drafts);
    } else {
      byOfferKey.set(normalized.offerKey, {
        offer: {
          offerId,
          offerKey: normalized.offerKey,
          tripType: input.tripType,
          direction: "outbound",
          cabinClass: normalized.cabinClass,
          airlineCode: out.airlineCode,
          airlineName: out.leg.airlineName,
          flightNumber: out.leg.flightNumber,
          origin: out.leg.origin,
          destination: out.leg.destination,
          departureAt: out.leg.departureAt,
          arrivalAt: out.leg.arrivalAt,
          durationMinutes: out.leg.durationMinutes,
          stops: normalized.stops,
          segments: normalized.segments,
          legs,
          farePackages: [],
        },
        drafts,
      });
    }
  }

  const snapshot: AirdataSearchSnapshot = { provider: "airdata-dev", packages: {} };
  const offers: FlightOffer[] = [];
  for (const { offer, drafts } of byOfferKey.values()) {
    // Cheapest package per packageKey, then cheapest-first cap.
    const byKey = new Map<string, PackageDraft>();
    for (const d of drafts) {
      const prev = byKey.get(d.pkg.packageKey);
      if (!prev || d.pkg.totalPriceVnd < prev.pkg.totalPriceVnd) {
        byKey.set(d.pkg.packageKey, d);
      }
    }
    const kept = [...byKey.values()]
      .sort((a, b) => a.pkg.totalPriceVnd - b.pkg.totalPriceVnd)
      .slice(0, AIRDATA_MAX_PACKAGES_PER_OFFER);
    if (kept.length === 0) continue;
    offer.farePackages = kept.map((d) => d.pkg);
    for (const d of kept) snapshot.packages[d.pkg.packageId] = d.snapshot;
    offers.push(offer);
  }
  offers.sort((a, b) =>
    a.farePackages[0].totalPriceVnd - b.farePackages[0].totalPriceVnd ||
    a.departureAt.localeCompare(b.departureAt) ||
    a.offerId.localeCompare(b.offerId));
  const capped = offers.slice(0, AIRDATA_MAX_OFFERS);
  const keptIds = new Set(capped.flatMap((o) => o.farePackages.map((p) => p.packageId)));
  for (const id of Object.keys(snapshot.packages)) {
    if (!keptIds.has(id)) delete snapshot.packages[id];
  }
  return { offers: capped, snapshot };
}

export class AirdataDevSearchProvider implements AirdataSearchProvider {
  constructor(
    private config: AirdataConfig,
    private fetchFn: typeof fetch = fetch,
    private sleep: (ms: number) => Promise<void> =
      (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.config.baseUrl}${path}`, {
        ...init,
        headers: {
          Accept: "application/json",
          "User-Agent": AIRDATA_USER_AGENT,
          "ad-api-key": this.config.apiKey,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch {
      throw new AirdataError("Không kết nối được tới Airdata dev.", null, true);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      // Never echo the provider body (may carry tokens); status only.
      throw new AirdataError(
        `Airdata dev trả lỗi HTTP ${res.status}.`,
        res.status,
        res.status >= 500 || res.status === 429,
      );
    }
    return body;
  }

  async search(input: AirdataSearchInput): Promise<AirdataSearchResult> {
    const created = await this.request("/flights/search", {
      method: "POST",
      body: JSON.stringify({
        adult: input.passengers.adults,
        child: input.passengers.children,
        infant: input.passengers.infants,
        type: input.tripType,
        currency: "VND",
        sources: AIRDATA_SOURCES,
        flights: [{
          startPoint: input.origin,
          endPoint: input.destination,
          departDate: `${input.departureDate}T00:00:00.000Z`,
          ...(input.tripType === "RT" && input.returnDate
            ? { returnDate: `${input.returnDate}T00:00:00.000Z` }
            : {}),
        }],
      }),
    });
    // Runtime shape (2026-12-10/14): { data: "<searchId>" } async.
    // Spec shape fallback: trips/itineraries inline.
    const inlineTrips = extractTrips(created);
    if (inlineTrips.length > 0) {
      const mapped = mapAirdataTrips(inlineTrips, input);
      return { ...mapped, providerRef: "airdata-dev-inline" };
    }
    const searchId = isRec(created) ? str(created.data) : "";
    if (!searchId) {
      throw new AirdataError("Airdata dev không trả mã tìm kiếm.", null, true);
    }
    const resourceIds = await this.pollOperation(searchId);
    const rawTrips: Rec[] = [];
    for (const resourceId of resourceIds) {
      const resource = await this.request(
        `/flights/search/resources/${encodeURIComponent(resourceId)}`,
      );
      rawTrips.push(...extractTrips(resource));
    }
    const mapped = mapAirdataTrips(rawTrips, input);
    return { ...mapped, providerRef: searchId };
  }

  private async pollOperation(searchId: string): Promise<string[]> {
    const deadline = Date.now() + Math.max(this.config.timeoutMs, 60_000);
    for (;;) {
      const op = await this.request(
        `/flights/search/${encodeURIComponent(searchId)}`,
      );
      const rec = isRec(op) ? op : {};
      const status = str(rec.status);
      const resources = Array.isArray(rec.resources) ? rec.resources : [];
      const ids = resources
        .map((r) => (typeof r === "string" ? r : isRec(r) ? str(r.id) : ""))
        .filter(Boolean);
      const completed = num(rec.completedJobs);
      const total = num(rec.numberOfJobs);
      if (/succeed|complete|done/i.test(status) ||
          (total > 0 && completed >= total)) {
        return ids;
      }
      if (/fail|error|cancel/i.test(status)) {
        throw new AirdataError("Airdata dev tìm kiếm thất bại.", null, true);
      }
      if (Date.now() > deadline) {
        throw new AirdataError("Airdata dev tìm kiếm quá thời gian chờ.", null, true);
      }
      const intervalSec = num(rec.pollingInterval) || 1;
      await this.sleep(Math.min(Math.max(intervalSec, 0.2), 5) * 1000);
    }
  }
}

function extractTrips(body: unknown): Rec[] {
  if (!isRec(body)) return [];
  if (Array.isArray(body.trips)) return body.trips.filter(isRec);
  // Spec FlightSearchRes: itineraries[].trips[]
  if (Array.isArray(body.itineraries)) {
    return body.itineraries.filter(isRec).flatMap((it) =>
      Array.isArray(it.trips) ? it.trips.filter(isRec) : []);
  }
  if (isRec(body.data)) return extractTrips(body.data);
  return [];
}
