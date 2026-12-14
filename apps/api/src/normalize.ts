/**
 * OTA-017 (#18): normalize itineraries and fare packages.
 *
 * The S0 contract was flat: one flightNumber / origin / destination per
 * offer and no way to tell a connecting trip from a direct one, or two
 * packages sharing a booking class apart except by an opaque packageId.
 * This module is the single place that turns provider-shaped data
 * (FakeFlightProvider today, Airdata adapter later — see
 * docs/airdata-adapter.md §8.2) into the normalized contract:
 *
 * - an offer is a list of ordered segments (chặng); stops = segments - 1;
 * - tripType (OW/RT), direction (outbound/return) and cabinClass
 *   (ECONOMY/...) describe the journey, not the price;
 * - fareGroup (nhóm giá) distinguishes packages that share a booking
 *   class (VJ120 Eco Light / Eco Plus are both "E");
 * - offerKey / packageKey are content-derived (sha256) identities:
 *   the same flight at a different time gets a different offerKey
 *   (TC-06), the same booking class with different baggage gets a
 *   different packageKey (TC-07). Nothing here depends on template
 *   order or on a provider token (fareValue etc. stays server-only).
 *
 * Pure functions (no DB, no I/O) so they are unit-testable.
 */
import { createHash } from "node:crypto";
import type {
  CabinClass,
  FarePackage,
  FlightOffer,
  FlightSegment,
  OfferLeg,
  TripDirection,
  TripType,
} from "@ota/contracts";

export class NormalizationError extends Error {
  constructor(message: string) {
    super(`OTA-017 normalize: ${message}`);
    this.name = "NormalizationError";
  }
}

