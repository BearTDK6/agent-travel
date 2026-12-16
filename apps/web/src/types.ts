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

/** OTA-RT-01 (#160): round-trip wire types, mirrored from the agreed
 *  contract spec (the contracts package in this worktree predates it,
 *  so nothing is imported from @ota/contracts for these). Prices and
 *  deadlines are always the BE's numbers — the FE only displays them. */
export type TripType = "OW" | "RT";
export type Direction = "outbound" | "return";
export interface OfferLegSegment {
  flightNumber?: string; origin: string; destination: string;
  departureAt: string; arrivalAt: string;
}
export interface OfferLeg {
  direction: Direction; airlineCode: string; airlineName: string;
  flightNumber: string; origin: string; destination: string;
  departureAt: string; arrivalAt: string;
  durationMinutes: number; stops: number;
  segments?: OfferLegSegment[];
}
/** Pure fare (before the service fee) for one direction of a package.
 *  Package total = sum of the direction fares + serviceFeeVnd, and the
 *  fee is charged once per passenger per order (BE rule). */
export interface DirectionPrice {
  direction: Direction; totalPriceVnd: number;
  priceBreakdown: PriceBreakdownLine[];
}
export interface FarePackage {
  packageId: string; name: string; bookingClass: string;
  baggageKg: number; cabinBaggageKg: number;
  totalPriceVnd: number; serviceFeeVnd: number;
  priceBreakdown: PriceBreakdownLine[]; conditions: FareConditions;
  /** OTA-RT-01: per-direction pure fares (RT packages; OW may carry a
   *  single outbound entry or none on older payloads). */
  directionPrices?: DirectionPrice[];
}
export interface Offer {
  offerId: string; airlineCode: string; airlineName: string; flightNumber: string;
  origin: string; destination: string;
  departureAt: string; arrivalAt: string; durationMinutes: number; stops: number;
  /** OTA-021: cabin of this offer (API always sends it); the search form
   *  filters on it, so the web type keeps it instead of dropping it. */
  cabinClass?: CabinClass;
  /** OTA-RT-01: "RT" offers carry two legs (outbound + return); the
   *  top-level fields above always describe the outbound leg. Absent
   *  on pre-RT payloads, which are one-way by definition. */
  tripType?: TripType;
  legs?: OfferLeg[];
  farePackages: FarePackage[];
  /** OTA-034: on quote/order snapshots, the package as priced by the
   *  quote (after a price change this differs from the search package). */
  selectedPackage?: FarePackage;
}
export interface SearchResult {
  searchId: string; status: string; offers: Offer[];
  /** OTA-RT-01: echoed by the API; returnDate only for RT searches. */
  tripType?: TripType; returnDate?: string | null;
}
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
/** OTA-043 per-direction order state; OTA-RT-01 adds the per-leg hold
 *  code, pure fare and deadlines (all nullable until the provider
 *  confirms that leg). */
export interface OrderLeg {
  direction: string; status: string; pnr?: string | null;
  passengerCount: number; departureAt?: string | null;
  previousDepartureAt?: string | null; scheduleChanged: boolean;
  holdCode?: string | null; totalPriceVnd?: number | null;
  holdUntil?: string | null; payBy?: string | null;
}
/** OTA-RT-01: provider Retrieve comparison for the order owner —
 *  null until the order has been retrieved. Carries no contact/PII
 *  beyond the passenger names already shown on the order screen. */
export interface RetrieveComparisonLeg {
  direction: string; status: string;
  pnr: string | null; holdCode: string | null;
  totalPriceVnd: number | null; departureAt: string | null;
  segments: { flightNumber: string; origin: string; destination: string;
    departureAt: string; arrivalAt: string }[];
}
export interface RetrieveComparison {
  orderCode: string; status: string; matched: boolean;
  checkedAt: string; retrieveVersion: number;
  totalPriceVnd: number; serviceFeeVnd: number;
  bookedTotalPriceVnd: number | null;
  legs: RetrieveComparisonLeg[];
  passengers: { passengerIndex: number; type: PassengerType;
    firstName: string; lastName: string; directions: string[] }[];
}
/** #171: provider QR payment instructions (mirror @ota/contracts).
 *  paymentAmountVnd is the amount encoded in the QR — the amount to
 *  transfer; it does NOT include our service fee. The API sends it
 *  only while AWAITING_PAYMENT. */
