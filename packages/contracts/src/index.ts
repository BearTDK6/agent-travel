/**
 * Shared contracts between web/api/worker.
 * SystemConfig is stored in PostgreSQL (table `SystemConfig`) and served via
 * GET /api/v1/system-config so the product can run for many users/tenants
 * without hard-coding brand/operations settings (PO decision 2026-12-10).
 * The defaults below are the Muse seed values; the API returns DB values
 * once OTA-004/OTA-005 wire the table up, and the web falls back to these
 * defaults if the config request fails.
 */
export interface SystemConfig {
  version: number;
  brandName: string;
  brandTagline: string;
  logoUrl: string | null;
  primaryColor: string;
  accentColor: string;
  serviceFeeDisplay: "separate" | "included";
  passengerTypesEnabled: { ADT: boolean; CHD: boolean; INF: boolean };
  featuredRoutes: { origin: string; destination: string; roundTrip: boolean }[];
  supportChannelLabel: string;
  supportContactUrl: string | null;
  supportPhone: string | null;
  supportEmail: string | null;
  featureFlags: { hold: boolean; payment: boolean; ticketing: boolean };
  termsVersion: string;
  termsUrl: string | null;
}

export const DEFAULT_SYSTEM_CONFIG: SystemConfig = {
  version: 1,
  brandName: "Muse Travel",
  brandTagline: "Đặt vé máy bay nội địa cùng Muse",
  logoUrl: null,
  primaryColor: "#0B6E63",
  accentColor: "#F26B3A",
  serviceFeeDisplay: "separate",
  passengerTypesEnabled: { ADT: true, CHD: true, INF: true },
  featuredRoutes: [
    { origin: "HAN", destination: "SGN", roundTrip: false },
    { origin: "HAN", destination: "DAD", roundTrip: true },
  ],
  supportChannelLabel: "Hỗ trợ Muse",
  supportContactUrl: null,
  supportPhone: null,
  supportEmail: null,
  featureFlags: { hold: true, payment: false, ticketing: false },
  termsVersion: "2026-12-10",
  termsUrl: null,
};

/** ---- Demo S0 API contract (OTA-003, fixed for FE/BE demo 2026-12-11) ---- */
export type PassengerType = "ADT" | "CHD" | "INF";
export type Scenario =
  | "success" | "price-change" | "lost-response" | "lost-response-unresolved"
  | "sold-out" | "rejected"
  /** OTA-043: outbound held, return refused — multi-PNR partial. */
  | "partial-return-failed"
  /** OTA-RT-01 (#160): outbound held, return outcome unknown — partial. */
  | "partial-return-unknown"
  /** OTA-043: held, but the provider moved the departure time. */
  | "schedule-changed";
export type OrderStatus =
  | "DRAFT"
  | "PENDING"
  | "HELD"
  | "UNKNOWN"
  | "REJECTED"
  /** OTA-032: reconcile by reference stayed inconclusive past the
   *  attempt limit — support owns the order now, do not re-book. */
  | "SUPPORT_REVIEW"
  /** OTA-032: the payment lock / hold deadline passed unpaid. */
  | "EXPIRED"
  /** OTA-043: some legs held, some refused (multi-PNR). Payment is
   *  blocked and support owns the order — never pay for a half trip. */
  | "PARTIAL"
  /** OTA-056: ticket documents verified for every passenger on every
   *  leg. Terminal for hold/retrieve/expiry — never downgraded. */
  | "TICKETED"
  /** #162: Airdata dev book created a DRAFT order awaiting payment
   *  (pay-first flow, verified 2026-12-14): the provider has a
   *  bookingCode but NO PNR and NO hold deadline yet. Never payable
   *  through our payment flow and never presented as HELD. */
  | "AWAITING_PAYMENT";

export interface ApiError {
  code: string;
  message: string;
  traceId: string;
  action: string;
  retryable: boolean;
}
export interface SessionResponse { sessionId: string; csrfToken: string; serverTime: string }
export interface Airport {
  code: string; // IATA, uppercase
  name: string; // Vietnamese name with diacritics
  city: string;
  /** OTA-015 catalog fields; optional so older FE fallbacks stay valid. */
  countryCode?: string;
  timezone?: string; // IANA, e.g. Asia/Ho_Chi_Minh
  active?: boolean;
}
export interface Airline {
  code: string; // IATA designator, uppercase
  name: string;
  countryCode?: string;
  active?: boolean;
}
export interface PassengerCounts { adults: number; children: number; infants: number }
export interface PriceBreakdownLine {
  passengerType: PassengerType;
  count: number;
  unitPriceVnd: number;
  totalVnd: number;
}
export interface FareConditions { refundable: boolean; changeable: boolean; description: string }
/** OTA-RT-01 (#160): pure fare for one direction (no service fee).
 *  totalPriceVnd = sum(priceBreakdown.totalVnd) for that direction. */
export interface DirectionPrice {
  direction: TripDirection;
  totalPriceVnd: number;
  priceBreakdown: PriceBreakdownLine[];
}
export type FareDirectionPrice = DirectionPrice;
/** OTA-017: canonical fare-group code (nhóm giá), e.g. ECO_SAVER, ECO_FLEX.
 *  Distinct from bookingClass: two packages may share a booking class
 *  (VJ120 Eco Light / Eco Plus both "E") but never a fare group + baggage
 *  combination. See docs/normalization.md. */