function sha256Hex(canonical: string): string {
  return createHash("sha256").update(canonical).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export interface NormalizeOfferInput {
  tripType: TripType;
  direction: TripDirection;
  cabinClass: CabinClass;
  segments: FlightSegment[];
  /** OTA-RT-01: every direction of the offer (RT: outbound+return).
   *  Part of offerKey so two RT offers differing only on the return
   *  leg never collide. Omitted = single outbound leg (legacy OW). */
  legs?: OfferLeg[];
  /** OTA-RT-01: return date for RT offers; part of offerKey. */
  returnDate?: string | null;
  origin: string;
  destination: string;
  departureAt: string;
  arrivalAt: string;
  durationMinutes: number;
}

export interface NormalizedOfferFields {
  tripType: TripType;
  direction: TripDirection;
  cabinClass: CabinClass;
  segments: FlightSegment[];
  legs: OfferLeg[];
  origin: string;
  destination: string;
  departureAt: string;
  arrivalAt: string;
  durationMinutes: number;
  stops: number;
  offerKey: string;
}

function toMs(iso: string, field: string): number {
  const ms = new Date(iso).getTime();
  if (Number.isNaN(ms)) throw new NormalizationError(`invalid ISO time in ${field}: ${iso}`);
  return ms;
}

/**
 * Validate a segment list and derive the offer-level fields.
 * Rules: at least one segment; legs are renumbered 1..n in travel order;
 * segments are contiguous (prev.destination === next.origin) and ordered
 * in time; the offer origin/destination/departure/arrival match the first
 * and last segment; total duration matches the departure→arrival span
 * within 1 minute (it includes layovers on connecting trips).
 */
export function normalizeOffer(input: NormalizeOfferInput): NormalizedOfferFields {
  const { tripType, direction, cabinClass, origin, destination, departureAt, arrivalAt, durationMinutes } = input;
  if (!input.segments || input.segments.length === 0) {
    throw new NormalizationError("offer needs at least one segment");
  }
  const segments: FlightSegment[] = input.segments.map((s, i) => ({ ...s, leg: i + 1 }));
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (!s.airlineCode || !s.flightNumber || !s.origin || !s.destination) {
      throw new NormalizationError(`segment ${i + 1} is missing airline/flight/origin/destination`);
    }
    if (s.durationMinutes <= 0) {
      throw new NormalizationError(`segment ${i + 1} has non-positive durationMinutes`);
    }
    const dep = toMs(s.departureAt, `segments[${i}].departureAt`);
    const arr = toMs(s.arrivalAt, `segments[${i}].arrivalAt`);
    if (arr <= dep) {
      throw new NormalizationError(`segment ${i + 1} arrives no later than it departs`);
    }
    if (i > 0) {
      const prev = segments[i - 1];
      if (prev.destination !== s.origin) {
        throw new NormalizationError(
          `segments not contiguous: leg ${i} ends at ${prev.destination} but leg ${i + 1} starts at ${s.origin}`,
        );
      }
      if (toMs(s.departureAt, `segments[${i}].departureAt`) < toMs(prev.arrivalAt, `segments[${i - 1}].arrivalAt`)) {
        throw new NormalizationError(`segment ${i + 1} departs before segment ${i} arrives`);
      }
    }
  }
  if (segments[0].origin !== origin || segments[segments.length - 1].destination !== destination) {
    throw new NormalizationError("offer origin/destination do not match first/last segment");
  }
  if (segments[0].departureAt !== departureAt || segments[segments.length - 1].arrivalAt !== arrivalAt) {
    throw new NormalizationError("offer departure/arrival do not match first/last segment");
  }
  const spanMinutes = (toMs(arrivalAt, "arrivalAt") - toMs(departureAt, "departureAt")) / 60_000;
  if (durationMinutes <= 0 || Math.abs(spanMinutes - durationMinutes) > 1) {
    throw new NormalizationError(
      `durationMinutes ${durationMinutes} does not match departure→arrival span ${spanMinutes}`,
    );
  }
  const sumLegs = segments.reduce((sum, s) => sum + s.durationMinutes, 0);
  if (sumLegs > durationMinutes + 1) {
    throw new NormalizationError("sum of segment durations exceeds total durationMinutes");
  }
  const legs: OfferLeg[] = input.legs && input.legs.length > 0
    ? input.legs
    : [{
        direction, airlineCode: segments[0].airlineCode, airlineName: "",
        flightNumber: segments[0].flightNumber, origin, destination,
        departureAt, arrivalAt, durationMinutes,
        stops: segments.length - 1, segments,
      }];
  const offerKey = buildOfferKey({
    tripType, direction, cabinClass, segments,
    legs: input.legs, returnDate: input.returnDate,
  });
  return {
    tripType,
    direction,
    cabinClass,
    segments,
    legs,
    origin,
    destination,
    departureAt,
    arrivalAt,
    durationMinutes,
    stops: segments.length - 1,
    offerKey,
  };
}

/** Content-derived offer identity (TC-06). Same flight number at a
 *  different time, a different cabin, or a different leg set → a
 *  different key. Identical normalized content → the same key, so
 *  duplicates from overlapping provider sources can be detected. */
export function buildOfferKey(input: {
  tripType: TripType;
  direction: TripDirection;
  cabinClass: CabinClass;
  segments: FlightSegment[];
  /** OTA-RT-01: when present (RT), every leg + the return date are
   *  part of the identity. Absent keeps the pre-RT OW key unchanged. */
  legs?: OfferLeg[];
  returnDate?: string | null;
}): string {
  const seg = (s: FlightSegment) => ({
    airlineCode: s.airlineCode,
    flightNumber: s.flightNumber,
    origin: s.origin,
    destination: s.destination,
    departureAt: s.departureAt,
    arrivalAt: s.arrivalAt,
  });
  return sha256Hex(
    stableStringify({
      tripType: input.tripType,
      direction: input.direction,
      cabinClass: input.cabinClass,
      segments: input.segments.map(seg),
      ...(input.legs && input.legs.length > 1
        ? {
            legs: input.legs.map((l) => ({
              direction: l.direction,
              origin: l.origin,
              destination: l.destination,
              departureAt: l.departureAt,
              arrivalAt: l.arrivalAt,
              segments: l.segments.map(seg),
            })),
            returnDate: input.returnDate ?? null,
          }
        : {}),
    }),
  );
}