export interface ProviderPaymentInstructions {
  qrCodeUrl: string;
  bankCode: string | null;
  bankAccountNo: string | null;
  bankAccountName: string | null;
  paymentCode: string | null;
  paymentAmountVnd: number;
}
export interface Order {
  orderId: string; orderCode?: string;
  status: "DRAFT" | "PENDING" | "HELD" | "UNKNOWN" | string;
  totalPriceVnd?: number; serviceFeeVnd?: number;
  holdCode?: string | null; holdUntil?: string | null; payBy?: string | null;
  // OTA-030: provider confirmation (null until the worker books).
  pnr?: string | null; providerBookingCode?: string | null; providerPaymentStatus?: string | null;
  providerPaymentInstructions?: ProviderPaymentInstructions | null;
  bookedTotalPriceVnd?: number | null; priceDeltaVnd?: number | null;
  // OTA-031: versioned sync state (0 / null = never synced from the provider).
  retrieveVersion?: number; lastRetrievedAt?: string | null;
  // OTA-032: payment-lock deadline + support hand-off.
  paymentLockExpiresAt?: string | null; supportEscalatedAt?: string | null;
  // OTA-043: per-direction state + payment block (PARTIAL/schedule).
  // OTA-RT-01: each leg also carries holdCode/totalPriceVnd/holdUntil/payBy.
  legs?: OrderLeg[];
  paymentBlocked?: boolean; scheduleChanged?: boolean; priceMismatch?: boolean;
  /** OTA-RT-01: Retrieve comparison; null/absent = never retrieved. */
  retrieveComparison?: RetrieveComparison | null;
  /** OTA-059: server-derived confirmation summary (optional so older
   *  fixtures still typecheck; the API always sends it). */
  confirmation?: OrderConfirmationSummary;
  passengers?: PassengerInput[]; contact?: ContactInput;
  offer?: Offer | null; scenario?: string; nextStep?: string; actions?: string[];
}

/** OTA-058: payment wire types (mirror @ota/contracts OTA-053/058).
 *  The create/reuse POST is the only response carrying redirectUrl;
 *  the payment-status read is minimised on purpose (no redirect, no
 *  gateway reference, no transaction id). */
export type PaymentTransactionStatus =
  | "OPEN" | "EXPIRED" | "PAID" | "FAILED" | "LATE_PAID" | "REFUNDED";
export interface PaymentTransaction {
  paymentTransactionId: string; orderId: string;
  amountVnd: number; currency: "VND";
  status: PaymentTransactionStatus; gateway: "fake";
  redirectUrl: string; expiresAt: string; createdAt: string;
  gatewayTransactionId: string | null; resultAt: string | null;
  reused: boolean;
}
export interface PaymentStatusSummary {
  status: PaymentTransactionStatus;
  amountVnd: number; currency: "VND";
  expiresAt: string; resultAt: string | null;
}
export interface PaymentStatusResponse {
  status: PaymentTransactionStatus | null;
  amountVnd: number | null; currency: "VND" | null;
  expiresAt: string | null; resultAt: string | null;
  serverTime: string;
}

/** OTA-059: confirmation wire types (mirror @ota/contracts).
 *  `stage` is derived by the server — the FE never derives it from
 *  a return URL/query. Documents are masked (***last4) and present
 *  only when a ticket was issued (incl. a later refund stage, #423);
 * there is no public itinerary link here. */
export type OrderConfirmationStage =
  | "awaiting-payment" | "payment-received" | "ticketing" | "ticketed"
  | "refund-processing" | "refunded" | "late-payment-support";