export interface FarePackage {
  packageId: string;
  /** Content-derived identity: sha256(offerKey + fareGroup + bookingClass
   *  + baggage). Two packages with the same booking class but different
   *  baggage/fare group always get different packageKeys (TC-07). */
  packageKey: string;
  name: string;
  fareGroup: string;
  bookingClass: string;
  baggageKg: number;
  cabinBaggageKg: number;
  /** Checked/cabin pieces, e.g. "1 PCs x 23kg" (OTA-016 §8.2: Airdata
   *  baggageAllowances carry quantity; 0 means no checked baggage). */
  checkedPieces?: number;
  cabinPieces?: number;
  /** OTA-RT-01: sum(directionPrices.totalPriceVnd) + serviceFeeVnd.
   *  The service fee is charged ONCE per ADT/CHD per order, never
   *  per direction. */
  totalPriceVnd: number;
  serviceFeeVnd: number;
  /** Merged by passenger type across every direction. */
  priceBreakdown: PriceBreakdownLine[];
  /** OTA-RT-01: per-direction pure fare; 1 entry (outbound) for OW,
   *  outbound+return for RT. Optional only for legacy snapshots. */
  directionPrices?: DirectionPrice[];
  conditions: FareConditions;
}
/** OTA-017: one leg of an itinerary (chặng). A direct flight has exactly
 *  one segment; a connecting trip has one per leg, in travel order. */
export interface FlightSegment {
  leg: number; // 1-based, in travel order
  airlineCode: string;
  flightNumber: string;
  origin: string;
  destination: string;
  departureAt: string; // ISO 8601 with +07:00 offset
  arrivalAt: string; // ISO 8601 with +07:00 offset
  durationMinutes: number;
  operatingAirlineCode?: string;
  aircraft?: string;
}
/** OTA-RT-01 (#160): only one-way / round-trip are sold; "MC"
 *  (multi-city) is rejected at search time with 400. */
export type TripType = "OW" | "RT";
export type TripDirection = "outbound" | "return";
export type CabinClass = "ECONOMY" | "PREMIUM_ECONOMY" | "BUSINESS" | "FIRST";
/** OTA-RT-01 (#160): one direction of an offer. OW offers carry one
 *  outbound leg; RT offers carry outbound + return. The offer's
 *  top-level flight fields mirror the outbound leg (back-compat). */
export interface OfferLeg {
  direction: TripDirection;
  airlineCode: string;
  airlineName: string;
  flightNumber: string;
  origin: string;
  destination: string;
  departureAt: string;
  arrivalAt: string;
  durationMinutes: number;
  stops: number;
  segments: FlightSegment[];
}
export interface FlightOffer {
  offerId: string;
  /** Content-derived identity: sha256(tripType + direction + cabinClass +
   *  segments). Two rows with the same flight number at different times
   *  always get different offerKeys (TC-06); identical content dedupes. */
  offerKey: string;
  tripType: TripType;
  direction: TripDirection;
  cabinClass: CabinClass;
  airlineCode: string;
  airlineName: string;
  flightNumber: string;
  origin: string;
  destination: string;
  departureAt: string;
  arrivalAt: string;
  durationMinutes: number;
  stops: number;
  /** Ordered legs; segments[0].origin === origin,
   *  segments[last].destination === destination, stops === segments.length - 1.
   *  OTA-RT-01: top-level segments are the OUTBOUND leg's segments. */
  segments: FlightSegment[];
  /** OTA-RT-01: always present — OW 1 outbound leg, RT outbound+return. */
  legs: OfferLeg[];
  farePackages: FarePackage[];
  /** Present on quote/order snapshots: the package the customer selected. */
  selectedPackage?: FarePackage;
}
export interface FlightSearchRequest {
  origin: string;
  destination: string;
  departureDate: string;
  /** OTA-RT-01 (#160): omitted + no returnDate = OW; omitted with
   *  returnDate = RT; OW with returnDate, RT without returnDate, or
   *  any other value (incl. "MC") is a 400. */
  tripType?: "OW" | "RT";
  /** YYYY-MM-DD, >= departureDate (same-day return is valid). */
  returnDate?: string;
  passengers: PassengerCounts;
  scenario?: Scenario;
  /** OTA-021: cabin the customer wants. Optional; when omitted the
   *  provider returns every cabin it has. The fake provider only
   *  generates ECONOMY offers, so other cabins return no offers. */
  cabinClass?: CabinClass;
  /** OTA-021: when true, only non-stop offers (stops === 0) are returned. */
  directOnly?: boolean;
}
export interface FlightSearch {
  searchId: string;
  status: "COMPLETED";
  origin: string;
  destination: string;
  departureDate: string;
  /** OTA-RT-01: resolved trip type; legacy searches read OW / null. */
  tripType: "OW" | "RT";
  returnDate: string | null;
  passengers: PassengerCounts;
  scenario: Scenario;
  /** OTA-018: search-cache expiry (ISO 8601). Reading a search or quoting
   *  from it after this instant returns 410 SEARCH_EXPIRED. */
  expiresAt: string;
  offers: FlightOffer[];
}
export interface FlightQuote {
  quoteId: string;
  status: "ACTIVE" | "PRICE_CHANGED";
  totalPriceVnd: number;
  previousTotalPriceVnd?: number;
  serviceFeeVnd: number;
  expiresAt: string;
  offer: FlightOffer;
  passengers: PassengerCounts;
}
export interface OrderPassenger {
  type: PassengerType;
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  /** OTA-033: infants only — index of the associated adult in the
   *  order's passenger list (each adult carries at most one infant).
   *  Null for ADT/CHD and for orders created before OTA-033. */
  associatedAdultIndex?: number | null;
}
/**
 * OTA-043: one direction of an order as the provider sees it. A
 * round-trip / multi-PNR booking can hold one PNR per direction, so
 * each leg carries its own status/PNR/departure. One-way orders have
 * exactly one outbound leg. departureAt is the CURRENT departure;
 * previousDepartureAt + scheduleChanged record a provider schedule
 * change (payment stays blocked until support/customer accept it).
 */
