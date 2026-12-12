import type { CabinClass } from "@ota/contracts";

export type Scenario = "success" | "price-change" | "lost-response" | "sold-out" | "rejected" | "partial-return-failed" | "schedule-changed";
export type PassengerType = "ADT" | "CHD" | "INF";
export type { CabinClass } from "@ota/contracts";

export interface Airport { code: string; name: string; city: string }
export interface PassengerCounts { adults: number; children: number; infants: number }

export interface PriceBreakdownLine {
  passengerType: PassengerType; count: number; unitPriceVnd: number; totalVnd: number;
}
export interface FareConditions { refundable: boolean; changeable: boolean; description?: string }
export interface FarePackage {
  packageId: string; name: string; bookingClass: string;
  baggageKg: number; cabinBaggageKg: number;
  totalPriceVnd: number; serviceFeeVnd: number;
  priceBreakdown: PriceBreakdownLine[]; conditions: FareConditions;
}
export interface Offer {
  offerId: string; airlineCode: string; airlineName: string; flightNumber: string;
  origin: string; destination: string;
  departureAt: string; arrivalAt: string; durationMinutes: number; stops: number;
  /** OTA-021: cabin of this offer (API always sends it); the search form
   *  filters on it, so the web type keeps it instead of dropping it. */
  cabinClass?: CabinClass;
  farePackages: FarePackage[];
  /** OTA-034: on quote/order snapshots, the package as priced by the
   *  quote (after a price change this differs from the search package). */
  selectedPackage?: FarePackage;
}
export interface SearchResult { searchId: string; status: string; offers: Offer[] }
export interface Quote {
  quoteId: string; status: "ACTIVE" | "PRICE_CHANGED" | string;
  totalPriceVnd: number; previousTotalPriceVnd?: number; serviceFeeVnd: number;
  expiresAt: string; offer?: Offer; passengers?: PassengerCounts;
}
export interface PassengerInput {
  type: PassengerType; firstName: string; lastName: string; dateOfBirth: string;
  /** OTA-033: infants only — index (in the passenger list) of the adult
   *  travelling with this infant. Null/absent for ADT/CHD. */
  associatedAdultIndex?: number | null;
}
export interface ContactInput { name: string; email: string; phone: string }
export interface Order {
  orderId: string; orderCode?: string;
  status: "DRAFT" | "PENDING" | "HELD" | "UNKNOWN" | string;
  totalPriceVnd?: number; serviceFeeVnd?: number;
  holdCode?: string | null; holdUntil?: string | null; payBy?: string | null;
  // OTA-030: provider confirmation (null until the worker books).
  pnr?: string | null; bookedTotalPriceVnd?: number | null; priceDeltaVnd?: number | null;
  // OTA-031: versioned sync state (0 / null = never synced from the provider).
  retrieveVersion?: number; lastRetrievedAt?: string | null;
  // OTA-032: payment-lock deadline + support hand-off.
  paymentLockExpiresAt?: string | null; supportEscalatedAt?: string | null;
  // OTA-043: per-direction state + payment block (PARTIAL/schedule).
  legs?: { direction: string; status: string; pnr?: string | null;
    passengerCount: number; departureAt?: string | null;
    previousDepartureAt?: string | null; scheduleChanged: boolean }[];
  paymentBlocked?: boolean; scheduleChanged?: boolean; priceMismatch?: boolean;
  passengers?: PassengerInput[]; contact?: ContactInput;
  offer?: Offer | null; scenario?: string; nextStep?: string; actions?: string[];
}

/** OTA-046: order-lookup wire types (mirror @ota/contracts OTA-040). */
export interface LookupChallenge { challengeId: string; expiresAt: string; message: string }
export interface LookupGrant { grant: string; expiresAt: string; scope: "ORDER_READ"; orderCode: string }
export interface LookupOrderView {
  orderCode: string; status: string;
  totalPriceVnd: number; serviceFeeVnd: number;
  bookedTotalPriceVnd: number | null;
  holdUntil: string | null; payBy: string | null; pnr: string | null;
  passengers: { type: PassengerType; firstName: string; lastName: string }[];
  contactMasked: string;
  offer: Offer; createdAt: string;
  legs: { direction: string; status: string; passengerCount: number;
    departureAt: string | null; previousDepartureAt: string | null;
    scheduleChanged: boolean }[];
  paymentBlocked: boolean; scheduleChanged: boolean; priceMismatch: boolean;
  nextStep: string; actions: string[];
}