/** Content-derived package identity (TC-07). The fare group and the
 *  baggage allowance are part of the key, so two packages sharing a
 *  booking class (e.g. "E") but with different baggage never collide.
 *  Price is deliberately NOT part of the key: a price change must not
 *  change which package the customer picked (see PRICE_CHANGED flow). */
export function buildPackageKey(
  offerKey: string,
  pkg: Pick<FarePackage, "fareGroup" | "bookingClass" | "baggageKg" | "cabinBaggageKg"> &
    Partial<Pick<FarePackage, "checkedPieces" | "cabinPieces">>,
): string {
  return sha256Hex(
    stableStringify({
      offerKey,
      fareGroup: pkg.fareGroup,
      bookingClass: pkg.bookingClass,
      baggageKg: pkg.baggageKg,
      cabinBaggageKg: pkg.cabinBaggageKg,
      checkedPieces: pkg.checkedPieces ?? null,
      cabinPieces: pkg.cabinPieces ?? null,
    }),
  );
}

/**
 * Canonical fare-group code from a provider's free-text fareType /
 * groupClass (Airdata: "Economy Lite", "Eco", "SkyBoss", ...).
 * Unknown values fall back to an UPPER_SNAKE form of the raw text so
 * the group stays stable and distinguishable instead of collapsing
 * everything into one bucket.
 */
export function fareGroupCode(raw: string, fallback?: string): string {
  const cleaned = raw.trim().replace(/\s+/g, " ");
  const key = cleaned.toUpperCase();
  const KNOWN: Record<string, string> = {
    "ECONOMY LITE": "ECO_LITE",
    "ECO LIGHT": "ECO_LIGHT",
    "ECONOMY CLASSIC": "ECO_CLASSIC",
    "ECO CLASSIC": "ECO_CLASSIC",
    "ECONOMY FLEX": "ECO_FLEX",
    "ECO FLEX": "ECO_FLEX",
    "ECO SAVER": "ECO_SAVER",
    "ECONOMY SAVER": "ECO_SAVER",
    "ECO PLUS": "ECO_PLUS",
    "ECONOMY PLUS": "ECO_PLUS",
    ECO: "ECO",
    ECONOMY: "ECO",
    DELUXE: "DELUXE",
    SKYBOSS: "SKYBOSS",
    PREMIUM: "PREMIUM",
    BUSINESS: "BUSINESS",
  };
  if (KNOWN[key]) return KNOWN[key];
  if (fallback && fallback.trim()) return fallback.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const snake = key.replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return snake || "UNKNOWN";
}

/** Throw when two offers in one search share an offerKey — the same
 *  normalized itinerary listed twice (e.g. overlapping provider sources). */
export function assertNoDuplicateOfferKeys(
  offers: Pick<FlightOffer, "offerKey" | "offerId">[],
): void {
  const seen = new Map<string, string>();
  for (const o of offers) {
    const prev = seen.get(o.offerKey);
    if (prev !== undefined) {
      throw new NormalizationError(
        `duplicate offerKey ${o.offerKey.slice(0, 12)}… for ${prev} and ${o.offerId}`,
      );
    }
    seen.set(o.offerKey, o.offerId);
  }
}

/** Throw when two packages of one offer share a packageKey or packageId. */
export function assertNoDuplicatePackageKeys(offer: Pick<FlightOffer, "offerId" | "farePackages">): void {
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const p of offer.farePackages) {
    if (keys.has(p.packageKey)) {
      throw new NormalizationError(`duplicate packageKey in offer ${offer.offerId} (package ${p.packageId})`);
    }
    if (ids.has(p.packageId)) {
      throw new NormalizationError(`duplicate packageId ${p.packageId} in offer ${offer.offerId}`);
    }
    keys.add(p.packageKey);
    ids.add(p.packageId);
  }
}