export type OrderLegStatus = "PENDING" | "HELD" | "REJECTED" | "UNKNOWN" | "AWAITING_PAYMENT";
export interface OrderLeg {
  direction: "outbound" | "return";
  status: OrderLegStatus;
  pnr: string | null;
  /** OTA-RT-01: per-direction hold code (RT: distinct per leg; the
   *  order-level holdCode mirrors outbound). Null unless HELD. */
  holdCode: string | null;
  /** OTA-RT-01: pure fare of this direction (no service fee), when
   *  known — recorded even for REJECTED/UNKNOWN legs. */
  totalPriceVnd: number | null;
  /** OTA-RT-01: HELD leg hold deadline (= order deadline); PARTIAL
   *  keeps it on the held leg. Null for REJECTED/UNKNOWN. */
  holdUntil: string | null;
  /** OTA-RT-01: payment deadline; null while payment is blocked
   *  (PARTIAL) and for REJECTED/UNKNOWN legs. */
  payBy: string | null;
  passengerCount: number;
  departureAt: string | null;
  previousDepartureAt: string | null;
  scheduleChanged: boolean;
  /** Machine-readable refusal reason for a REJECTED leg, else null. */
  reason: string | null;
}
export interface OrderContact { name: string; email: string; phone: string }
/** OTA-RT-01 (#160): fake retrieve comparison — built by the API from
 *  the stored order/legs/offer/passengers after a retrieve has been
 *  applied (lastRetrievedAt non-null). It is NOT a live provider read;
 *  real round-trip UAT stays open in #98 (see docs/round-trip.md). */
export interface RetrieveComparisonSegment {
  flightNumber: string;
  origin: string;
  destination: string;
  departureAt: string;
  arrivalAt: string;
}
export interface RetrieveComparisonLeg {
  direction: TripDirection;
  status: OrderLegStatus;
  pnr: string | null;
  holdCode: string | null;
  totalPriceVnd: number | null;
  departureAt: string | null;
  segments: RetrieveComparisonSegment[];
}
export interface RetrieveComparisonPassenger {
  passengerIndex: number;
  type: PassengerType;
  firstName: string;
  lastName: string;
  directions: string[];
}
export interface RetrieveComparison {
  orderCode: string;
  status: OrderStatus;
  /** True only when every leg is HELD (fake) or AWAITING_PAYMENT
   *  (Airdata dev draft, #162) and bookedTotalPriceVnd ===
   *  totalPriceVnd. */
  matched: boolean;
  /** = Order.lastRetrievedAt. */
  checkedAt: string;
  retrieveVersion: number;
  totalPriceVnd: number;
  serviceFeeVnd: number;
  bookedTotalPriceVnd: number | null;
  legs: RetrieveComparisonLeg[];
  passengers: RetrieveComparisonPassenger[];
}
/**
 * #171: provider QR payment instructions (Airdata Order object).
 * paymentAmountVnd is the provider fare amount encoded in the QR —
 * the amount to transfer; it does NOT include our service fee.
 * Exposed on an order ONLY while AWAITING_PAYMENT (never after
 * paid/held/expired); null for fake/legacy orders.
 */