export interface TicketDocumentSummary {
  passengerIndex: number;
  direction: "outbound" | "return";
  documentMasked: string;
  status: "ISSUED";
}
export interface OrderConfirmationSummary {
  stage: OrderConfirmationStage;
  payment: PaymentStatusSummary | null;
  refundedTotalVnd: number;
  agencyRefundedTotalVnd?: number;
  ticketingStatus: "not-started" | "processing" | "unknown" | "ticketed" | "failed";
  documents: TicketDocumentSummary[];
}

/** OTA-046: order-lookup wire types (mirror @ota/contracts OTA-040). */
export interface LookupChallenge { challengeId: string; expiresAt: string; message: string }
export interface LookupGrant { grant: string; expiresAt: string; scope: "ORDER_READ"; orderCode: string }
export interface LookupOrderView {
  orderCode: string; status: string;
  totalPriceVnd: number; serviceFeeVnd: number;
  bookedTotalPriceVnd: number | null;
  holdUntil: string | null; payBy: string | null; pnr: string | null;
  providerPaymentStatus?: string | null;
  providerPaymentInstructions?: ProviderPaymentInstructions | null;
  passengers: { type: PassengerType; firstName: string; lastName: string }[];
  contactMasked: string;
  offer: Offer; createdAt: string;
  legs: OrderLeg[];
  paymentBlocked: boolean; scheduleChanged: boolean; priceMismatch: boolean;
  /** OTA-058: read-only payment summary (null = never opened).
   *  Optional here so older fixtures/payloads still typecheck; the
   *  API always sends it. */
  paymentStatus?: PaymentStatusSummary | null;
  /** OTA-059: confirmation summary, read-only in the lookup view. */
  confirmation?: OrderConfirmationSummary;
  nextStep: string; actions: string[];
}

/** OTA-047: support console wire types (mirror the OTA-042 masked view
 *  in docs/support-console.md). Everything here is already masked by
 *  the API.
 *
 *  OTA-060: `operations` is derived by the SERVER (queues, discrepancy
 *  reasons, collected/refunded amounts, ticketing state, masked
 *  documents); the FE renders it and the `actions` the server offers
 *  — record-refund / issue-ticket / reconcile-ticketing appear only
 *  while the matching fake mode is enabled and the order is eligible,
 *  and the transaction/attempt id rides along only with its action.
 *  No gateway reference, redirect URL, raw refund evidence or full
 *  document number ever reaches this type. */
export type SupportAction =
  | "claim" | "note" | "sync" | "release"
  | "record-refund" | "issue-ticket" | "reconcile-ticketing"
  /** #171: record manual agency refund outcome (evidence only). */
  | "record-agency-refund";
/** #171: manual agency cancel/refund outcome recorded by staff. */
export type AgencyRefundOutcome =
  | "REQUESTED" | "APPROVED" | "REFUNDED" | "REJECTED";
export interface SupportAgencyRefundResponse {
  agencyRefund: {
    noteId: string; orderId: string; outcome: AgencyRefundOutcome;
    amountVnd: number; agencyHeldVnd: number;
    recordedRefundedVnd: number; remainingVnd: number;
    recordedBy: string; createdAt: string;
  };
  recordedOnly: true;
}
export type SupportQueue = "paid-not-ticketed" | "discrepancy";
export type SupportDiscrepancyReason =
  | "LATE_PAID" | "PARTIAL_REFUND" | "PRICE_MISMATCH"
  | "SCHEDULE_CHANGED" | "PAYMENT_BLOCKED" | "TICKETING_UNKNOWN"
  | "TICKETING_FAILED" | "PAID_NOT_TICKETABLE" | "DUPLICATE_PAYMENT"
  | "REFUNDED_AFTER_TICKETING" | "AWAITING_PAYMENT_EXPIRED"
  | "PROVIDER_PAID_NOT_HELD";