export interface ProviderPaymentInstructions {
  qrCodeUrl: string;
  bankCode: string | null;
  bankAccountNo: string | null;
  bankAccountName: string | null;
  /** Transfer content the traveller must keep verbatim. */
  paymentCode: string | null;
  paymentAmountVnd: number;
}
export interface Order {
  orderId: string;
  orderCode: string;
  status: OrderStatus;
  totalPriceVnd: number;
  serviceFeeVnd: number;
  holdCode: string | null;
  holdUntil: string | null;
  payBy: string | null;
  /**
   * OTA-030: what the provider actually confirmed at book time. pnr is
   * the provider booking reference (fake mode: deterministic from the
   * hold client_ref, see worker pnrFor); bookedTotalPriceVnd is the
   * confirmed total and priceDeltaVnd = booked − accepted (0 when the
   * provider confirms at the quoted total). All three stay null until
   * the worker records a hold outcome — a DRAFT/PENDING order has none.
   */
  pnr: string | null;
  /** #162: provider draft booking code (Airdata dev, e.g. DRAFT-XXXX)
   *  while the order is AWAITING_PAYMENT — NOT a PNR and NOT a hold
   *  code. Null in fake mode / before book. */
  providerBookingCode?: string | null;
  /** #171: provider paymentStatus (Airdata QR), null for fake. */
  providerPaymentStatus?: string | null;
  /** #171: QR instructions, only while AWAITING_PAYMENT. */
  providerPaymentInstructions?: ProviderPaymentInstructions | null;
  bookedTotalPriceVnd: number | null;
  priceDeltaVnd: number | null;
  passengers: OrderPassenger[];
  contact: OrderContact;
  offer: FlightOffer;
  scenario: Scenario;
  createdAt: string;
  /**
   * OTA-031 (TC-25): version of the provider state last applied to this
   * order (0 = never synced from the source) + wall time of that sync
   * (null = never synced). Stored data vs source sync: lastRetrievedAt
   * null means what you see is only what we stored at book time;
   * non-null means a retrieve confirmed it against the provider at
   * that time. A newer retrieve never lets an older provider event
   * overwrite the order (see docs/retrieve.md).
   */
  retrieveVersion: number;
  lastRetrievedAt: string | null;
  /**
   * OTA-032: deadline of the payment lock taken when the hold was
   * dispatched (= hold deadline). The worker expires HELD/UNKNOWN
   * orders past it (status EXPIRED) instead of locking payment /
   * re-booking forever; null until the hold is dispatched. When the
   * order is escalated to support the lock is released at escalation
   * time and supportEscalatedAt records the hand-off.
   */
  paymentLockExpiresAt: string | null;
  supportEscalatedAt: string | null;
  /** OTA-043: per-direction provider state (multi-PNR). */
  legs: OrderLeg[];
  /** OTA-043: true when payment must not be taken — a PARTIAL order
   *  or a schedule change awaiting acceptance. payBy is null then. */
  paymentBlocked: boolean;
  /** OTA-043: the provider moved a departure time (see legs). */
  scheduleChanged: boolean;
  /** OTA-044: the provider-confirmed total after the hold differs from
   *  the accepted total (priceDeltaVnd <> 0) — payment is blocked and
   *  support resolves the difference; never silently charged. */
  priceMismatch: boolean;
  /** OTA-059: server-derived confirmation stage (money received /
   *  ticketing / ticketed / refund) — see OrderConfirmationSummary. */
  confirmation: OrderConfirmationSummary;
  /** OTA-RT-01: null until a retrieve has been applied
   *  (lastRetrievedAt null), then the comparison snapshot. */
  retrieveComparison: RetrieveComparison | null;
  nextStep: string;
  actions: string[];
}

/**
 * OTA-030: one row of the safe reconciliation log (see
 * docs/booking-reconciliation.md). referenceHash is sha256 of the
 * provider reference (PNR / hold code / client_ref) — the log never
 * stores the reference itself, so it can be matched against provider
 * records by hashing without leaking a usable booking code. priceDeltaVnd
 * is null for outcomes without a confirmed price (UNKNOWN, REJECTED).
 */
export type ReconciliationOutcome = "HELD" | "REJECTED" | "UNKNOWN" | "RECONCILED" | "ESCALATED" | "EXPIRED" | "PARTIAL" | "AWAITING_PAYMENT";
export interface ReconciliationEntry {
  orderId: string;
  commandId: string;
  outcome: ReconciliationOutcome;
  referenceHash: string;
  priceDeltaVnd: number | null;
  checkedAt: string;
  note: string;
}

/**
 * OTA-031 (TC-25): the answer to POST /api/v1/orders/:orderId/retrieve.
 * The re-read is asynchronous — the worker applies the provider state —
 * so this only confirms the request was queued (or an identical one was
 * already pending). Poll GET /orders/:orderId: retrieveVersion /
 * lastRetrievedAt move only when a newer provider state is applied.
 */
export interface RetrieveResponse {
  retrieveId: string;
  orderId: string;
  /** "PENDING" while the worker has not picked the request up. */
  status: "PENDING";
}

/**
 * OTA-040 (TC-26/TC-27): cross-device order lookup by order code or PNR
 * plus the contact on the order, proven with a one-time OTP. The
 * challenge response is deliberately identical whether the code/contact
 * matched an order or not (anti-enumeration): a challengeId is always
 * returned, but only a real match ever sends an OTP, and verifying a
 * decoy challenge fails with the same generic error as a wrong OTP.
 */
export interface OrderLookupChallengeRequest {
  /** Order code (OTAxxxxxx) or provider PNR, case-insensitive. */
  code: string;
  /** Contact email or phone exactly as given on the order. */
  contact: string;
}
export interface OrderLookupChallengeResponse {
  challengeId: string;
  /** OTP expiry (5 minutes); same shape for decoy challenges. */
  expiresAt: string;
  /** Generic message — never confirms that an order exists. */
  message: string;
}
export interface OrderLookupVerifyRequest {
  challengeId: string;
  otp: string;
}
/** A short-lived, read-only grant for exactly one order. */
export interface OrderLookupVerifyResponse {
  /** Bearer token for header `x-lookup-grant`; stored hashed server-side. */
  grant: string;
  expiresAt: string;
  scope: "ORDER_READ";
  orderCode: string;
}
/**
 * The limited view a lookup grant may read: status, itinerary and
 * totals, passenger names (no dates of birth), masked contact. No
 * write actions — booking/payment/retrieve stay with the owning
 * session (or later sprints' own authorisation).
 */
/**
 * OTA-053 (#54): one payment transaction for a HELD order — the answer
 * to POST /api/v1/orders/:orderId/payment-transactions. The endpoint
 * exists only when the deployment runs a fake gateway
 * (PAYMENT_GATEWAY_MODE=fake, never in production); otherwise it 404s
 * like any unknown route and no money can move (OTA-045 guard and the
 * SystemConfig payment/ticketing flags are unchanged by this type).
 *
 * amountVnd is the server-side order snapshot total — the client never
 * supplies an amount. One OPEN transaction per order: a second tab /
 * retry reuses it (reused=true, HTTP 200) instead of opening a second
 * payable session; an expired OPEN transaction is marked EXPIRED and a
 * fresh one created. expiresAt is the earlier of creation + 15 minutes
 * and the payment deadline (payBy ?? holdUntil) minus a 10-minute
 * safety buffer, so a gateway session can never outlive the hold.
 * redirectUrl points at the fake gateway (.invalid — never a real
 * collection page) until a real gateway contract/sandbox exists.
 *
 * OTA-054 (#55): a signature-verified IPN callback moves OPEN to PAID
 * or FAILED exactly once (repeats are idempotent, conflicts never flip
 * a terminal state); gatewayTransactionId/resultAt record that result.
 * The order itself is NOT ticketed by an IPN — that is OTA-056.
 *
 * OTA-055 (#56): a verified PAID result that arrives after the
 * transaction expired (late IPN, or a staff-run signed gateway query
 * when the IPN was lost) becomes LATE_PAID and opens an unassigned
 * support case instead of ticketing; recorded refunds that cover the
 * full amount move PAID/LATE_PAID to REFUNDED (partial refunds keep
 * the paid status). See docs/payment-reconciliation.md.
 */
export type PaymentTransactionStatus =
  | "OPEN" | "EXPIRED" | "PAID" | "FAILED" | "LATE_PAID" | "REFUNDED";
export interface PaymentTransaction {
  paymentTransactionId: string;
  orderId: string;
  /** Server snapshot total (Order.totalPriceVnd), integer VND. */
  amountVnd: number;
  currency: "VND";
  status: PaymentTransactionStatus;
  /** Only the fake gateway exists; a real one widens this union. */
  gateway: "fake";
  redirectUrl: string;
  expiresAt: string;
  createdAt: string;
  /** OTA-054: gateway reference from the verified IPN, else null. */
  gatewayTransactionId: string | null;
  /** OTA-054: when the verified IPN result was recorded, else null. */
  resultAt: string | null;
  /** True when an existing OPEN transaction was returned as-is. */
  reused: boolean;
}

/**
 * OTA-054 (#55): fake-gateway IPN (server-to-server payment
 * notification), POST /api/v1/payment-gateway/ipn. Exists only when
 * PAYMENT_GATEWAY_MODE=fake (never production); otherwise 404. No
 * session/CSRF — `signature` is HMAC-SHA256 (hex) over the canonical
 * string "v1\nmerchantId\npaymentTransactionId\ngatewayTransactionId\n
 * amountVnd\ncurrency\nstatus" keyed by PAYMENT_GATEWAY_SECRET; see
 * docs/payment-ipn.md. amountVnd/currency must match the server-side
 * transaction snapshot exactly or the callback is rejected unchanged.
 */
export type PaymentIpnStatus = "PAID" | "FAILED";
export interface PaymentIpnRequest {
  merchantId: string;
  /** Our PaymentTransaction.paymentTransactionId (reconciliation code). */
  paymentTransactionId: string;
  /** The gateway's own transaction reference. */
  gatewayTransactionId: string;
  amountVnd: number;
  currency: string;
  status: PaymentIpnStatus;
  /** HMAC-SHA256 hex over the canonical string (see above). */
  signature: string;
}
/** IPN acknowledgement. duplicate=true: this exact callback was
 *  already applied — no second event, no second effect. status echoes
 *  the gateway result (PAID/FAILED); a late PAID is stored as
 *  LATE_PAID on the transaction (OTA-055) but still acknowledged PAID
 *  so the gateway stops retrying. */
export interface PaymentIpnResponse {
  received: true;
  paymentTransactionId: string;
  status: PaymentIpnStatus;
  duplicate: boolean;
}

/**
 * OTA-055 (#56): staff reconciliation when the IPN was lost —
 * POST /api/v1/support/orders/:orderId/payment-reconciliation
 * (assignee-or-lead, fake gateway only, otherwise 404). The body is
 * the gateway query result, signed with the same canonical-v1 HMAC
 * scheme as the IPN (the fake gateway's signed query response; a real
 * gateway replaces this with its own query API post OTA-051). The
 * browser return URL never changes state — only this verified result
 * (or a verified IPN) records PAID/FAILED/LATE_PAID.
 */
export type PaymentReconciliationRequest = PaymentIpnRequest;
export interface PaymentReconciliationResponse {
  received: true;
  orderId: string;
  paymentTransactionId: string;
  /** Stored transaction status after reconciliation (LATE_PAID when
   *  the verified PAID arrived after expiry). */
  status: PaymentTransactionStatus;
  duplicate: boolean;
}