export interface SupportOperations {
  queues: SupportQueue[];
  discrepancyReasons: SupportDiscrepancyReason[];
  payment: {
    state: "none" | "open" | "expired" | "failed"
      | "paid" | "late-paid" | "partially-refunded" | "refunded"
      | "provider-paid-not-held";
    paidAmountVnd: number;
    /** #171: agency/provider-collected amount (manual agency refund,
     *  no gateway record-refund); absent/0 for gateway orders. */
    providerPaidAmountVnd?: number;
    /** #171 detail view only: recorded manual agency refund summary
     *  (no evidenceRef); absent on list rows / gateway orders. */
    agencyRefund?: {
      recordedRefundedVnd: number;
      remainingVnd: number;
      latestOutcome: AgencyRefundOutcome | null;
      latestAmountVnd: number | null;
      latestAt: string | null;
    };
    refundedTotalVnd: number;
    refundableVnd: number;
    resultAt: string | null;
    /** Only with the record-refund action. */
    paymentTransactionId?: string;
  };
  ticketing: {
    state: "not-started" | "issuing" | "unknown" | "failed" | "ticketed";
    documents: TicketDocumentSummary[];
    /** Only with the reconcile-ticketing action. */
    attemptId?: string;
    /** Only with the issue-ticket action. */
    paymentTransactionId?: string;
  };
}
export type SupportRefundReason =
  | "LATE_PAYMENT" | "CUSTOMER_REQUEST" | "DUPLICATE_PAYMENT"
  | "SERVICE_FAILURE" | "OTHER";
/** OTA-055 refund recording response (recordedOnly: no money moves).
 *  The refund echo carries the evidenceRef staff just typed; the
 *  console never renders it back. */
export interface SupportRefundResponse {
  refund: {
    refundId: string; paymentTransactionId: string; orderId: string;
    amountVnd: number; currency: "VND"; reason: SupportRefundReason;
    recordedBy: string; createdAt: string;
  };
  duplicate: boolean;
  transactionStatus: PaymentTransactionStatus;
  refundedTotalVnd: number;
  recordedOnly: true;
}
/** OTA-056 fake-ticketing response; documents masked ***last4. */
export interface SupportTicketingResponse {
  attemptId: string; orderId: string; paymentTransactionId: string;
  status: "ISSUING" | "UNKNOWN" | "TICKETED" | "FAILED";
  provider: "fake";
  documents: TicketDocumentSummary[];
  duplicate: boolean;
  nextAction: "NONE" | "RECONCILE" | "RETRY_WITH_NEW_KEY";
  createdAt: string; updatedAt: string;
}
export interface SupportOrder {
  orderId: string; orderCode: string; status: string;
  route: { origin: string; destination: string };
  departureDate: string | null;
  totalPriceVnd: number; bookedTotalPriceVnd: number | null;
  holdUntil: string | null;
  /** OTA-047: payment deadline (null while payment is blocked) and the
   *  last provider sync — the console sorts by deadline and shows the
   *  last check. Null lastRetrievedAt = never synced from provider. */
  payBy: string | null; lastRetrievedAt: string | null;
  pnrMasked: string | null; contactMasked: string;
  passengers: { type: PassengerType; nameMasked: string }[];
  legs: { direction: string; status: string; pnrMasked: string | null;
    passengerCount: number; departureAt: string | null;
    previousDepartureAt: string | null; scheduleChanged: boolean;
    reason: string | null }[];
  paymentBlocked: boolean; scheduleChanged: boolean; priceMismatch: boolean;
  priceDeltaVnd: number | null;
  assignee: string | null;
  createdAt: string; supportEscalatedAt: string | null;
  /** OTA-060: server-derived operations state (API always sends it). */
  operations: SupportOperations;
  actions: string[];
}
export interface SupportNote {
  id: string; author: string; body: string; createdAt: string;
}
export interface SupportOrderDetail extends SupportOrder {
  notes: SupportNote[];
}