/**
 * OTA-055 (#56): one recorded refund —
 * POST /api/v1/support/orders/:orderId/payment-refunds
 * (assignee-or-lead, Idempotency-Key required, fake gateway only).
 * Recording only: no money moves through this API (no real gateway
 * exists yet, OTA-051); evidenceRef is an opaque evidence code, never
 * customer data. Partial refunds are allowed; the cumulative total
 * may not exceed the transaction amount, and reaching 100% moves the
 * transaction to REFUNDED.
 */
export type PaymentRefundReason =
  | "LATE_PAYMENT" | "CUSTOMER_REQUEST" | "DUPLICATE_PAYMENT"
  | "SERVICE_FAILURE" | "OTHER";
export interface PaymentRefundRequest {
  paymentTransactionId: string;
  /** Positive integer VND, cumulative total capped at the paid amount. */
  amountVnd: number;
  reason: PaymentRefundReason;
  /** Opaque evidence reference (safe charset, no PII). */
  evidenceRef: string;
}
export interface PaymentRefund {
  refundId: string;
  paymentTransactionId: string;
  orderId: string;
  amountVnd: number;
  currency: "VND";
  reason: PaymentRefundReason;
  evidenceRef: string;
  /** Staff id that recorded the refund. */
  recordedBy: string;
  createdAt: string;
}
export interface PaymentRefundResponse {
  refund: PaymentRefund;
  /** True when the Idempotency-Key replayed an earlier recording. */
  duplicate: boolean;
  /** Transaction status after recording (REFUNDED at 100%). */
  transactionStatus: PaymentTransactionStatus;
  /** Cumulative recorded refund total for the transaction, VND. */
  refundedTotalVnd: number;
  /** Always true: this records a refund, it does not move money. */
  recordedOnly: true;
}

/**
 * OTA-058 (#59): minimal read-only payment status for the customer
 * payment screen — GET /api/v1/orders/:orderId/payment-status
 * (owning session only, wrong session 404s like the order itself).
 * Reading needs no gateway mode: it only reports what a verified
 * result already recorded, so it stays available while collection
 * is off. Deliberately NO redirectUrl / gatewayTransactionId /
 * paymentTransactionId here — the redirect is handed out only by
 * the create/reuse POST, and gateway references stay server-side.
 * status null = no transaction was ever opened for the order (the
 * other fields are null too). An OPEN transaction past expiresAt
 * is reported EXPIRED, derived at read time; the stored row is not
 * rewritten by a read. serverTime lets the client count down
 * against the server clock, not the device clock.
 */
export interface PaymentStatusSummary {
  status: PaymentTransactionStatus;
  /** Server snapshot amount of the transaction, integer VND. */
  amountVnd: number;
  currency: "VND";
  expiresAt: string;
  /** When the verified result was recorded, else null. */
  resultAt: string | null;
}
export interface PaymentStatusResponse {
  status: PaymentTransactionStatus | null;
  amountVnd: number | null;
  currency: "VND" | null;
  expiresAt: string | null;
  resultAt: string | null;
  serverTime: string;
}

/**
 * OTA-059 (#60): customer confirmation summary — the one place the
 * FE reads "where is my money / ticket". `stage` is derived by the
 * SERVER from the order status, the latest payment transaction,
 * recorded refunds and the latest ticketing attempt; the client
 * never derives it from a return URL or query parameter.
 * - awaiting-payment: no verified payment recorded yet.
 * - payment-received: PAID recorded, ticketing not started/failed.
 * - ticketing: an attempt is ISSUING or UNKNOWN (outcome unproven).
 * - ticketed: documents verified for every passenger x leg.
 * - refund-processing: a partial refund is recorded (OTA-055
 *   recordedOnly — recording is not proof money reached the bank).
 * - refunded: recorded refunds cover the full paid amount.
 * - late-payment-support: LATE_PAID, support owns reconciliation.
 * `documents` is non-empty only when a ticket was actually issued
 * (stage ticketed, or a refund stage recorded after ticketing, #423)
 * and masked (***last4);
 * there is deliberately NO itinerary/public link, redirect URL,
 * gateway reference, refund evidenceRef or staff id here — the
 * signed itinerary link travels only via the registered contact
 * channel (OTA-057). See docs/confirmation-screen.md.
 */
export type OrderConfirmationStage =
  | "awaiting-payment" | "payment-received" | "ticketing" | "ticketed"
  | "refund-processing" | "refunded" | "late-payment-support";
export interface OrderConfirmationSummary {
  stage: OrderConfirmationStage;
  /** Latest payment transaction, minimised (OTA-058 shape) or null. */
  payment: PaymentStatusSummary | null;
  /** Cumulative recorded refund total for the order, integer VND
   *  (gateway refunds + recorded manual agency refunds, #349). */
  refundedTotalVnd: number;
  /** #349: part of refundedTotalVnd recorded as manual agency
   *  refund for provider-QR money; 0/absent for gateway-only. */
  agencyRefundedTotalVnd?: number;
  /** Latest ticketing attempt state, customer-worded. */
  ticketingStatus: "not-started" | "processing" | "unknown" | "ticketed" | "failed";
  /** Verified documents per passenger x leg; only when a ticket was
   *  issued (incl. a later refund stage, #423), masked ***last4. */
  documents: TicketDocument[];
}

export interface OrderLookupOrderView {
  orderCode: string;
  status: OrderStatus;
  totalPriceVnd: number;
  serviceFeeVnd: number;
  bookedTotalPriceVnd: number | null;
  holdUntil: string | null;
  payBy: string | null;
  pnr: string | null;
  /** #171: provider paymentStatus (Airdata QR), null for fake. */
  providerPaymentStatus?: string | null;
  /** #171: QR instructions, only while AWAITING_PAYMENT. */
  providerPaymentInstructions?: ProviderPaymentInstructions | null;
  passengers: { type: PassengerType; firstName: string; lastName: string }[];
  contactMasked: string;
  offer: FlightOffer;
  createdAt: string;
  /** OTA-043: leg state without PNRs (the top-level pnr stays the
   *  outbound reference); paymentBlocked/scheduleChanged mirror Order. */
  legs: {
    direction: "outbound" | "return";
    status: OrderLegStatus;
    passengerCount: number;
    departureAt: string | null;
    previousDepartureAt: string | null;
    scheduleChanged: boolean;
  }[];
  paymentBlocked: boolean;
  scheduleChanged: boolean;
  /** OTA-044: mirrors Order.priceMismatch. */
  priceMismatch: boolean;
  /** OTA-058: latest payment transaction, read-only summary (same
   *  minimised shape as payment-status; null = never opened). The
   *  lookup grant can see it but never pay from here. */
  paymentStatus: PaymentStatusSummary | null;
  /** OTA-059: same confirmation summary as the owning-session view,
   *  read-only here; documents stay masked, no public link. */
  confirmation: OrderConfirmationSummary;
  nextStep: string;
  actions: string[];
}

/**
 * OTA-056 (#57): staff-assisted ticket issuance —
 * POST /api/v1/support/orders/:orderId/ticketing (assignee-or-lead,
 * Idempotency-Key required) and .../ticketing/reconcile. Exists only
 * with TICKETING_MODE=fake outside production; otherwise both 404
 * like unknown routes and the SystemConfig ticketing flag stays off
 * (no agency/BGT ticketing right yet, OTA-045/051). Exactly one
 * initiator may claim an order: a second initiation while an attempt
 * is ISSUING/UNKNOWN/TICKETED is a 409 and never calls the provider.
 * A provider timeout leaves the attempt UNKNOWN — reconcile queries
 * the provider by attempt reference before any retry, and only a
 * definitive NOT_ISSUED answer frees a new initiation. The order
 * becomes TICKETED only after documents verify for every passenger
 * on every leg; document numbers are never returned in full (masked
 * last-4 only, hash stored server-side). See docs/ticketing.md.
 */
export type TicketingAttemptStatus =
  | "ISSUING" | "UNKNOWN" | "TICKETED" | "FAILED";
export interface TicketingRequest {
  /** The PAID payment transaction funding this issuance. */
  paymentTransactionId: string;
}
export interface TicketingReconcileRequest {
  /** Attempt to reconcile; omitted = latest active/ticketed attempt. */
  attemptId?: string;
}
export interface TicketDocument {
  /** 0-based index into Order.passengers. */
  passengerIndex: number;
  direction: "outbound" | "return";
  /** Masked document reference, e.g. "***4821" — never the full number. */
  documentMasked: string;
  status: "ISSUED";
}
export interface TicketingResponse {
  attemptId: string;
  orderId: string;
  paymentTransactionId: string;
  status: TicketingAttemptStatus;
  /** Only the fake provider exists; a real one widens this union. */
  provider: "fake";
  /** Verified documents; non-empty only when status is TICKETED. */
  documents: TicketDocument[];
  /** True when an Idempotency-Key replay / already-terminal attempt
   *  was returned without calling the provider again. */
  duplicate: boolean;
  /** RECONCILE: query the provider before anything else (UNKNOWN).
   *  RETRY_WITH_NEW_KEY: definitively not issued, a fresh initiation
   *  is safe. NONE: ticketed. */
  nextAction: "NONE" | "RECONCILE" | "RETRY_WITH_NEW_KEY";
  createdAt: string;
  updatedAt: string;
}

/**
 * OTA-060 (#61): operations queues on the support console — see
 * docs/support-console.md. The server derives `operations` for every
 * support list/detail row from recorded facts only (payment
 * transactions, recorded refunds, latest ticketing attempt, order
 * flags); the client never derives queue membership itself.
 * - queue "paid-not-ticketed": money collected (PAID or LATE_PAID,
 *   not yet fully refunded) and no verified ticket documents yet.
 * - queue "discrepancy": at least one discrepancyReasons entry needs
 *   staff attention (late payment, partial refund, price/schedule/
 *   payment block, ticketing UNKNOWN/FAILED, PAID money that cannot
 *   be ticketed as-is, duplicate collection, full refund on a
 *   ticketed order).
 * GET /api/v1/support/orders accepts `queue` with exactly those two
 * values, combinable with code/status/assignee/createdFrom/createdTo.
 * `actions` grows beyond claim/note/sync/release only while the
 * matching fake mode is enabled AND the order is eligible:
 * record-refund (fake gateway, PAID/LATE_PAID with refundable
 * remainder, order not TICKETED), issue-ticket (TICKETING_MODE=fake,
 * OTA-056 eligibility), reconcile-ticketing (TICKETING_MODE=fake,
 * latest attempt UNKNOWN). Disabled modes keep the endpoints 404.
 * paymentTransactionId / attemptId are present ONLY when the matching
 * action is offered to the authenticated staff member — they are the
 * handles those writes require, never gateway references. There is
 * deliberately NO gatewayTransactionId, redirectUrl, raw refund
 * evidenceRef, full PNR or full document number here; documents are
 * ***last4 and only when ticketed.
 */
export type SupportQueue = "paid-not-ticketed" | "discrepancy";
export type SupportDiscrepancyReason =
  | "LATE_PAID" | "PARTIAL_REFUND" | "PRICE_MISMATCH"
  | "SCHEDULE_CHANGED" | "PAYMENT_BLOCKED" | "TICKETING_UNKNOWN"
  | "TICKETING_FAILED" | "PAID_NOT_TICKETABLE" | "DUPLICATE_PAYMENT"
  | "REFUNDED_AFTER_TICKETING"
  /** #171: AWAITING_PAYMENT past the provider payment deadline —
   *  staff must re-check with the provider (a QR paid just before
   *  the deadline may not be recorded yet) instead of the order
   *  sitting invisible outside every queue. */
  | "AWAITING_PAYMENT_EXPIRED"
  /** #171: provider paymentStatus is PAID-like but the order is not
   *  HELD with a PNR (and not TICKETED) — the agency/airline took the
   *  QR money without a confirmed hold, so staff must re-check
   *  (retrieve) / handle manually via the agency and never collect
   *  again. No amount is asserted: providerPaidAmountVnd stays 0
   *  until HELD + PNR confirms what the agency holds. */
  | "PROVIDER_PAID_NOT_HELD";
export type SupportPaymentState =
  | "none" | "open" | "expired" | "failed"
  | "paid" | "late-paid" | "partially-refunded" | "refunded"
  /** #171: provider paymentStatus is PAID-like but the order is not
   *  HELD with a PNR (and not TICKETED) — the agency/airline took the
   *  QR money without a confirmed hold. Never read as "none"/"open":
   *  staff must not collect again. No amount is asserted
   *  (providerPaidAmountVnd stays 0 until HELD + PNR). */
  | "provider-paid-not-held";
export type SupportTicketingState =
  | "not-started" | "issuing" | "unknown" | "failed" | "ticketed";
export type SupportAction =
  | "claim" | "note" | "sync" | "release"
  | "record-refund" | "issue-ticket" | "reconcile-ticketing"
  /** #171: record a manual agency cancel/refund outcome (evidence
   *  only — no cancel/refund API exists, no money moves here). */
  | "record-agency-refund";
/** #171: outcome of the manual agency cancel/refund, as reported by
 *  the agency and recorded by staff. */
export type AgencyRefundOutcome =
  | "REQUESTED" | "APPROVED" | "REFUNDED" | "REJECTED";
export interface SupportOperations {
  queues: SupportQueue[];
  discrepancyReasons: SupportDiscrepancyReason[];
  payment: {
    state: SupportPaymentState;
    /** Sum of PAID/LATE_PAID/REFUNDED transaction amounts, VND, plus
     *  any providerPaidAmountVnd below (never both rails at once). */
    paidAmountVnd: number;
    /** #171: amount the provider/agency collected itself (Airdata QR,
     *  no gateway transaction); 0/absent for gateway-collected orders.
     *  > 0 means cancel/refund is manual via the agency — there is no
     *  gateway record-refund for this money; staff record the agency
     *  outcome via the record-agency-refund action instead. */
    providerPaidAmountVnd?: number;
    /** #171 detail view only: recorded manual agency refund summary
     *  parsed from structured support notes. Never carries the
     *  evidenceRef. Absent on list rows and gateway orders. */
    agencyRefund?: {
      /** Sum of recorded REFUNDED outcomes, VND. */
      recordedRefundedVnd: number;
      /** providerPaidAmountVnd - recordedRefundedVnd, floored at 0. */
      remainingVnd: number;
      latestOutcome: AgencyRefundOutcome | null;
      latestAmountVnd: number | null;
      latestAt: string | null;
    };
    /** Cumulative recorded refunds for the order, VND. */
    refundedTotalVnd: number;
    /** paidAmountVnd - refundedTotalVnd, floored at 0. */
    refundableVnd: number;
    /** When the (latest) collected result was recorded, else null. */
    resultAt: string | null;
    /** Only with record-refund in actions: the transaction the
     *  refund recording must name. */
    paymentTransactionId?: string;
  };
  ticketing: {
    state: SupportTicketingState;
    /** Masked ***last4 documents; non-empty only when ticketed. */
    documents: TicketDocument[];
    /** Only with reconcile-ticketing in actions. */
    attemptId?: string;
    /** Only with issue-ticket in actions: the PAID transaction the
     *  issuance must name (may differ from the refund candidate when
     *  duplicate collection happened). */
    paymentTransactionId?: string;
  };
}
