/**
 * Repository layer. PostgreSQL implementation is the source of truth in
 * Docker/demo; the in-memory implementation mirrors the same semantics
 * (idempotency, unique quote->order, unique hold command) so API tests run
 * without a database. Both enforce: wrong session == not found (404).
 * OTA-028: only the PgStore encrypts PII at rest (pii.ts) — the
 * InMemoryStore is ephemeral process memory with no "at rest", so it
 * keeps plaintext; never point production traffic at it.
 */
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";
import { createHash, randomUUID } from "node:crypto";
import type {
  FareConditions,
  FlightOffer,
  OrderContact,
  OrderLeg,
  OrderPassenger,
  OrderStatus,
  PassengerCounts,
  PaymentRefund,
  PaymentRefundReason,
  PaymentTransactionStatus,
  ProviderPaymentInstructions,
  TicketDocument,
  TicketingAttemptStatus,
  PriceBreakdownLine,
  Scenario,
  SupportDiscrepancyReason,
  SupportPaymentState,
  SupportQueue,
  SupportTicketingState,
  SystemConfig,
} from "@ota/contracts";
import type { Pool, PoolClient } from "pg";
import { decryptContact, decryptPassenger, encryptContact, encryptPassenger, encryptPiiField } from "./pii.js";
import { hashesEqual, type LookupChannel } from "./order-lookup.js";
import type { WorkerHealthInput } from "./observability.js";
import type { SupportRole } from "./support.js";
import type { ProviderTicketDocument } from "./ticketing.js";
import { directionPricesOf, offerLegsOf } from "./domain.js";
import {
  fakeGatewayRedirectUrl,
  PAYMENT_SAFETY_BUFFER_MS,
  PAYMENT_TRANSACTION_TTL_MS,
} from "./payment-gateway.js";

export class StoreError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public action: string,
    public retryable: boolean,
  ) {
    super(message);
  }
}

export const errNotFound = (what = "Dữ liệu") =>
  new StoreError(404, "NOT_FOUND", `${what} không tồn tại hoặc không thuộc phiên của bạn.`, "NONE", false);
export const errIdempotencyConflict = () =>
  new StoreError(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key đã được dùng với nội dung khác.", "NONE", false);
/** OTA-073 (#74) stop drill: SystemConfig.featureFlags.hold=false is
 *  the sales kill-switch (docs/release-rollback.md). The FE gate alone
 *  is not a stop — a direct API caller could still create orders and
 *  queue holds. The store therefore refuses NEW orders / NEW hold
 *  commands while the flag is off (fail-closed: only explicit true
 *  opens sales), after the idempotency-replay check so retries of an
 *  already-created order/book still return the existing state, and
 *  never for reads, IPN, reconciliation or refunds of existing
 *  orders. */
export const errHoldNotAccepting = () =>
  new StoreError(
    503, "HOLD_NOT_ACCEPTING",
    "Giữ chỗ trực tuyến đang tạm dừng nhận đơn mới. " +
      "Vui lòng thử lại sau hoặc liên hệ hỗ trợ.",
    "RETRY", true,
  );
export const holdSalesOpen = (
  config: SystemConfig | null | undefined,
): boolean => config?.featureFlags?.hold === true;
/** OTA-074 (#75) flagged rollout / rollback drill (TC-42): the same
 *  server-side lock for the two money writes. docs/release-rollback.md
 *  promises payment=false opens no new payment session and
 *  ticketing=false initiates no issuance, but until now only the FE
 *  honoured those flags — a direct API caller could still create a
 *  payment transaction or claim a ticketing attempt during a
 *  rollback. The store refuses NEW payment transactions / NEW
 *  ticketing claims while the flag is off (fail-closed, explicit true
 *  only), after the reuse/idempotency-replay check so an existing
 *  OPEN session and an already-claimed attempt still answer, and
 *  never for IPN, reconciliation, refunds, ticketing reconcile or
 *  lookups of existing transactions. */
export const errPaymentNotAccepting = () =>
  new StoreError(
    503, "PAYMENT_NOT_ACCEPTING",
    "Thanh toán trực tuyến đang tạm dừng nhận giao dịch mới. " +
      "Vui lòng thử lại sau hoặc liên hệ hỗ trợ.",
    "RETRY", true,
  );
export const paymentSalesOpen = (
  config: SystemConfig | null | undefined,
): boolean => config?.featureFlags?.payment === true;
export const errTicketingNotAccepting = () =>
  new StoreError(
    503, "TICKETING_NOT_ACCEPTING",
    "Xuất vé đang tạm dừng khởi tạo mới. " +
      "Đơn đã thanh toán chờ xử lý qua bàn hỗ trợ.",
    "RETRY", true,
  );
export const ticketingOpen = (
  config: SystemConfig | null | undefined,
): boolean => config?.featureFlags?.ticketing === true;
export const errQuoteExpired = () =>
  new StoreError(410, "QUOTE_EXPIRED", "Báo giá đã hết hạn, vui lòng tìm chuyến và chọn lại giá.", "REQUOTE", false);
/** OTA-018: search cache expired — the cached offers must not be quoted. */
export const errSearchExpired = () =>
  new StoreError(
    410, "SEARCH_EXPIRED",
    "Kết quả tìm kiếm đã hết hạn, vui lòng tìm lại chuyến bay để xem giá mới nhất.",
    "RESEARCH", false,
  );
/** OTA-019: the total the client saw no longer matches the server-side
 *  quote snapshot (price moved, or the stored snapshot is inconsistent).
 *  The customer re-quotes instead of ordering on a stale total. */
export const errTotalMismatch = () =>
  new StoreError(
    422, "TOTAL_MISMATCH",
    "Tổng tiền đã thay đổi, vui lòng kiểm tra lại giá mới trước khi tạo đơn.",
    "REQUOTE", false,
  );

export interface SearchRecord {
  searchId: string;
  sessionId: string;
  origin: string;
  destination: string;
  departureDate: string;
  /** OTA-RT-01 (#160): resolved trip type; legacy rows read OW/null. */
  tripType: "OW" | "RT";
  returnDate: string | null;
  passengers: PassengerCounts;
  scenario: Scenario;
  /** OTA-018: search-cache expiry; reads/quotes after this instant fail 410. */
  expiresAt: string;
  /** OTA-018: provider-side customer/search reference bound to this cache
   *  entry. Fake mode mints `fake-<uuid>`; a real provider (Airdata) fills
   *  its own search/session token here instead. Never a real PNR. */
  providerRef: string;
  /** OTA-018: SystemConfig.version captured at search time — the fee
   *  schedule version the cached prices were computed under. */
  feeVersion: number;
  offers: FlightOffer[];
  /** #162: server-only provider book snapshot (Airdata fareValue
   *  etc., keyed by packageId). Never returned to the FE. */
  providerSnapshot?: unknown;
}
export interface QuoteRecord {
  quoteId: string;
  searchId: string;
  sessionId: string;
  offerId: string;
  packageId: string;
  status: "ACTIVE" | "PRICE_CHANGED";
  totalPriceVnd: number;
  previousTotalPriceVnd: number | null;
  serviceFeeVnd: number;
  expiresAt: string;
  offer: FlightOffer;
  passengers: PassengerCounts;
  scenario: Scenario;
  /** #162: selected package's server-only provider snapshot. */
  providerSnapshot?: unknown;
}
export interface OrderRecord {
  orderId: string;
  orderCode: string;
  quoteId: string;
  sessionId: string;
  status: OrderStatus;
  totalPriceVnd: number;
  serviceFeeVnd: number;
  holdCode: string | null;
  holdUntil: string | null;
  payBy: string | null;
  /**
   * OTA-030: what the provider confirmed at book time — written by the
   * worker, never by the client. Null until a hold outcome is recorded.
   * pnr is the provider booking reference; bookedTotalPriceVnd the
   * confirmed total; priceDeltaVnd = booked − accepted total.
   */
  pnr: string | null;
  /** #162: Airdata draft booking code while AWAITING_PAYMENT. */
  providerBookingCode?: string | null;
  /** #171: provider paymentStatus recorded by the worker. */
  providerPaymentStatus?: string | null;
  /** #171: provider QR payment instructions recorded by the worker;
   *  exposed by the API only while AWAITING_PAYMENT. */
  providerPaymentInstructions?: ProviderPaymentInstructions | null;
  /** #162: server-only provider book snapshot for the worker. */
  providerSnapshot?: unknown;
  bookedTotalPriceVnd: number | null;
  priceDeltaVnd: number | null;
  passengers: OrderPassenger[];
  contact: OrderContact;
  offer: FlightOffer;
  scenario: Scenario;
  createdAt: string;
  /**
   * OTA-028 (TC-15): immutable price snapshot taken at order creation —
   * the exact fare the customer accepted (unit prices, fee, total,
   * conditions, baggage) plus the versions in force (fee schedule +
   * terms). The server never trusts a price the client sends; this
   * snapshot is the only source of truth for what was charged, so a
   * later price/terms change cannot rewrite history.
   */
  priceSnapshot: OrderPriceSnapshot;
  /**
   * OTA-031 (TC-25): versioned sync state. retrieveVersion is the
   * provider-side version of the last applied retrieve (0 = never
   * synced); lastRetrievedAt is the wall time of that sync (null =
   * never synced). Stored data vs source sync is exactly this pair.
   */
  retrieveVersion: number;
  lastRetrievedAt: string | null;
  /** OTA-032: payment-lock deadline + support hand-off (worker-owned). */
  paymentLockExpiresAt: string | null;
  supportEscalatedAt: string | null;
  /** OTA-043: per-direction provider state (order_pnrs; synthesized
   *  outbound leg for orders written before the table existed). */
  legs: OrderLeg[];
  /** OTA-043: when the provider moved a departure (worker-owned). */
  scheduleChangedAt: string | null;
  /** OTA-044: when a post-hold price mismatch was flagged (worker-owned);
   *  non-null blocks payment until support resolves it. */
  priceMismatchAt: string | null;
}

/**
 * OTA-028: the accepted fare, frozen at order time. feeVersion is the
 * SystemConfig.version captured at search time (OTA-018); termsVersion
 * is SystemConfig.termsVersion at order time; acceptedAt is the order
 * creation instant. Rows written before OTA-028 have no snapshot column
 * and are rebuilt from the stored offer with feeVersion 0 /
 * termsVersion "unknown" (see legacySnapshot in PgStore.fetchOrder).
 */
export interface OrderPriceSnapshot {
  quoteId: string;
  offerId: string;
  packageId: string;
  fareGroup: string;
  bookingClass: string;
  priceBreakdown: PriceBreakdownLine[];
  serviceFeeVnd: number;
  totalPriceVnd: number;
  conditions: FareConditions;
  baggageKg: number;
  cabinBaggageKg: number;
  feeVersion: number;
  termsVersion: string;
  acceptedAt: string;
}

/**
 * OTA-RT-01 (#160): initial PENDING legs for a new order, derived
 * from the quoted offer — RT gets outbound+return with each
 * direction's pure fare and departure; OW keeps the single outbound
 * leg. No hold code/deadline exists until the worker books.
 */
/** #171: defensive read of orders.provider_payment_instructions —
 *  anything that is not a valid https QR URL with a positive amount
 *  reads as null, so a malformed/legacy row can never surface a QR. */
export function parseProviderPaymentInstructions(
  value: unknown,
): ProviderPaymentInstructions | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const rec = value as Record<string, unknown>;
  const qrCodeUrl = typeof rec.qrCodeUrl === "string"
    ? rec.qrCodeUrl.trim() : "";
  let url: URL;
  try {
    url = new URL(qrCodeUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname ||
      url.username || url.password || qrCodeUrl.length > 2048) {
    return null;
  }
  const amount = rec.paymentAmountVnd;
  // #171: mirror the worker amount() rule — a sub-đồng value that
  // rounds to 0 (0.4) is no amount, not a 0đ QR invite, and an
  // amount past MAX_SAFE_INTEGER cannot be matched exactly.
  if (typeof amount !== "number" || !Number.isFinite(amount) ||
      Math.round(amount) < 1 ||
      Math.round(amount) > Number.MAX_SAFE_INTEGER) {
    return null;
  }
  // QA #289: mirror the worker parse (#171) on this defensive read —
  // an overlong stored code is NO code, never a truncated one the
  // traveller would copy into a transfer the webhook cannot match,
  // and a numeric bank/payment code (legacy row) is kept as its
  // decimal string; only a positive safe integer counts. The
  // account NAME stays string-only.
  // QA #291: mirror the worker placeholder rule too — a stored
  // "N/A" account / "UNKNOWN" transfer content is no value, never
  // a copy field for a transfer the webhook cannot match.
  const placeholder =
    /^(?:n\s*[/.]\s*a|na|unknown|none|null|undefined|tbc|tbd|[-\u2013\u2014]+)\.?$/i;
  const text = (v: unknown, max: number): string | null => {
    const t = typeof v === "string" ? v.trim() : "";
    return t && t.length <= max && !placeholder.test(t) ? t : null;
  };
  const code = (v: unknown, max: number): string | null => {
    if (typeof v === "number") {
      if (!Number.isSafeInteger(v) || v <= 0) return null;
      const s = String(v);
      return s.length <= max ? s : null;
    }
    return text(v, max);
  };
  return {
    qrCodeUrl,
    bankCode: code(rec.bankCode, 64),
    bankAccountNo: code(rec.bankAccountNo, 64),
    bankAccountName: text(rec.bankAccountName, 128),
    paymentCode: code(rec.paymentCode, 128),
    paymentAmountVnd: Math.round(amount),
  };
}

export function initialOrderLegs(
  quote: Pick<QuoteRecord, "offer" | "totalPriceVnd" | "serviceFeeVnd">,
  passengerCount: number,
): OrderLeg[] {
  const selected = quote.offer.selectedPackage;
  const prices = selected ? directionPricesOf(selected) : [];
  return offerLegsOf(quote.offer).map((leg) => ({
    direction: leg.direction,
    status: "PENDING" as const,
    pnr: null,
    holdCode: null,
    totalPriceVnd:
      prices.find((d) => d.direction === leg.direction)?.totalPriceVnd ??
      (leg.direction === "outbound"
        ? quote.totalPriceVnd - quote.serviceFeeVnd
        : null),
    holdUntil: null,
    payBy: null,
    passengerCount,
    departureAt: leg.departureAt ?? null,
    previousDepartureAt: null,
    scheduleChanged: false,
    reason: null,
  }));
}

export interface CreateOrderInput {
  orderId: string;
  orderCode: string;
  sessionId: string;
  quoteId: string;
  passengers: OrderPassenger[];
  contact: OrderContact;
  idempotencyKey: string;
  payloadHash: string;
  /** OTA-028: built by the API from the quote snapshot, never from the client. */
  priceSnapshot: OrderPriceSnapshot;
}
export interface BookOrderInput {
  orderId: string;
  sessionId: string;
  commandId: string;
  clientRef: string;
  idempotencyKey: string;
  payloadHash: string;
}

/**
 * OTA-029 (TC-18): append-only domain event, written in the SAME
 * transaction as the state change it records. Payload carries only
 * non-PII facts (ids, totals, command refs) — never passenger or
 * contact data. seq is the total order of events for an order.
 */
export type OrderEventType =
  | "ORDER_CREATED"
  | "BOOK_INITIATED"
  | "BOOK_HELD"
  | "BOOK_UNKNOWN"
  | "BOOK_RECONCILED"
  | "BOOK_REJECTED"
  /** OTA-031 (TC-25): a retrieve applied a newer provider state. */
  | "RETRIEVE_APPLIED"
  /** OTA-031 (TC-25): a retrieve was skipped — already current, older
   *  than the stored version, or a late rejection for an already-HELD
   *  order. Nothing was overwritten; see the event payload for why. */
  | "RETRIEVE_STALE"
  /** OTA-032: a reconcile lookup by reference was inconclusive; the
   *  next lookup is scheduled with backoff (payload carries the count). */
  | "RECONCILE_INCONCLUSIVE"
  /** OTA-032: reconcile attempts exhausted — support owns the order. */
  | "SUPPORT_ESCALATED"
  /** OTA-032: payment lock / hold deadline passed unpaid. */
  | "PAYMENT_LOCK_EXPIRED"
  /** OTA-043: some legs held, some refused — payment blocked. */
  /** #162: Airdata dev draft order created, awaiting payment. */
  | "BOOK_AWAITING_PAYMENT"
  | "BOOK_PARTIAL"
  /** OTA-043: the provider moved a departure time. */
  | "SCHEDULE_CHANGED"
  /** OTA-053: a (fake-gateway) payment transaction was opened for the
   *  order. Written only on creation — reusing the OPEN transaction
   *  from a second tab/retry adds no event. */
  | "PAYMENT_TRANSACTION_CREATED"
  /** OTA-054: a signature-verified IPN recorded the payment result.
   *  Written exactly once, with the OPEN -> PAID/FAILED transition;
   *  duplicate/conflicting/rejected callbacks add no event. Recording
   *  the result never tickets the order (OTA-056). */
  | "PAYMENT_TRANSACTION_PAID"
  | "PAYMENT_TRANSACTION_FAILED"
  /** OTA-055: a verified PAID arrived after the transaction expired
   *  (late IPN or staff gateway query). The transaction becomes
   *  LATE_PAID and an unassigned support case opens in the same unit
   *  of work; the order status is untouched and nothing is ticketed. */
  | "PAYMENT_LATE_PAID"
  /** OTA-055: staff recorded a refund (evidence-backed, cumulative
   *  total capped at the paid amount). Recording only — no money
   *  moves through this API. */
  | "PAYMENT_REFUND_RECORDED"
  /** OTA-056: a staff member claimed the single ticketing initiation
   *  for the order (attempt ISSUING). Exactly once per attempt. */
  | "TICKETING_INITIATED"
  /** OTA-056: provider outcome unknown (timeout/error) or documents
   *  failed verification — attempt UNKNOWN, re-initiation blocked
   *  until reconcile. The order is NOT ticketed. */
  | "TICKETING_UNKNOWN"
  /** OTA-056: documents verified for every passenger x leg; the
   *  order became TICKETED in the same unit of work. Payload carries
   *  counts only — never document numbers. */
  | "TICKETING_TICKETED"
  /** OTA-056: definitively not issued (provider rejection, or
   *  reconcile proved NOT_ISSUED) — a fresh initiation is safe. */
  | "TICKETING_FAILED";
export interface OrderEvent {
  seq: number;
  orderId: string;
  type: OrderEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

/**
 * OTA-030: one row of the safe reconciliation log (schema.ts). The
 * reference itself is never stored here — only its sha256, so the log
 * can be matched against provider records by hashing. priceDeltaVnd is
 * null for outcomes without a confirmed price (UNKNOWN, REJECTED).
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
 * OTA-031 (TC-25): one re-read request. The API queues it (status
 * PENDING); the worker resolves it to DONE with an outcome — APPLIED
 * (a newer provider state was stored), STALE (already current or older
 * than what is stored) or NOT_READY (no provider outcome to read yet).
 * sourceVersion is the provider-side version the worker saw (null
 * until resolved). One PENDING request per order, enforced by the
 * partial unique index (PgStore) / the in-memory check below.
 */
export type RetrieveOutcome = "APPLIED" | "STALE" | "NOT_READY";
export interface RetrieveRequest {
  retrieveId: string;
  orderId: string;
  sessionId: string;
  status: "PENDING" | "DONE";
  outcome: RetrieveOutcome | null;
  sourceVersion: number | null;
  note: string;
  createdAt: string;
}

/**
 * OTA-040 (TC-26/TC-27): one OTP lookup challenge. orderId null = decoy
 * (no match / ambiguous shared code / wrong contact) — written anyway so
 * neither the API response nor timing of stored state reveals whether an
 * order exists. otpHash is an HMAC (order-lookup.ts), never the OTP.
 */
export interface LookupChallengeRecord {
  challengeId: string;
  orderId: string | null;
  sessionId: string;
  requestKeyHash: string;
  contactHash: string;
  otpHash: string;
  attempts: number;
  expiresAt: string;
  consumedAt: string | null;
  createdAt: string;
}
export interface LookupOtpDelivery {
  channel: LookupChannel;
  destination: string;
  otp: string;
}

/**
 * OTA-042 (#43): support console (docs/support-console.md). Support is
 * NOT session-scoped — a staff member works any order — but every write
 * is scoped to the case assignee (a support_lead may act on any case).
 * There is deliberately no support book/re-book operation anywhere in
 * this interface: sync only queues a provider re-read (OTA-031).
 */
export interface SupportSearchCriteria {
  /** Exact match on order_code OR upper(pnr); caller upper-cases. */
  code?: string;
  status?: OrderStatus;
  /** A staff id (caller resolves "me"), or "unassigned". */
  assignee?: string;
  /** ISO instants, inclusive; caller normalises dates. */
  createdFrom?: string;
  createdTo?: string;
  /**
   * OTA-060: operations queue (contracts SupportQueue). Classification
   * happens in the store/query BEFORE the limit — never by filtering
   * the first page in the API layer, which would hide queue members
   * behind newer non-members. `nowIso` is the caller's clock for the
   * ticketing-eligibility deadline inside the derivation.
   */
  queue?: SupportQueue;
  nowIso?: string;
  limit: number;
}
export interface SupportOrderSummary {
  order: OrderRecord;
  assignee: string | null;
  /** OTA-060: server-derived operations state (see below). */
  operations: DerivedSupportOperations;
}
export interface SupportNote {
  id: string;
  orderId: string;
  author: string;
  body: string;
  createdAt: string;
}
export interface SupportCase {
  order: OrderRecord;
  assignee: string | null;
  notes: SupportNote[];
  /** OTA-060: server-derived operations state (see below). */
  operations: DerivedSupportOperations;
}

/**
 * OTA-060 (#61): raw operations facts for one order, as read by each
 * store. Deliberately carries NO gateway reference, redirect URL,
 * refund evidenceRef/reason/recordedBy or full document number — the
 * ids here are internal handles the API only re-exposes when the
 * matching staff action is actually offered (docs/support-console.md).
 */
export interface SupportOperationsFacts {
  transactions: {
    paymentTransactionId: string;
    status: PaymentTransactionStatus;
    amountVnd: number;
    currency: string;
    /** Cumulative recorded refunds against this transaction. */
    refundedTotalVnd: number;
    resultAt: string | null;
    expiresAt: string;
    createdAt: string;
  }[];
  /** #355: cumulative manual agency refund recorded by support
   *  (`[agency-refund] outcome=REFUNDED` notes). Only counted by the
   *  derivation when the agency is the collecting rail
   *  (providerPaidAmountVnd > 0), never on top of gateway money. */
  agencyRefundedTotalVnd?: number;
  /** Latest ticketing attempt, or null when never initiated. */
  ticketing: {
    attemptId: string;
    status: TicketingAttemptStatus;
    /** Masked documents; populated only for a TICKETED attempt. */
    documents: TicketDocument[];
  } | null;
}

/**
 * OTA-060: operations classification derived from recorded facts by
 * deriveSupportOperations — the ONE derivation both stores and the
 * API view share, so list, detail and queue membership can never
 * disagree. The *TransactionId / reconcileAttemptId fields are
 * eligibility candidates regardless of fake-mode switches; the API
 * turns them into actions (and only then exposes the id) when the
 * matching mode is enabled.
 */
export interface DerivedSupportOperations {
  queues: SupportQueue[];
  discrepancyReasons: SupportDiscrepancyReason[];
  paymentState: SupportPaymentState;
  paidAmountVnd: number;
  /** #171: part of paidAmountVnd the provider/agency collected itself
   *  (Airdata QR, no gateway transaction of ours); 0 otherwise. When
   *  > 0 there is no record-refund candidate — cancel/refund is the
   *  manual agency flow, never a gateway recording. */
  providerPaidAmountVnd: number;
  refundedTotalVnd: number;
  refundableVnd: number;
  resultAt: string | null;
  ticketingState: SupportTicketingState;
  documents: TicketDocument[];
  /** PAID/LATE_PAID with refundable remainder, order not TICKETED. */
  refundTransactionId: string | null;
  /** PAID transaction passing OTA-056 eligibility, no active attempt. */
  ticketingTransactionId: string | null;
  /** Latest attempt UNKNOWN — reconcile before anything else. */
  reconcileAttemptId: string | null;
}
export type SupportAuditAction =
  | "SEARCH" | "VIEW" | "CLAIM" | "REASSIGN" | "RELEASE" | "NOTE" | "SYNC"
  /** OTA-055: staff payment reconciliation / refund recording. */
  | "PAYMENT_RECONCILIATION" | "PAYMENT_REFUND"
  /** #171: staff recording of a manual agency refund outcome. */
  | "AGENCY_REFUND"
  /** OTA-056: staff ticket issuance / ticketing reconcile. */
  | "TICKETING" | "TICKETING_RECONCILE"
  | "DENIED" | "AUTH_DENIED";
export interface SupportAuditEntry {
  orderId: string | null;
  actor: string;
  action: SupportAuditAction;
  detail: Record<string, unknown>;
  createdAt: string;
}

/** Another staff member already owns the case (and caller is no lead). */
export const errSupportClaimed = () =>
  new StoreError(
    409, "SUPPORT_CASE_CLAIMED",
    "Đơn này đang do nhân viên hỗ trợ khác phụ trách.",
    "NONE", false,
  );
/** Caller is neither the case assignee nor a support_lead. */
export const errSupportForbidden = () =>
  new StoreError(
    403, "SUPPORT_FORBIDDEN",
    "Chỉ nhân viên đang phụ trách đơn (hoặc trưởng ca) mới thực hiện được thao tác này.",
    "NONE", false,
  );
/** Support sync on a DRAFT order: nothing was ever sent to the provider. */
export const errSupportSyncDraft = () =>
  new StoreError(
    422, "NOT_BOOKED",
    "Đơn chưa gửi giữ chỗ nên chưa có mã hãng để đồng bộ.",
    "NONE", false,
  );

/**
 * OTA-053 (#54): one payment transaction (payment_transactions table).
 * amountVnd is copied from the order's server-side total at creation —
 * never from the client. At most one OPEN row per order (partial
 * unique index in Postgres, the check in InMemoryStore); an OPEN row
 * past expiresAt is marked EXPIRED before a replacement is created.
 * gateway is always "fake" until a real gateway exists (OTA-045/051);
 * redirectUrl is the fake gateway's .invalid URL.
 */
export interface PaymentTransactionRecord {
  paymentTransactionId: string;
  orderId: string;
  amountVnd: number;
  currency: "VND";
  status: PaymentTransactionStatus;
  gateway: "fake";
  redirectUrl: string;
  expiresAt: string;
  createdAt: string;
  /** OTA-054: gateway reference from the verified IPN, else null. */
  gatewayTransactionId: string | null;
  /** OTA-054: when the verified IPN result was recorded, else null. */
  resultAt: string | null;
}
export interface CreatePaymentTransactionResult {
  transaction: PaymentTransactionRecord;
  /** True when the existing OPEN transaction was returned unchanged. */
  reused: boolean;
}

/**
 * OTA-054 (#55): one signature-verified IPN result to apply. The API
 * layer has already checked the merchant id and the HMAC signature;
 * the store re-checks everything that depends on stored state (the
 * transaction exists, amount/currency match the server snapshot, its
 * state allows the result) under the row lock, so concurrent or
 * repeated callbacks cannot double-apply.
 *
 * OTA-055 (#56): the same verified-result shape also arrives via a
 * staff-run gateway query when the IPN was lost (source QUERY), and a
 * verified PAID for an expired transaction is recorded as LATE_PAID
 * (+ unassigned support case) instead of being rejected, so money
 * that really was paid never loses its trail. A late FAILED on an
 * expired transaction is still REJECTED with no write.
 */
export type PaymentResultSource = "IPN" | "QUERY";
export interface ApplyPaymentIpnInput {
  paymentTransactionId: string;
  gatewayTransactionId: string;
  amountVnd: number;
  currency: string;
  status: "PAID" | "FAILED";
  nowIso: string;
  /** OTA-055: IPN callback (default) or staff gateway query. */
  source?: PaymentResultSource;
}
export type ApplyPaymentIpnOutcome =
  /** First valid result: OPEN -> PAID/FAILED, or expired + PAID ->
   *  LATE_PAID; exactly one event either way. */
  | "APPLIED"
  /** Exact repeat of the applied result: no write, no event. */
  | "DUPLICATE"
  /** Terminal transaction, different result/reference: never flips. */
  | "CONFLICT"
  /** Unknown / amount or currency mismatch / late FAILED on an
   *  expired transaction / gateway reference already used elsewhere:
   *  no write at all. */
  | "REJECTED";
export interface ApplyPaymentIpnResult {
  outcome: ApplyPaymentIpnOutcome;
  /** The transaction after the call; null only when it does not exist
   *  (the API answers every REJECTED the same generic way either way). */
  transaction: PaymentTransactionRecord | null;
}

/**
 * OTA-055 (#56): staff reconciliation of one order's transaction with
 * a signed gateway-query result (the lost-IPN path). Scoped like every
 * support write: the order must exist (404) and the caller must be the
 * case assignee or a support_lead (403). A transaction that does not
 * belong to this order is REJECTED generically, exactly like an
 * unknown one — existence is never revealed across orders.
 */
export interface ReconcilePaymentTransactionInput extends ApplyPaymentIpnInput {
  orderId: string;
  staffId: string;
  role: SupportRole;
  source: "QUERY";
}

/**
 * OTA-055 (#56): one evidence-backed refund recording. Only a
 * PAID/LATE_PAID transaction of this order may be refunded, the
 * cumulative recorded total may not exceed the paid amount (422), and
 * reaching 100% moves the transaction to REFUNDED. The
 * Idempotency-Key makes staff retries safe: same key + same payload
 * returns the original record, same key + different payload is a
 * 409. Recording only — no money moves (no real gateway, OTA-051).
 */
export interface RecordPaymentRefundInput {
  orderId: string;
  staffId: string;
  role: SupportRole;
  paymentTransactionId: string;
  amountVnd: number;
  reason: PaymentRefundReason;
  evidenceRef: string;
  idempotencyKey: string;
  nowIso: string;
}
export interface RecordPaymentRefundResult {
  refund: PaymentRefund;
  /** True when the Idempotency-Key replayed an earlier recording. */
  duplicate: boolean;
  transactionStatus: PaymentTransactionStatus;
  /** Cumulative recorded refund total for the transaction, VND. */
  refundedTotalVnd: number;
}


/**
 * OTA-056 (#57): one staff-assisted ticket issuance attempt
 * (ticketing_attempts table; docs/ticketing.md). Exactly one
 * ISSUING/UNKNOWN/TICKETED attempt may exist per order (partial
 * unique index in Postgres, the check in InMemoryStore) — that is
 * the single-initiator guarantee. UNKNOWN means the provider
 * outcome is not proven (timeout, or documents failed
 * verification): re-initiation stays blocked until reconcile
 * either verifies the full document set (TICKETED) or proves
 * NOT_ISSUED (FAILED, the only state a fresh initiation may
 * follow). expectedPassengerCount/expectedDirections snapshot the
 * document set verification requires at claim time. Documents are
 * exposed masked only; the full numbers are hashed, never stored.
 */
export interface TicketingAttemptRecord {
  attemptId: string;
  orderId: string;
  paymentTransactionId: string;
  status: TicketingAttemptStatus;
  provider: "fake";
  initiatedBy: string;
  expectedPassengerCount: number;
  expectedDirections: ("outbound" | "return")[];
  failureReason: string | null;
  documents: TicketDocument[];
  createdAt: string;
  updatedAt: string;
}
export interface ClaimTicketingInput {
  orderId: string;
  staffId: string;
  role: SupportRole;
  paymentTransactionId: string;
  idempotencyKey: string;
  nowIso: string;
}
export interface ClaimTicketingResult {
  attempt: TicketingAttemptRecord;
  /** True only for the one caller that created the ISSUING attempt —
   *  only that caller may call the provider's issue(). */
  claimed: boolean;
  /** True when the Idempotency-Key replayed an earlier attempt. */
  duplicate: boolean;
}
export interface TicketingTransitionInput {
  orderId: string;
  staffId: string;
  role: SupportRole;
  attemptId: string;
  nowIso: string;
}

/**
 * OTA-057 (#58): the ticketed itinerary behind a signed delivery
 * link (docs/itinerary-delivery.md). attemptId is the ticket
 * VERSION — the verified TICKETED attempt. getTicketedItinerary
 * returns a record only while the order is still TICKETED and the
 * presented attempt is still the current (latest TICKETED)
 * version, so a link minted for a superseded version, or for an
 * order that left TICKETED, reads as not-found. Documents are
 * masked only; the full numbers were never stored (OTA-056).
 */
export interface ItineraryRecord {
  order: OrderRecord;
  attemptId: string;
  documents: TicketDocument[];
}

/**
 * OTA-059 (#60): raw confirmation facts for the customer screen —
 * cumulative recorded refunds + latest ticketing attempt. The API
 * derives the stage and minimises; this record deliberately carries
 * no refund evidenceRef/reason/recordedBy, no attempt id/initiator
 * and no document beyond the masked set of a TICKETED attempt.
 */
export interface OrderConfirmationState {
  refundedTotalVnd: number;
  ticketingStatus: TicketingAttemptStatus | null;
  documents: TicketDocument[];
}

/**
 * OTA-057: payload of the TICKET_ISSUED notification queued in the
 * SAME unit of work that moves the order to TICKETED (the OTA-041
 * outbox pattern). Masked facts only, exactly like the worker's
 * NotificationPayload, plus the ticket version (attemptId) the
 * worker re-checks at send time and binds into the signed link it
 * mints then. The raw link token is NEVER in here — it does not
 * exist until send time, so the outbox/backup holds no usable
 * link. No PNR, contact, passenger name or full document number.
 */
export interface TicketIssuedNotificationPayload {
  maskedOrderCode: string;
  route: string;
  departureAt: string | null;
  totalPriceVnd: number;
  holdUntil: null;
  attemptId: string;
  documentsMasked: string[];
}

/** One queued TICKET_ISSUED row (notification_outbox mirror). The
 *  destination is deliberately not exposed here. */
export interface QueuedTicketNotification {
  notificationId: string;
  orderId: string;
  kind: "TICKET_ISSUED";
  dedupeKey: string;
  channel: "email";
  payload: TicketIssuedNotificationPayload;
  status: "PENDING";
  scheduledFor: string;
}

/**
 * OTA-057 dedupe: one notification row per ticket VERSION, ever.
 * Reconcile/replay/worker-restart re-running the TICKETED
 * transition hits the same key and queues nothing twice; a future
 * re-issue (new attempt) is a new version and gets its own row.
 */
export function ticketIssuedDedupeKey(
  orderId: string, attemptId: string,
): string {
  return `order:${orderId}:TICKET_ISSUED:${attemptId}`;
}

/** OTA123456 -> OTA•••56 (mirrors maskOrderCode in worker notify.ts). */
function maskOrderCodeForNotification(orderCode: string): string {
  if (orderCode.length <= 5) return "***";
  return `${orderCode.slice(0, 3)}•••${orderCode.slice(-2)}`;
}

function ticketIssuedPayload(input: {
  orderCode: string;
  origin: string | null;
  destination: string | null;
  departureAt: string | null;
  totalPriceVnd: number;
  attemptId: string;
  documentsMasked: string[];
}): TicketIssuedNotificationPayload {
  return {
    maskedOrderCode: maskOrderCodeForNotification(input.orderCode),
    route: input.origin && input.destination
      ? `${input.origin} → ${input.destination}`
      : "",
    departureAt: input.departureAt,
    totalPriceVnd: input.totalPriceVnd,
    holdUntil: null,
    attemptId: input.attemptId,
    documentsMasked: [...input.documentsMasked],
  };
}
export interface CompleteTicketingInput extends TicketingTransitionInput {
  documents: ProviderTicketDocument[];
  source: "ISSUE" | "RECONCILE";
}

/** A second initiation while an attempt is active/ticketed. */
export const errTicketingAlreadyInitiated = () =>
  new StoreError(
    409, "TICKETING_ALREADY_INITIATED",
    "Đơn này đã có một lượt xuất vé đang xử lý hoặc đã xuất vé. " +
    "Không khởi tạo lượt thứ hai; hãy đối chiếu lượt hiện tại trước.",
    "RECONCILE_TICKETING", false,
  );
/** Order state does not allow issuance (not HELD, blocked, no PNR,
 *  deadline passed, legs incomplete...). */
export const errTicketingNotAllowed = (message: string) =>
  new StoreError(422, "TICKETING_NOT_ALLOWED", message, "CONTACT_SUPPORT", false);
/** Funding transaction is not a clean PAID for the order total. */
export const errTicketingPaymentNotPaid = () =>
  new StoreError(
    422, "TICKETING_PAYMENT_NOT_PAID",
    "Chỉ xuất vé khi giao dịch thanh toán đã PAID đúng tổng tiền đơn " +
    "và chưa ghi nhận hoàn tiền nào.",
    "CONTACT_SUPPORT", false,
  );

/**
 * OTA-056 eligibility, shared verbatim by both stores. Throws the
 * 422s above; the caller claims nothing in that case. Only a fully
 * HELD, unblocked order (every leg HELD with the full party, PNR
 * confirmed, hold deadline still ahead) funded by a PAID
 * transaction for exactly the order total with no recorded refund
 * may be issued. LATE_PAID deliberately does not qualify: that
 * money arrived after expiry and support must resolve the hold
 * first (OTA-055), never ticket on a possibly-dead hold.
 */
function checkTicketingEligibility(input: {
  status: OrderStatus;
  scheduleChanged: boolean;
  priceMismatch: boolean;
  pnr: string | null;
  holdUntil: string | null;
  payBy: string | null;
  passengerCount: number;
  legs: { direction: string; status: string; passengerCount: number }[];
  totalPriceVnd: number;
  transaction: { status: PaymentTransactionStatus; amountVnd: number; currency: string };
  refundedTotalVnd: number;
  nowIso: string;
}): ("outbound" | "return")[] {
  if (input.status === "PARTIAL" || input.scheduleChanged || input.priceMismatch) {
    throw errTicketingNotAllowed(
      "Đơn đang bị chặn (giữ một phần, đổi giờ bay hoặc chênh giá) nên chưa thể xuất vé.",
    );
  }
  if (input.status !== "HELD") {
    throw errTicketingNotAllowed("Chỉ xuất vé cho đơn đang giữ chỗ thành công (HELD).");
  }
  // #171: a whitespace-only PNR is no PNR (worker btrim mirror).
  if (!input.pnr?.trim()) {
    throw errTicketingNotAllowed("Đơn chưa có mã đặt chỗ (PNR) đã xác nhận nên chưa thể xuất vé.");
  }
  const deadline = input.holdUntil ?? input.payBy;
  if (!deadline || deadline <= input.nowIso) {
    throw errTicketingNotAllowed(
      "Hạn giữ chỗ đã hết hoặc chưa rõ nên không xuất vé; bộ phận hỗ trợ cần kiểm tra lại với hãng.",
    );
  }
  if (input.passengerCount <= 0) {
    throw errTicketingNotAllowed("Đơn không có khách nào để xuất vé.");
  }
  const directions: ("outbound" | "return")[] = [];
  for (const leg of input.legs) {
    if (leg.direction !== "outbound" && leg.direction !== "return") {
      throw errTicketingNotAllowed("Đơn có chặng không hợp lệ nên chưa thể xuất vé.");
    }
    if (directions.includes(leg.direction)) {
      throw errTicketingNotAllowed("Đơn có chặng trùng lặp nên chưa thể xuất vé.");
    }
    if (leg.status !== "HELD" || leg.passengerCount !== input.passengerCount) {
      throw errTicketingNotAllowed(
        "Mọi chặng phải giữ chỗ đủ mọi khách mới xuất vé được.",
      );
    }
    directions.push(leg.direction);
  }
  if (directions.length === 0) {
    throw errTicketingNotAllowed("Đơn không có chặng nào để xuất vé.");
  }
  if (input.transaction.status !== "PAID" ||
      input.transaction.amountVnd !== input.totalPriceVnd ||
      input.transaction.currency !== "VND" ||
      input.refundedTotalVnd !== 0) {
    throw errTicketingPaymentNotPaid();
  }
  return directions;
}

/**
 * OTA-060 (#61): derive the operations classification for one order
 * from recorded facts only. Queue rules (mirrored in SQL by PgStore —
 * keep the two in step):
 * - paid-not-ticketed: collected money (PAID/LATE_PAID/REFUNDED rows)
 *   not yet fully refunded, order not TICKETED, latest attempt not
 *   TICKETED. ISSUING/UNKNOWN attempts are still "not ticketed".
 * - discrepancy: any reason below. Fully-refunded late/failed cases
 *   are resolved and drop out; a partial refund never does.
 * PAID_NOT_TICKETABLE is the catch-all for collected PAID money that
 * cannot be issued as-is (not HELD, deadline passed, legs incomplete,
 * amount mismatch, refund already recorded...) when no more specific
 * reason already explains it and no attempt is in flight — an
 * eligible PAID order waiting for staff is normal queue work, not a
 * discrepancy.
 */
/** #355: cumulative recorded manual agency refund from support note
 *  bodies — same exact structured shape the agency-refunds endpoint
 *  writes and app.ts parses for the customer confirmation (#349).
 *  Only outcome=REFUNDED counts; evidenceRef never leaves the note. */
// #356: cap the amount at 15 digits on both sides — a hand-typed
// note with a huge amountVnd is ignored here (not a safe integer)
// but would overflow the SQL mirror's ::bigint cast and break the
// queue search. Recorded amounts are capped at the agency-held sum,
// so no legitimate note comes near this bound.
const AGENCY_REFUNDED_NOTE_RE =
  /^\[agency-refund\] outcome=REFUNDED amountVnd=([0-9]{1,15}) evidenceRef=[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export function agencyRefundedTotalFromNotes(bodies: string[]): number {
  let total = 0;
  for (const body of bodies) {
    const m = AGENCY_REFUNDED_NOTE_RE.exec(body.trim());
    if (!m) continue;
    const amountVnd = Number(m[1]);
    if (Number.isSafeInteger(amountVnd) && amountVnd > 0) total += amountVnd;
  }
  return total;
}

export function deriveSupportOperations(
  order: Pick<OrderRecord,
    "status" | "pnr" | "holdUntil" | "payBy" | "totalPriceVnd" |
    "bookedTotalPriceVnd" | "providerPaymentStatus" |
    "scheduleChangedAt" | "priceMismatchAt" | "legs" | "passengers">,
  facts: SupportOperationsFacts,
  nowIso: string,
): DerivedSupportOperations {
  const scheduleChanged =
    order.scheduleChangedAt !== null || order.legs.some((l) => l.scheduleChanged);
  const priceMismatch = order.priceMismatchAt !== null;
  const collected = facts.transactions.filter(
    (t) => t.status === "PAID" || t.status === "LATE_PAID" || t.status === "REFUNDED",
  );
  // #171: Airdata QR — the provider collected the money itself, so
  // there is no gateway transaction of ours. HELD + PNR + a PAID-like
  // provider paymentStatus is the recorded fact (same test as the
  // customer confirmation in app.ts); the amount the agency holds is
  // the provider-confirmed total. Counted only when no gateway money
  // was collected, so the two rails can never double-count. Support
  // must see the case (ticketing watch, manual agency cancel/refund)
  // instead of a misleading "nothing collected".
  // #339: TICKETED + PNR is the same recorded fact one step later —
  // excluding it dropped payment.state to "none" ("chưa thu tiền",
  // đã thu 0đ) and hid the manual agency-refund recording for an
  // order the provider already collected and ticketed. The
  // paid-not-ticketed queue and the gateway refund candidate stay
  // closed for ticketed orders below.
  // #343: TICKETED needs no PNR for that fact — ticketing is the
  // confirmed end state (the customer cancel/refund notice in #341
  // already gates on TICKETED + PAID-like alone). Requiring a PNR
  // dropped a ticketed QR-paid order with a missing/blank PNR back
  // to "none" with no queue, since provider-paid-not-held excludes
  // TICKETED. HELD still requires a non-blank PNR.
  const providerPaidStatus =
    isProviderPaymentRecordedStatus(order.providerPaymentStatus);
  // #171: whitespace-only PNR is not a confirmed hold.
  const providerPaid = providerPaidStatus &&
    (order.status === "TICKETED" ||
      (order.status === "HELD" && Boolean(order.pnr?.trim())));
  const providerPaidAmountVnd = providerPaid && collected.length === 0
    ? (order.bookedTotalPriceVnd ?? order.totalPriceVnd)
    : 0;
  const paidAmountVnd = collected.reduce((sum, t) => sum + t.amountVnd, 0) +
    providerPaidAmountVnd;
  // #355: a recorded manual agency refund is the only refund fact
  // for provider-QR money — without it a fully-refunded order kept
  // reading paymentState "paid" with the full amount refundable and
  // stayed in paid-not-ticketed, and TICKETED never reached
  // REFUNDED_AFTER_TICKETING. Counted only on the agency rail
  // (providerPaidAmountVnd > 0 already means no gateway money was
  // collected), so the two rails can never double-count.
  const refundedTotalVnd = facts.transactions.reduce(
    (sum, t) => sum + t.refundedTotalVnd, 0,
  ) + (providerPaidAmountVnd > 0
    ? Math.max(0, facts.agencyRefundedTotalVnd ?? 0)
    : 0);
  const refundableVnd = Math.max(0, paidAmountVnd - refundedTotalVnd);
  const latePaidOpen = collected.some(
    (t) => t.status === "LATE_PAID" && t.refundedTotalVnd < t.amountVnd,
  );
  const fullyRefunded = paidAmountVnd > 0 && refundedTotalVnd >= paidAmountVnd;
  const latestTx = [...facts.transactions].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) ||
      a.paymentTransactionId.localeCompare(b.paymentTransactionId),
  ).at(-1);
  const paymentState: SupportPaymentState =
    fullyRefunded ? "refunded"
    : refundedTotalVnd > 0 ? "partially-refunded"
    : latePaidOpen ? "late-paid"
    : collected.some((t) => t.status === "PAID") ||
        providerPaidAmountVnd > 0 ? "paid"
    // #171: provider took the QR money but no confirmed hold yet —
    // never "none"/"open"/"expired" from a stale gateway session,
    // or staff read "chưa thu tiền" and may collect again. Gateway
    // money recorded above keeps its own state; no amount asserted.
    : providerPaidStatus && !providerPaid &&
        order.status !== "TICKETED" ? "provider-paid-not-held"
    : latestTx === undefined ? "none"
    : latestTx.status === "OPEN"
      // Read-time derivation like OTA-058: an OPEN row past its
      // expiry reads EXPIRED; the stored row is never rewritten here.
      ? (latestTx.expiresAt <= nowIso ? "expired" : "open")
      : latestTx.status.toLowerCase() as SupportPaymentState;
  const resultAt = collected
    .map((t) => t.resultAt)
    .filter((x): x is string => x !== null)
    .sort()
    .at(-1) ?? null;

  const attempt = facts.ticketing;
  const ticketingState: SupportTicketingState =
    attempt === null ? "not-started"
    : attempt.status === "ISSUING" ? "issuing"
    : attempt.status === "UNKNOWN" ? "unknown"
    : attempt.status === "TICKETED" ? "ticketed"
    : "failed";
  const ticketed = order.status === "TICKETED" || ticketingState === "ticketed";

  // Refund candidate: latest collected transaction still holding
  // money. A TICKETED order never offers it (OTA-056: no refund
  // recording without a void flow). REFUNDED rows hold nothing.
  const refundCandidate = ticketed ? undefined : [...collected]
    .filter((t) => (t.status === "PAID" || t.status === "LATE_PAID") &&
      t.refundedTotalVnd < t.amountVnd)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) ||
      a.paymentTransactionId.localeCompare(b.paymentTransactionId))
    .at(-1);

  // Ticketing candidate: the exact OTA-056 eligibility check the
  // claim endpoint runs, so an offered action is never a dead end.
  // An ISSUING/UNKNOWN/TICKETED attempt blocks a fresh initiation.
  let ticketingTransactionId: string | null = null;
  if (attempt === null || attempt.status === "FAILED") {
    for (const tx of collected) {
      if (tx.status !== "PAID") continue;
      try {
        checkTicketingEligibility({
          status: order.status,
          scheduleChanged,
          priceMismatch,
          pnr: order.pnr,
          holdUntil: order.holdUntil,
          payBy: order.payBy,
          passengerCount: order.passengers.length,
          legs: order.legs,
          totalPriceVnd: order.totalPriceVnd,
          transaction: tx,
          refundedTotalVnd: tx.refundedTotalVnd,
          nowIso,
        });
        ticketingTransactionId = tx.paymentTransactionId;
        break;
      } catch {
        // Not eligible on this transaction; try the next PAID one.
      }
    }
  }

  const reasons: SupportDiscrepancyReason[] = [];
  if (latePaidOpen) reasons.push("LATE_PAID");
  if (refundedTotalVnd > 0 && !fullyRefunded) reasons.push("PARTIAL_REFUND");
  if (priceMismatch) reasons.push("PRICE_MISMATCH");
  if (scheduleChanged) reasons.push("SCHEDULE_CHANGED");
  if (order.status === "PARTIAL") reasons.push("PAYMENT_BLOCKED");
  if (ticketingState === "unknown") reasons.push("TICKETING_UNKNOWN");
  if (ticketingState === "failed" && refundableVnd > 0) {
    reasons.push("TICKETING_FAILED");
  }
  if (collected.filter((t) => t.refundedTotalVnd < t.amountVnd).length > 1) {
    reasons.push("DUPLICATE_PAYMENT");
  }
  if (ticketed && fullyRefunded) reasons.push("REFUNDED_AFTER_TICKETING");
  // #171: an AWAITING_PAYMENT order past the provider payment
  // deadline (payBy first, holdUntil fallback — same precedence as
  // the customer QR panel) must surface in the discrepancy queue:
  // the customer is told to contact support and not pay again, and
  // a QR paid just before the deadline may not be recorded yet, so
  // staff need to re-check (retrieve) instead of the order sitting
  // invisible. A missing/unparseable deadline never invents one.
  // #337: gateway money already recorded makes the QR-deadline
  // reason the wrong channel (and it suppressed PAID_NOT_TICKETABLE
  // below); provider-QR money keeps combining with
  // PROVIDER_PAID_NOT_HELD as before.
  if (order.status === "AWAITING_PAYMENT" && collected.length === 0) {
    const rawDeadline = order.payBy ?? order.holdUntil;
    const deadlineMs = rawDeadline ? Date.parse(rawDeadline) : Number.NaN;
    if (!Number.isNaN(deadlineMs) && deadlineMs <= Date.parse(nowIso)) {
      reasons.push("AWAITING_PAYMENT_EXPIRED");
    }
  }
  // #171: provider took the QR money (PAID-like paymentStatus) but
  // there is no confirmed hold yet — AWAITING_PAYMENT / UNKNOWN /
  // REJECTED / PARTIAL / EXPIRED, or HELD without a PNR. Staff must
  // see it to re-check (retrieve) / handle manually via the agency
  // and never collect again; without this reason the order sat in
  // no queue unless the QR deadline had also passed. TICKETED is
  // the normal end state. No amount is asserted here:
  // providerPaidAmountVnd stays 0 until HELD + PNR confirms it.
  if (providerPaidStatus && !providerPaid && order.status !== "TICKETED") {
    reasons.push("PROVIDER_PAID_NOT_HELD");
  }
  const paidNotTicketed = refundableVnd > 0 && !ticketed;
  // #171: a provider-paid order waits on the provider to ticket, not
  // on our ticketing eligibility — normal paid-not-ticketed queue
  // work, not a PAID_NOT_TICKETABLE discrepancy.
  if (paidNotTicketed && !providerPaid && ticketingTransactionId === null &&
      ticketingState !== "issuing" && ticketingState !== "unknown" &&
      reasons.length === 0) {
    reasons.push("PAID_NOT_TICKETABLE");
  }

  const queues: SupportQueue[] = [];
  if (paidNotTicketed) queues.push("paid-not-ticketed");
  if (reasons.length > 0) queues.push("discrepancy");

  return {
    queues,
    discrepancyReasons: reasons,
    paymentState,
    paidAmountVnd,
    providerPaidAmountVnd,
    refundedTotalVnd,
    refundableVnd,
    resultAt,
    ticketingState,
    documents: ticketingState === "ticketed" && attempt ? attempt.documents : [],
    refundTransactionId: refundCandidate?.paymentTransactionId ?? null,
    ticketingTransactionId,
    reconcileAttemptId:
      attempt?.status === "UNKNOWN" ? attempt.attemptId : null,
  };
}

/**
 * OTA-056 document verification, shared verbatim by both stores:
 * the provider set must contain exactly one ISSUED document for
 * every passenger on every expected leg — no missing, no extra, no
 * duplicate passenger/leg, no duplicate document number. Anything
 * else returns null and the attempt stays UNKNOWN (never TICKETED
 * on a partial set). Returns the storable form: sha256 + last4.
 */
interface VerifiedTicketDocument {
  passengerIndex: number;
  direction: "outbound" | "return";
  documentHash: string;
  documentLast4: string;
}
function verifyTicketDocuments(
  attempt: Pick<TicketingAttemptRecord, "expectedPassengerCount" | "expectedDirections">,
  documents: ProviderTicketDocument[],
): VerifiedTicketDocument[] | null {
  const expected = attempt.expectedPassengerCount * attempt.expectedDirections.length;
  if (!Array.isArray(documents) || documents.length !== expected) return null;
  const seenSlots = new Set<string>();
  const seenNumbers = new Set<string>();
  const verified: VerifiedTicketDocument[] = [];
  for (const doc of documents) {
    if (!doc || doc.status !== "ISSUED" ||
        !Number.isSafeInteger(doc.passengerIndex) ||
        doc.passengerIndex < 0 ||
        doc.passengerIndex >= attempt.expectedPassengerCount ||
        !attempt.expectedDirections.includes(doc.direction) ||
        typeof doc.documentNumber !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9-]{3,63}$/.test(doc.documentNumber)) {
      return null;
    }
    const slot = `${doc.direction}:${doc.passengerIndex}`;
    if (seenSlots.has(slot) || seenNumbers.has(doc.documentNumber)) return null;
    seenSlots.add(slot);
    seenNumbers.add(doc.documentNumber);
    verified.push({
      passengerIndex: doc.passengerIndex,
      direction: doc.direction,
      documentHash: createHash("sha256").update(doc.documentNumber).digest("hex"),
      documentLast4: doc.documentNumber.slice(-4),
    });
  }
  return seenSlots.size === expected ? verified : null;
}

/** OTA-056: masked public form of verified/stored documents. */
function publicTicketDocuments(
  documents: VerifiedTicketDocument[],
): TicketDocument[] {
  return documents
    .map((d) => ({
      passengerIndex: d.passengerIndex,
      direction: d.direction,
      documentMasked: `***${d.documentLast4}`,
      status: "ISSUED" as const,
    }))
    .sort((a, b) =>
      a.direction.localeCompare(b.direction) ||
      a.passengerIndex - b.passengerIndex);
}

/** Refund against a transaction that is not PAID/LATE_PAID. */
export const errPaymentRefundNotAllowed = () =>
  new StoreError(
    422, "PAYMENT_REFUND_NOT_ALLOWED",
    "Chỉ ghi nhận hoàn cho giao dịch đã thanh toán (PAID/LATE_PAID).",
    "NONE", false,
  );
/** Cumulative refunds would exceed the amount actually paid. */
export const errPaymentRefundExceeds = () =>
  new StoreError(
    422, "PAYMENT_REFUND_EXCEEDS_PAID",
    "Tổng số tiền hoàn vượt quá số tiền đã thanh toán của giao dịch.",
    "NONE", false,
  );

/** Order is not HELD yet (or no longer) — nothing payable exists. */
export const errPaymentOrderNotHeld = () =>
  new StoreError(
    422, "PAYMENT_ORDER_NOT_HELD",
    "Đơn chưa giữ chỗ thành công nên chưa thể tạo giao dịch thanh toán.",
    "NONE", false,
  );
/** PARTIAL / schedule-changed / price-mismatch: payment is blocked
 *  (OTA-043/044) until support resolves the order with the customer. */
export const errPaymentBlocked = () =>
  new StoreError(
    422, "PAYMENT_BLOCKED",
    "Đơn đang bị chặn thanh toán (giữ một phần, đổi giờ bay hoặc chênh giá). Vui lòng liên hệ hỗ trợ, chưa thanh toán.",
    "CONTACT_SUPPORT", false,
  );
/** HELD but no payment deadline recorded — refuse rather than guess. */
export const errPaymentDeadlineMissing = () =>
  new StoreError(
    422, "PAYMENT_DEADLINE_MISSING",
    "Đơn chưa có hạn thanh toán nên chưa thể tạo giao dịch. Vui lòng liên hệ hỗ trợ.",
    "CONTACT_SUPPORT", false,
  );
/** Deadline inside the safety buffer: a gateway session could not
 *  finish (and confirm) before the hold expires. */
export const errPaymentDeadlineTooClose = () =>
  new StoreError(
    422, "PAYMENT_DEADLINE_TOO_CLOSE",
    "Hạn giữ chỗ còn quá ngắn để mở phiên thanh toán an toàn. Vui lòng liên hệ hỗ trợ.",
    "CONTACT_SUPPORT", false,
  );
/** Follow-up #123: money already collected for this order and not
 *  fully refunded — opening (or handing back) another payable
 *  session would collect twice. */
export const errPaymentAlreadyCollected = () =>
  new StoreError(
    409, "PAYMENT_ALREADY_COLLECTED",
    "Đơn đã được thanh toán nên không mở thêm phiên thanh toán. " +
      "Vui lòng liên hệ hỗ trợ nếu cần kiểm tra.",
    "CONTACT_SUPPORT", false,
  );

/**
 * Follow-up #123, shared verbatim by both stores: refuse to open or
 * reuse a payable session while net collected money is still held
 * for the order. Net = amounts of PAID/LATE_PAID/REFUNDED
 * transactions minus recorded refunds (payment_refunds is the
 * source of truth; REFUNDED means that transaction was refunded
 * 100%, so it nets to zero and a fully-refunded order may open a
 * fresh session). Partial refunds keep net > 0 and stay blocked.
 * Callers check this AFTER session scope (404) and eligibility
 * (422) but BEFORE the expiry sweep, OPEN reuse and the OTA-074
 * kill-switch, so the 409 writes nothing at all — not even an
 * EXPIRED sweep — and a still-live OPEN session is never handed
 * back for a second payment.
 */
/** #171: provider (Airdata QR) paymentStatus spellings that mean
 *  the money was already taken by the provider (mirror of the
 *  app.ts/web/worker PAID-like checks). */
function isProviderPaymentRecordedStatus(
  status: string | null | undefined,
): boolean {
  return /^(PAID|PAID[_\s-]+(IN[_\s-]+)?FULL|FULLY[_\s-]+(PAID|SETTLED)|SUCCESS|SUCCESSFUL|PAYMENT[_\s-]+(SUCCESS(FUL)?|PAID|COMPLETED|COMPLETE|DONE|SETTLED|IN[_\s-]+FULL)|COMPLETED|COMPLETE|DONE|SETTLED)$/.test(
    (status ?? "").trim().toUpperCase());
}

function assertNoNetCollectedPayment(netCollectedVnd: number): void {
  if (netCollectedVnd > 0) throw errPaymentAlreadyCollected();
}

/**
 * OTA-053 eligibility + expiry, shared verbatim by both stores so the
 * in-memory mirror can never drift from Postgres. Returns the
 * transaction expiry: min(now + 15m, deadline - 10m buffer), where the
 * deadline is payBy ?? holdUntil. Throws the 422s above; the caller
 * creates nothing in that case. Checked BEFORE reusing an OPEN
 * transaction too: an order that became blocked after its transaction
 * opened must not hand the payable session out again. (The deadline
 * check can never block a still-valid reuse — a live OPEN transaction
 * expires by deadline - buffer, so while it is live the deadline is
 * necessarily more than the buffer away.)
 */
function paymentTransactionExpiresAt(input: {
  status: OrderStatus;
  scheduleChanged: boolean;
  priceMismatch: boolean;
  /** #171: provider QR already took the money — a gateway session
   *  on top would collect twice. */
  providerPaymentRecorded?: boolean;
  payBy: string | null;
  holdUntil: string | null;
  nowMs: number;
}): string {
  // #171: provider QR already took the money — checked FIRST, before
  // blocked/not-held/deadline/reuse: a paid order that is also
  // PARTIAL / schedule-changed / price-mismatched / not yet HELD must
  // answer 409 already-collected, never a 422 claiming "chưa thanh
  // toán" that invites paying again. The 409 writes nothing and a
  // still-live OPEN session is never handed back for a second
  // payment once the provider recorded its own.
  if (input.providerPaymentRecorded) throw errPaymentAlreadyCollected();
  if (input.status === "PARTIAL" || input.scheduleChanged || input.priceMismatch) {
    throw errPaymentBlocked();
  }
  if (input.status !== "HELD") throw errPaymentOrderNotHeld();
  const deadlineIso = input.payBy ?? input.holdUntil;
  const deadlineMs = deadlineIso ? new Date(deadlineIso).getTime() : Number.NaN;
  if (Number.isNaN(deadlineMs)) throw errPaymentDeadlineMissing();
  if (deadlineMs - input.nowMs <= PAYMENT_SAFETY_BUFFER_MS) {
    throw errPaymentDeadlineTooClose();
  }
  return new Date(
    Math.min(
      input.nowMs + PAYMENT_TRANSACTION_TTL_MS,
      deadlineMs - PAYMENT_SAFETY_BUFFER_MS,
    ),
  ).toISOString();
}

/**
 * OTA-054/055 verified-result decision, shared verbatim by both
 * stores and both sources (IPN callback, staff gateway query). Order
 * matters: amount/currency are checked against the server snapshot
 * first (a result for the wrong amount is rejected even as a
 * "repeat"), then terminal states answer DUPLICATE only for the exact
 * applied result (same outcome + same gateway reference — a repeat
 * arriving after the original expiry, or after a full refund moved
 * the transaction to REFUNDED, is still a duplicate, not an error)
 * and CONFLICT for anything else, so a late FAILED can never flip a
 * PAID/LATE_PAID transaction (or vice versa).
 *
 * A still-OPEN, unexpired transaction applies as PAID/FAILED. An
 * expired one (EXPIRED, or OPEN past expiresAt) with a verified PAID
 * applies as LATE_PAID — the money really was paid, so it is recorded
 * and handed to support instead of rejected; a late FAILED there is
 * REJECTED and writes nothing (the OTA-053 sweep still owns marking
 * OPEN rows EXPIRED). The gateway reference must not already be
 * recorded on another transaction. Every non-APPLIED outcome writes
 * nothing.
 */
interface PaymentResultDecision {
  outcome: ApplyPaymentIpnOutcome;
  /** Status to store when outcome is APPLIED, else null. */
  nextStatus: PaymentTransactionStatus | null;
}
function paymentResultDecision(
  tx: Pick<PaymentTransactionRecord,
    "amountVnd" | "currency" | "status" | "expiresAt" | "gatewayTransactionId">,
  input: ApplyPaymentIpnInput,
  gatewayReferenceUsedElsewhere: boolean,
): PaymentResultDecision {
  const rejected: PaymentResultDecision = { outcome: "REJECTED", nextStatus: null };
  if (input.amountVnd !== tx.amountVnd || input.currency !== tx.currency) {
    return rejected;
  }
  if (tx.status === "PAID" || tx.status === "FAILED" ||
      tx.status === "LATE_PAID" || tx.status === "REFUNDED") {
    // REFUNDED was PAID or LATE_PAID before the refund recording, so
    // the exact PAID result that paid it still duplicates.
    const sameResult =
      tx.gatewayTransactionId === input.gatewayTransactionId &&
      (tx.status === input.status ||
        (input.status === "PAID" &&
          (tx.status === "LATE_PAID" || tx.status === "REFUNDED")));
    return { outcome: sameResult ? "DUPLICATE" : "CONFLICT", nextStatus: null };
  }
  if (gatewayReferenceUsedElsewhere) return rejected;
  const expired = tx.status === "EXPIRED" || tx.expiresAt <= input.nowIso;
  if (!expired) return { outcome: "APPLIED", nextStatus: input.status };
  if (input.status === "PAID") return { outcome: "APPLIED", nextStatus: "LATE_PAID" };
  return rejected; // late FAILED on an expired transaction: no write
}

/** OTA-054/055 event payload: ids + amount + source — no signature/PII. */
function paymentResultEventPayload(
  tx: PaymentTransactionRecord,
  input: ApplyPaymentIpnInput,
  nextStatus: PaymentTransactionStatus,
): Record<string, unknown> {
  return {
    paymentTransactionId: tx.paymentTransactionId,
    gatewayTransactionId: input.gatewayTransactionId,
    amountVnd: tx.amountVnd,
    currency: tx.currency,
    gateway: tx.gateway,
    status: nextStatus,
    source: input.source ?? "IPN",
  };
}

/** Order-event type for an applied verified result. */
function paymentResultEventType(
  nextStatus: PaymentTransactionStatus,
): OrderEventType {
  if (nextStatus === "LATE_PAID") return "PAYMENT_LATE_PAID";
  return nextStatus === "PAID"
    ? "PAYMENT_TRANSACTION_PAID"
    : "PAYMENT_TRANSACTION_FAILED";
}

/** OTA-055: refund record without its idempotency key (never exposed). */
function publicPaymentRefund(
  stored: PaymentRefund & { idempotencyKey: string },
): PaymentRefund {
  const { idempotencyKey, ...refund } = stored;
  void idempotencyKey;
  return refund;
}

/** OTA-055: does this refund input replay the stored record exactly? */
function sameRefundPayload(
  refund: PaymentRefund, input: RecordPaymentRefundInput,
): boolean {
  return refund.orderId === input.orderId &&
    refund.paymentTransactionId === input.paymentTransactionId &&
    refund.amountVnd === input.amountVnd &&
    refund.reason === input.reason &&
    refund.evidenceRef === input.evidenceRef;
}

export interface Store {
  /** #133 readiness probe: resolves only when the backing store can
   *  serve queries (PgStore: `SELECT 1`); rejects on outage/timeout.
   *  Must stay cheap and side-effect free — compose healthchecks and
   *  orchestrators call it every few seconds. */
  ping(): Promise<void>;
  getSystemConfig(): Promise<SystemConfig>;
  createSearch(rec: SearchRecord): Promise<void>;
  getSearch(searchId: string, sessionId: string): Promise<SearchRecord | null>;
  hasQuoteFor(sessionId: string, searchId: string, offerId: string, packageId: string): Promise<boolean>;
  createQuote(rec: QuoteRecord): Promise<void>;
  getQuote(quoteId: string, sessionId: string): Promise<QuoteRecord | null>;
  acceptQuote(quoteId: string, sessionId: string): Promise<QuoteRecord>;
  createOrder(input: CreateOrderInput): Promise<OrderRecord>;
  getOrder(orderId: string, sessionId: string): Promise<OrderRecord | null>;
  bookOrder(input: BookOrderInput): Promise<OrderRecord>;
  /** OTA-029: events for one order, oldest first; [] when the order does
   *  not exist or belongs to another session (same rule as getOrder). */
  listOrderEvents(orderId: string, sessionId: string): Promise<OrderEvent[]>;
  /** OTA-030: safe reconciliation log for one order, oldest first; []
   *  when the order does not exist or belongs to another session
   *  (same rule as getOrder). The in-memory store has no worker, so
   *  it always returns [] — the log only exists where the worker runs. */
  listReconciliation(orderId: string, sessionId: string): Promise<ReconciliationEntry[]>;
  /** OTA-031 (TC-25): queue a re-read of the order from the provider.
   *  Idempotent per order: when a PENDING request already exists for
   *  this order, it is returned instead of queueing a second one. The
   *  caller must already have checked ownership + that the order is
   *  booked (DRAFT has no provider booking to read). */
  requestRetrieve(orderId: string, sessionId: string): Promise<RetrieveRequest>;
  /** OTA-039 (#40): raw worker heartbeat + outbox facts for the
   *  observability snapshot (counts/ages only, no ids or PII). */
  getWorkerHealthInput(): Promise<WorkerHealthInput>;
  /** OTA-040: every order whose order code OR PNR equals the normalised
   *  code (usually 0 or 1; a shared PNR can yield several — the caller
   *  must then require the contact to single out exactly one). */
  findOrdersByLookupCode(code: string): Promise<OrderRecord[]>;
  /** OTA-040: challenges created since `sinceIso` for this code+contact
   *  key and for this session (send-rate limits, decoys included). */
  countRecentLookupChallenges(
    requestKeyHash: string, sessionId: string, sinceIso: string,
  ): Promise<{ byKey: number; bySession: number }>;
  /** OTA-040: store a challenge (invalidating earlier unconsumed ones
   *  for the same order+contact) and, for a real match only, queue the
   *  OTP delivery (encrypted at rest in Postgres) in the same unit of
   *  work — no challenge without its delivery, no delivery without a
   *  challenge. */
  createLookupChallenge(
    rec: LookupChallengeRecord, delivery: LookupOtpDelivery | null,
  ): Promise<void>;
  /** OTA-040: atomically check + consume a challenge. Returns the order
   *  id and records the read grant on success; null for every failure
   *  (wrong/expired/used/exhausted/decoy/wrong session) so the API can
   *  answer one generic error. Attempts increment even on failure. */
  verifyLookupChallenge(input: {
    challengeId: string;
    sessionId: string;
    otpHash: string;
    nowIso: string;
    maxAttempts: number;
    grantHash: string;
    grantExpiresAt: string;
  }): Promise<{ orderId: string } | null>;
  /** OTA-040: the single order a live grant may read, else null. */
  getOrderByLookupGrant(
    grantHash: string, sessionId: string, nowIso: string,
  ): Promise<OrderRecord | null>;
  /** OTA-042: staff search across all orders (not session-scoped),
   *  newest first, each row carrying its case assignee (null =
   *  unassigned). The caller guarantees at least one criterion. */
  supportSearchOrders(criteria: SupportSearchCriteria): Promise<SupportOrderSummary[]>;
  /** OTA-042: one order + assignee + notes (oldest first), or null
   *  when the order does not exist. */
  getSupportCase(orderId: string): Promise<SupportCase | null>;
  /** OTA-042: claim a case atomically. Unassigned or already mine ->
   *  assign/keep; another staff member's case -> a support_lead takes
   *  it over (reassign), anyone else gets 409 SUPPORT_CASE_CLAIMED. */
  supportClaim(
    orderId: string, staffId: string, role: SupportRole,
  ): Promise<{ assignee: string; previousAssignee: string | null }>;
  /** OTA-042: release a case back to unassigned. Assignee or lead only
   *  (else 403); the case row stays with assignee NULL. */
  supportRelease(
    orderId: string, staffId: string, role: SupportRole,
  ): Promise<{ assignee: null; previousAssignee: string | null }>;
  /** OTA-042: add a staff note. Assignee or lead only (else 403). */
  supportAddNote(
    orderId: string, staffId: string, role: SupportRole, body: string,
  ): Promise<SupportNote>;
  /** OTA-042: queue a provider re-read for the order (assignee or lead
   *  only, else 403; DRAFT -> 422). Reuses requestRetrieve with the
   *  order's own session, so a pending sync dedupes. Never books. */
  supportSync(
    orderId: string, staffId: string, role: SupportRole,
  ): Promise<RetrieveRequest>;
  /** OTA-042: append one audit row. detail must carry no raw code,
   *  contact or note body (criteria types / hashes / counts only). */
  supportAudit(
    actor: string, action: SupportAuditAction,
    orderId: string | null, detail: Record<string, unknown>,
  ): Promise<void>;
  /** OTA-053: open (or reuse) the order's payment transaction.
   *  Session-scoped like getOrder (wrong session -> 404). Only a HELD,
   *  unblocked order with a payment deadline more than the safety
   *  buffer away may open one; otherwise a 422 StoreError and nothing
   *  is created. Follow-up #123: while net collected money is held
   *  (PAID/LATE_PAID not fully refunded) this refuses 409
   *  PAYMENT_ALREADY_COLLECTED and writes nothing — no new row and
   *  no reuse of a still-live OPEN session; fully refunded (net
   *  zero) may open fresh. Two tabs/retries share the one OPEN
   *  transaction (reused=true); an expired OPEN one is marked
   *  EXPIRED and replaced.
   *  The PAYMENT_TRANSACTION_CREATED order event is written in the same
   *  unit of work as the new row, and only on creation. `nowIso` is the
   *  caller's clock so expiry semantics are testable. The caller (API)
   *  decides whether the gateway is enabled at all — this method
   *  always creates a fake-gateway transaction when eligible. */
  createOrReusePaymentTransaction(
    orderId: string, sessionId: string, nowIso: string,
  ): Promise<CreatePaymentTransactionResult>;
  /** OTA-058: the order's latest payment transaction (newest
   *  createdAt, id as tiebreak), or null when none was ever opened.
   *  Read-only and NOT session-scoped by itself — callers authorise
   *  first (owning session for payment-status, lookup grant for the
   *  OTP view) and only then ask. No expiry sweep: an OPEN row past
   *  expiresAt is returned as stored; deriving EXPIRED for display
   *  is the caller's job, a read never writes. */
  latestPaymentTransaction(
    orderId: string,
  ): Promise<PaymentTransactionRecord | null>;
  /** OTA-054: apply one signature-verified IPN result (merchant +
   *  signature already checked by the API). Atomically: the first
   *  valid callback for an OPEN, unexpired transaction whose amount/
   *  currency match the snapshot moves it to PAID/FAILED and writes
   *  exactly one PAYMENT_TRANSACTION_PAID/FAILED order event in the
   *  same unit of work; exact repeats are DUPLICATE (no write),
   *  conflicting results on a terminal transaction are CONFLICT (never
   *  flips), and unknown/mismatched callbacks are REJECTED (no write).
   *  OTA-055: a verified PAID on an expired transaction becomes
   *  LATE_PAID + unassigned support case instead of REJECTED; a late
   *  FAILED there is still REJECTED. The order status is never
   *  changed here — ticketing after payment is OTA-056. */
  applyPaymentIpn(input: ApplyPaymentIpnInput): Promise<ApplyPaymentIpnResult>;
  /** OTA-055: staff reconciliation with a signed gateway-query result
   *  (lost-IPN path), scoped to the case assignee / support_lead.
   *  Same decision as applyPaymentIpn (source QUERY in the event),
   *  plus: the transaction must belong to this order or the result is
   *  REJECTED generically. A verified PAID on an expired transaction
   *  becomes LATE_PAID and opens an unassigned support case
   *  (support_escalated_at) in the same unit of work — order status
   *  untouched, no ticketing. */
  reconcilePaymentTransaction(
    input: ReconcilePaymentTransactionInput,
  ): Promise<ApplyPaymentIpnResult>;
  /** OTA-055: record an evidence-backed refund against a PAID/
   *  LATE_PAID transaction of this order (assignee-or-lead scope,
   *  Idempotency-Key replay/conflict semantics, cumulative cap,
   *  REFUNDED at 100%, PAYMENT_REFUND_RECORDED event in the same unit
   *  of work). Recording only — no money moves. */
  recordPaymentRefund(
    input: RecordPaymentRefundInput,
  ): Promise<RecordPaymentRefundResult>;
  /** OTA-056: claim the single ticketing initiation for an order
   *  (assignee-or-lead scope). Idempotency-Key replay returns the
   *  earlier attempt (duplicate, claimed=false — the caller must
   *  NOT call the provider again); a different key while an attempt
   *  is ISSUING/UNKNOWN/TICKETED is 409 TICKETING_ALREADY_INITIATED;
   *  only a FAILED (definitively not issued) history allows a fresh
   *  claim. Eligibility (HELD unblocked, PAID exact total, no
   *  refund, deadline ahead, every leg HELD for the full party) is
   *  checked under the order lock before the attempt row + event
   *  are written in the same unit of work. */
  claimTicketing(input: ClaimTicketingInput): Promise<ClaimTicketingResult>;
  /** OTA-056: the attempt a reconcile should query — by id, or the
   *  latest ISSUING/UNKNOWN/TICKETED attempt (else the latest
   *  FAILED, else null). Scope-checked like every support write. */
  getTicketingAttempt(
    orderId: string, staffId: string, role: SupportRole,
    attemptId?: string,
  ): Promise<TicketingAttemptRecord | null>;
  /** OTA-056: record provider documents for an attempt. Verifies
   *  exactly one ISSUED document per passenger per leg; only then
   *  attempt + order become TICKETED (documents + event in the same
   *  unit of work). A partial/duplicate/extra set leaves the
   *  attempt UNKNOWN with DOCUMENT_VERIFICATION_FAILED — the order
   *  is never marked ticketed on an unverified set. Completing an
   *  already-TICKETED attempt is a duplicate no-op. OTA-057: the
   *  TICKETED transition also queues the TICKET_ISSUED notification
   *  in the same unit of work (dedupe per ticket version, so the
   *  duplicate path queues nothing twice); a PAID-but-unticketed
   *  order never gets a ticket email. */
  completeTicketing(
    input: CompleteTicketingInput,
  ): Promise<TicketingAttemptRecord>;
  /** OTA-056: provider outcome unproven (timeout/error/reconcile
   *  still unknown): ISSUING -> UNKNOWN + event; already UNKNOWN /
   *  terminal states are returned unchanged. Blocks re-initiation. */
  markTicketingUnknown(
    input: TicketingTransitionInput & { reason: string },
  ): Promise<TicketingAttemptRecord>;
  /** OTA-056: definitively not issued (provider rejection or
   *  reconcile NOT_ISSUED): ISSUING/UNKNOWN -> FAILED + event, order
   *  stays HELD and a fresh initiation becomes safe. A TICKETED
   *  attempt is never un-ticketed here. */
  markTicketingFailed(
    input: TicketingTransitionInput & { reason: string },
  ): Promise<TicketingAttemptRecord>;
  /** OTA-057: itinerary for a verified delivery-link token. Returns
   *  the order + masked documents only while the order is TICKETED
   *  and `attemptId` is still its current ticket version (latest
   *  TICKETED attempt) with verified documents on file; null for a
   *  superseded version, a non-TICKETED order or an unknown order —
   *  the API answers all of them with one generic 404. Token
   *  signature/expiry are checked by the API before this call; the
   *  raw token never reaches the store. */
  getTicketedItinerary(
    orderId: string, attemptId: string,
  ): Promise<ItineraryRecord | null>;
  /** OTA-059: confirmation facts for one order (recorded refund
   *  total + latest ticketing attempt + masked documents when that
   *  attempt is TICKETED). Read-only and NOT session-scoped by
   *  itself — callers authorise first (owning session / lookup
   *  grant), exactly like latestPaymentTransaction. */
  orderConfirmationState(orderId: string): Promise<OrderConfirmationState>;
  close(): Promise<void>;
}

function checkQuoteUsable(quote: QuoteRecord): void {
  if (new Date(quote.expiresAt).getTime() <= Date.now()) throw errQuoteExpired();
  if (quote.status !== "ACTIVE") {
    throw new StoreError(
      422,
      "PRICE_NOT_ACCEPTED",
      "Giá đã thay đổi, vui lòng chấp thuận giá mới trước khi tạo đơn.",
      "ACCEPT_PRICE",
      false,
    );
  }
  // OTA-019: the server re-derives the total from the stored snapshot
  // (price breakdown + service fee) instead of trusting the stored total.
  // A snapshot whose lines no longer add up to its total must never be
  // ordered on — the customer re-quotes for a fresh, consistent quote.
  const selected = quote.offer.selectedPackage;
  if (selected) {
    const recomputed =
      selected.priceBreakdown.reduce((sum, l) => sum + l.totalVnd, 0) + quote.serviceFeeVnd;
    if (recomputed !== quote.totalPriceVnd) throw errTotalMismatch();
  }
}

/* ---------------- In-memory (tests / local without DATABASE_URL) ---------------- */

export class InMemoryStore implements Store {
  private searches = new Map<string, SearchRecord>();
  private quotes = new Map<string, QuoteRecord>();
  private orders = new Map<string, OrderRecord>();
  private commands = new Map<string, { commandId: string; orderId: string; clientRef: string }>();
  private idempotency = new Map<string, { hash: string; resourceId: string }>();
  /** OTA-029: mirror of the order_events table (same write rules). */
  private events: OrderEvent[] = [];
  private nextSeq = 1;
  /** OTA-031: mirror of the retrieve_requests table. The worker never
   *  runs against this store, so requests stay PENDING here — the API
   *  tests only check queueing + idempotency, not the worker apply. */
  private retrieveRequests: RetrieveRequest[] = [];
  /** OTA-040: mirror of order_lookup_challenges / _grants / otp outbox. */
  private lookupChallenges: LookupChallengeRecord[] = [];
  private lookupGrants = new Map<string, { orderId: string; sessionId: string; expiresAt: string }>();
  private lookupOutbox: { challengeId: string; channel: LookupChannel; destination: string; otp: string; expiresAt: string }[] = [];
  /** OTA-042: mirror of support_cases / support_notes / support_audit. */
  private supportCases = new Map<string, { assignee: string | null; claimedAt: string | null; updatedAt: string }>();
  private supportNotes: SupportNote[] = [];
  private supportAuditEntries: SupportAuditEntry[] = [];
  /** OTA-053: mirror of payment_transactions (one OPEN per order). */
  private paymentTransactions: PaymentTransactionRecord[] = [];
  /** OTA-055: mirror of payment_refunds (idempotency_key unique). */
  private paymentRefunds: (PaymentRefund & { idempotencyKey: string })[] = [];
  /** OTA-056: mirror of ticketing_attempts / ticket_documents. */
  private ticketingAttempts: (TicketingAttemptRecord & {
    idempotencyKey: string;
    verifiedDocuments: VerifiedTicketDocument[];
  })[] = [];
  /** OTA-057: mirror of notification_outbox TICKET_ISSUED rows
   *  (dedupe_key unique). The worker never drains this store, so
   *  rows stay PENDING here — API tests assert queueing/dedupe and
   *  payload hygiene; sending is the worker's tested path. */
  private ticketNotifications: (QueuedTicketNotification & {
    destination: string;
  })[] = [];

  private recordEvent(orderId: string, type: OrderEventType, payload: Record<string, unknown>): void {
    this.events.push({ seq: this.nextSeq++, orderId, type, payload, createdAt: new Date().toISOString() });
  }

  constructor(private systemConfig: SystemConfig = DEFAULT_SYSTEM_CONFIG) {}

  async ping(): Promise<void> {
    // In-memory store is ready whenever the process is.
  }
  async getSystemConfig(): Promise<SystemConfig> {
    return this.systemConfig;
  }
  async createSearch(rec: SearchRecord): Promise<void> {
    this.searches.set(rec.searchId, rec);
  }
  async getSearch(searchId: string, sessionId: string): Promise<SearchRecord | null> {
    const rec = this.searches.get(searchId);
    if (!rec || rec.sessionId !== sessionId) return null;
    // OTA-RT-01: legacy in-memory records predate tripType/returnDate.
    rec.tripType ??= "OW";
    rec.returnDate ??= null;
    return rec;
  }
  async hasQuoteFor(sessionId: string, searchId: string, offerId: string, packageId: string): Promise<boolean> {
    return [...this.quotes.values()].some(
      (q) => q.sessionId === sessionId && q.searchId === searchId && q.offerId === offerId && q.packageId === packageId,
    );
  }
  async createQuote(rec: QuoteRecord): Promise<void> {
    this.quotes.set(rec.quoteId, rec);
  }
  async getQuote(quoteId: string, sessionId: string): Promise<QuoteRecord | null> {
    const rec = this.quotes.get(quoteId);
    return rec && rec.sessionId === sessionId ? rec : null;
  }
  async acceptQuote(quoteId: string, sessionId: string): Promise<QuoteRecord> {
    const quote = await this.getQuote(quoteId, sessionId);
    if (!quote) throw errNotFound("Báo giá");
    if (new Date(quote.expiresAt).getTime() <= Date.now()) throw errQuoteExpired();
    quote.status = "ACTIVE";
    return quote;
  }
  async createOrder(input: CreateOrderInput): Promise<OrderRecord> {
    const idemKey = `${input.sessionId}|create-order|${input.idempotencyKey}`;
    const existing = this.idempotency.get(idemKey);
    if (existing) {
      if (existing.hash !== input.payloadHash) throw errIdempotencyConflict();
      const order = this.orders.get(existing.resourceId);
      if (order) return order;
    }
    if (!holdSalesOpen(this.systemConfig)) throw errHoldNotAccepting();
    const quote = await this.getQuote(input.quoteId, input.sessionId);
    if (!quote) throw errNotFound("Báo giá");
    checkQuoteUsable(quote);
    if ([...this.orders.values()].some((o) => o.quoteId === input.quoteId)) {
      throw new StoreError(409, "QUOTE_ALREADY_USED", "Báo giá này đã tạo đơn, không thể tạo đơn thứ hai.", "NONE", false);
    }
    const order: OrderRecord = {
      orderId: input.orderId,
      orderCode: input.orderCode,
      quoteId: input.quoteId,
      sessionId: input.sessionId,
      status: "DRAFT",
      totalPriceVnd: quote.totalPriceVnd,
      serviceFeeVnd: quote.serviceFeeVnd,
      holdCode: null,
      holdUntil: null,
      payBy: null,
      // OTA-030: no provider confirmation yet.
      pnr: null,
      bookedTotalPriceVnd: null,
      priceDeltaVnd: null,
      passengers: input.passengers,
      contact: input.contact,
      offer: quote.offer,
      scenario: quote.scenario,
      providerBookingCode: null,
      providerPaymentStatus: null,
      providerPaymentInstructions: null,
      providerSnapshot: quote.providerSnapshot
        ? structuredClone(quote.providerSnapshot)
        : undefined,
      createdAt: new Date().toISOString(),
      // OTA-028: deep copy — later mutation of the caller's snapshot
      // (or of the quote) must never rewrite the stored acceptance.
      priceSnapshot: structuredClone(input.priceSnapshot),
      // OTA-031: never synced from the provider yet.
      retrieveVersion: 0,
      lastRetrievedAt: null,
      // OTA-032: no payment lock until the hold is dispatched.
      paymentLockExpiresAt: null,
      supportEscalatedAt: null,
      // OTA-RT-01: legs from the quoted offer (RT: outbound+return),
      // not sent to the provider yet.
      legs: initialOrderLegs(quote, input.passengers.length),
      scheduleChangedAt: null,
      priceMismatchAt: null,
    };
    this.orders.set(order.orderId, order);
    this.idempotency.set(idemKey, { hash: input.payloadHash, resourceId: order.orderId });
    // OTA-029 (TC-18): the event is part of the same (in-memory) unit of
    // work as the order row — no order without its ORDER_CREATED event.
    this.recordEvent(order.orderId, "ORDER_CREATED", {
      orderCode: order.orderCode,
      quoteId: order.quoteId,
      totalPriceVnd: order.totalPriceVnd,
      serviceFeeVnd: order.serviceFeeVnd,
    });
    return order;
  }
  async getOrder(orderId: string, sessionId: string): Promise<OrderRecord | null> {
    const rec = this.orders.get(orderId);
    return rec && rec.sessionId === sessionId ? rec : null;
  }
  async listOrderEvents(orderId: string, sessionId: string): Promise<OrderEvent[]> {
    const rec = this.orders.get(orderId);
    if (!rec || rec.sessionId !== sessionId) return [];
    return this.events.filter((e) => e.orderId === orderId);
  }
  async listReconciliation(): Promise<ReconciliationEntry[]> {
    // OTA-030: the in-memory store has no worker, so no reconciliation
    // rows are ever written here; Postgres is where the log lives.
    return [];
  }
  async requestRetrieve(orderId: string, sessionId: string): Promise<RetrieveRequest> {
    // OTA-031: one PENDING request per order — a second call while one
    // is pending returns the existing request instead of queueing a
    // duplicate (same rule as the partial unique index in PgStore).
    const existing = this.retrieveRequests.find(
      (r) => r.orderId === orderId && r.sessionId === sessionId && r.status === "PENDING",
    );
    if (existing) return existing;
    const request: RetrieveRequest = {
      retrieveId: randomUUID(),
      orderId,
      sessionId,
      status: "PENDING",
      outcome: null,
      sourceVersion: null,
      note: "",
      createdAt: new Date().toISOString(),
    };
    this.retrieveRequests.push(request);
    return request;
  }
  async bookOrder(input: BookOrderInput): Promise<OrderRecord> {
    const order = await this.getOrder(input.orderId, input.sessionId);
    if (!order) throw errNotFound("Đơn hàng");
    const idemKey = `${input.sessionId}|book|${input.idempotencyKey}`;
    const existing = this.idempotency.get(idemKey);
    if (existing) {
      if (existing.hash !== input.payloadHash) throw errIdempotencyConflict();
      return order;
    }
    // One hold command per order: re-book in any non-DRAFT state just
    // returns current state, never creates a second command.
    if (order.status === "DRAFT" && !this.commands.has(order.orderId)) {
      if (!holdSalesOpen(this.systemConfig)) throw errHoldNotAccepting();
      this.commands.set(order.orderId, { commandId: input.commandId, orderId: order.orderId, clientRef: input.clientRef });
      order.status = "PENDING";
      // OTA-029 (TC-18): exactly one BOOK_INITIATED per hold command —
      // a replay or a second key on an already-PENDING order adds none.
      this.recordEvent(order.orderId, "BOOK_INITIATED", {
        commandId: input.commandId,
        clientRef: input.clientRef,
        scenario: order.scenario,
      });
    }
    this.idempotency.set(idemKey, { hash: input.payloadHash, resourceId: order.orderId });
    return order;
  }
  /** Test/inspection helper: number of hold commands created. */
  commandCount(): number {
    return this.commands.size;
  }
  async getWorkerHealthInput(): Promise<WorkerHealthInput> {
    // No worker runs against the in-memory store: heartbeat is always
    // absent (WORKER_DOWN is the honest signal) and queued commands are
    // the ones bookOrder created but nobody will drain here.
    return {
      lastHeartbeatAt: null,
      workerCount: 0,
      outbox: {
        pending: this.commands.size,
        dispatching: 0,
        unknown: 0,
        retrievePending: this.retrieveRequests.filter((r) => r.status === "PENDING").length,
        oldestPendingAt: null,
        oldestDispatchingAt: null,
        oldestRetrievePendingAt:
          this.retrieveRequests.find((r) => r.status === "PENDING")?.createdAt ?? null,
      },
    };
  }
  /** OTA-029 test helper: number of events recorded for one order. */
  eventCount(orderId?: string): number {
    return orderId === undefined ? this.events.length : this.events.filter((e) => e.orderId === orderId).length;
  }
  async findOrdersByLookupCode(code: string): Promise<OrderRecord[]> {
    return [...this.orders.values()].filter(
      (o) => o.orderCode.toUpperCase() === code || (o.pnr ?? "").toUpperCase() === code ||
        (o.providerBookingCode ?? "").toUpperCase() === code,
    );
  }
  async countRecentLookupChallenges(
    requestKeyHash: string, sessionId: string, sinceIso: string,
  ): Promise<{ byKey: number; bySession: number }> {
    const recent = this.lookupChallenges.filter((c) => c.createdAt >= sinceIso);
    return {
      byKey: recent.filter((c) => c.requestKeyHash === requestKeyHash).length,
      bySession: recent.filter((c) => c.sessionId === sessionId).length,
    };
  }
  async createLookupChallenge(
    rec: LookupChallengeRecord, delivery: LookupOtpDelivery | null,
  ): Promise<void> {
    // OTA-068: this mirror holds OTP deliveries in plaintext (no
    // worker drains it), so expired deliveries/challenges/grants are
    // pruned opportunistically instead of accumulating forever.
    // Challenges outlive expiry by the 15-minute rate-limit window
    // (countRecentLookupChallenges) before they are dropped.
    const pruneBefore = new Date(
      new Date(rec.createdAt).getTime() - 15 * 60_000,
    ).toISOString();
    this.lookupOutbox = this.lookupOutbox.filter((d) => d.expiresAt > rec.createdAt);
    this.lookupChallenges = this.lookupChallenges.filter(
      (c) => c.expiresAt > pruneBefore,
    );
    for (const [hash, g] of this.lookupGrants) {
      if (g.expiresAt <= rec.createdAt) this.lookupGrants.delete(hash);
    }
    if (rec.orderId) {
      for (const c of this.lookupChallenges) {
        if (c.orderId === rec.orderId && !c.consumedAt) {
          c.consumedAt = rec.createdAt; // superseded by the resend
        }
      }
    }
    this.lookupChallenges.push({ ...rec });
    if (delivery) {
      this.lookupOutbox.push({
        challengeId: rec.challengeId, channel: delivery.channel,
        destination: delivery.destination, otp: delivery.otp, expiresAt: rec.expiresAt,
      });
    }
  }
  async verifyLookupChallenge(input: {
    challengeId: string; sessionId: string; otpHash: string; nowIso: string;
    maxAttempts: number; grantHash: string; grantExpiresAt: string;
  }): Promise<{ orderId: string } | null> {
    const c = this.lookupChallenges.find((x) => x.challengeId === input.challengeId);
    if (!c || c.sessionId !== input.sessionId) return null;
    c.attempts += 1;
    if (
      !c.orderId || c.consumedAt || c.expiresAt <= input.nowIso ||
      c.attempts > input.maxAttempts || !hashesEqual(c.otpHash, input.otpHash)
    ) return null;
    c.consumedAt = input.nowIso;
    this.lookupGrants.set(input.grantHash, {
      orderId: c.orderId, sessionId: input.sessionId, expiresAt: input.grantExpiresAt,
    });
    return { orderId: c.orderId };
  }
  async getOrderByLookupGrant(
    grantHash: string, sessionId: string, nowIso: string,
  ): Promise<OrderRecord | null> {
    const g = this.lookupGrants.get(grantHash);
    if (!g || g.sessionId !== sessionId || g.expiresAt <= nowIso) return null;
    return this.orders.get(g.orderId) ?? null;
  }
  /** OTA-040 test helper: queued OTP deliveries (never exposed by API). */
  lookupOutboxCount(): number {
    return this.lookupOutbox.length;
  }
  /** OTA-060: operations facts from the in-memory mirrors. Refund
   *  evidence/reason/recordedBy and gateway refs never enter here. */
  private supportOperationsFacts(orderId: string): SupportOperationsFacts {
    const attempt = this.ticketingAttempts
      .filter((a) => a.orderId === orderId)
      .at(-1);
    return {
      agencyRefundedTotalVnd: agencyRefundedTotalFromNotes(
        this.supportNotes
          .filter((n) => n.orderId === orderId)
          .map((n) => n.body),
      ),
      transactions: this.paymentTransactions
        .filter((t) => t.orderId === orderId)
        .map((t) => ({
          paymentTransactionId: t.paymentTransactionId,
          status: t.status,
          amountVnd: t.amountVnd,
          currency: t.currency,
          refundedTotalVnd: this.paymentRefunds
            .filter((r) => r.paymentTransactionId === t.paymentTransactionId)
            .reduce((sum, r) => sum + r.amountVnd, 0),
          resultAt: t.resultAt,
          expiresAt: t.expiresAt,
          createdAt: t.createdAt,
        })),
      ticketing: attempt
        ? {
            attemptId: attempt.attemptId,
            status: attempt.status,
            documents: attempt.status === "TICKETED"
              ? publicTicketDocuments(attempt.verifiedDocuments)
              : [],
          }
        : null,
    };
  }
  async supportSearchOrders(criteria: SupportSearchCriteria): Promise<SupportOrderSummary[]> {
    const code = criteria.code?.toUpperCase();
    const nowIso = criteria.nowIso ?? new Date().toISOString();
    return [...this.orders.values()]
      .filter((o) => {
        if (code && o.orderCode.toUpperCase() !== code && (o.pnr ?? "").toUpperCase() !== code) return false;
        if (criteria.status && o.status !== criteria.status) return false;
        if (criteria.assignee !== undefined) {
          const assignee = this.supportCases.get(o.orderId)?.assignee ?? null;
          if (criteria.assignee === "unassigned" ? assignee !== null : assignee !== criteria.assignee) return false;
        }
        if (criteria.createdFrom && o.createdAt < criteria.createdFrom) return false;
        if (criteria.createdTo && o.createdAt > criteria.createdTo) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      // OTA-060: queue classification BEFORE the limit, exactly like
      // the PgStore SQL predicate — a queue member older than the
      // first page of non-members must still be found.
      .map((order) => ({
        order,
        assignee: this.supportCases.get(order.orderId)?.assignee ?? null,
        operations: deriveSupportOperations(
          order, this.supportOperationsFacts(order.orderId), nowIso,
        ),
      }))
      .filter((r) => criteria.queue === undefined ||
        r.operations.queues.includes(criteria.queue))
      .slice(0, criteria.limit);
  }
  async getSupportCase(orderId: string): Promise<SupportCase | null> {
    const order = this.orders.get(orderId);
    if (!order) return null;
    return {
      order,
      assignee: this.supportCases.get(orderId)?.assignee ?? null,
      notes: this.supportNotes.filter((n) => n.orderId === orderId),
      operations: deriveSupportOperations(
        order, this.supportOperationsFacts(orderId),
        new Date().toISOString(),
      ),
    };
  }
  /** OTA-042: the assignee/lead scope check shared by note/sync/release. */
  private supportOrderOrThrow(orderId: string): OrderRecord {
    const order = this.orders.get(orderId);
    if (!order) throw errNotFound("Đơn hàng");
    return order;
  }
  private checkSupportScope(orderId: string, staffId: string, role: SupportRole): string | null {
    const assignee = this.supportCases.get(orderId)?.assignee ?? null;
    if (assignee !== staffId && role !== "support_lead") throw errSupportForbidden();
    return assignee;
  }
  async supportClaim(
    orderId: string, staffId: string, role: SupportRole,
  ): Promise<{ assignee: string; previousAssignee: string | null }> {
    this.supportOrderOrThrow(orderId);
    const existing = this.supportCases.get(orderId);
    const previousAssignee = existing?.assignee ?? null;
    if (previousAssignee !== null && previousAssignee !== staffId && role !== "support_lead") {
      throw errSupportClaimed();
    }
    const now = new Date().toISOString();
    this.supportCases.set(orderId, {
      assignee: staffId,
      claimedAt: previousAssignee === staffId ? (existing?.claimedAt ?? now) : now,
      updatedAt: now,
    });
    return { assignee: staffId, previousAssignee };
  }
  async supportRelease(
    orderId: string, staffId: string, role: SupportRole,
  ): Promise<{ assignee: null; previousAssignee: string | null }> {
    this.supportOrderOrThrow(orderId);
    const previousAssignee = this.checkSupportScope(orderId, staffId, role);
    this.supportCases.set(orderId, {
      assignee: null, claimedAt: null, updatedAt: new Date().toISOString(),
    });
    return { assignee: null, previousAssignee };
  }
  async supportAddNote(
    orderId: string, staffId: string, role: SupportRole, body: string,
  ): Promise<SupportNote> {
    this.supportOrderOrThrow(orderId);
    this.checkSupportScope(orderId, staffId, role);
    const note: SupportNote = {
      id: randomUUID(), orderId, author: staffId, body,
      createdAt: new Date().toISOString(),
    };
    this.supportNotes.push(note);
    return note;
  }
  async supportSync(
    orderId: string, staffId: string, role: SupportRole,
  ): Promise<RetrieveRequest> {
    const order = this.supportOrderOrThrow(orderId);
    this.checkSupportScope(orderId, staffId, role);
    if (order.status === "DRAFT") throw errSupportSyncDraft();
    return this.requestRetrieve(orderId, order.sessionId);
  }
  async supportAudit(
    actor: string, action: SupportAuditAction,
    orderId: string | null, detail: Record<string, unknown>,
  ): Promise<void> {
    this.supportAuditEntries.push({
      orderId, actor, action, detail, createdAt: new Date().toISOString(),
    });
  }
  /** OTA-042 test helper: the audit trail (never exposed by API). */
  supportAuditLog(): SupportAuditEntry[] {
    return [...this.supportAuditEntries];
  }
  async createOrReusePaymentTransaction(
    orderId: string, sessionId: string, nowIso: string,
  ): Promise<CreatePaymentTransactionResult> {
    // No awaits in this body: the check-sweep-create sequence is atomic
    // in-process, mirroring the Postgres order-row lock — two tabs
    // racing here still share the one OPEN transaction.
    const order = this.orders.get(orderId);
    if (!order || order.sessionId !== sessionId) throw errNotFound("Đơn hàng");
    const expiresAt = paymentTransactionExpiresAt({
      status: order.status,
      scheduleChanged:
        order.scheduleChangedAt !== null || order.legs.some((l) => l.scheduleChanged),
      priceMismatch: order.priceMismatchAt !== null,
      providerPaymentRecorded:
        isProviderPaymentRecordedStatus(order.providerPaymentStatus),
      payBy: order.payBy,
      holdUntil: order.holdUntil,
      nowMs: new Date(nowIso).getTime(),
    });
    // Follow-up #123: after eligibility, before sweep/reuse — a
    // 409 here writes nothing and never hands a live OPEN back.
    assertNoNetCollectedPayment(
      this.paymentTransactions
        .filter((t) => t.orderId === orderId &&
          (t.status === "PAID" || t.status === "LATE_PAID" ||
            t.status === "REFUNDED"))
        .reduce((sum, t) => sum + t.amountVnd, 0) -
      this.paymentRefunds
        .filter((r) => r.orderId === orderId)
        .reduce((sum, r) => sum + r.amountVnd, 0),
    );
    for (const t of this.paymentTransactions) {
      if (t.orderId === orderId && t.status === "OPEN" && t.expiresAt <= nowIso) {
        t.status = "EXPIRED";
      }
    }
    const open = this.paymentTransactions.find(
      (t) => t.orderId === orderId && t.status === "OPEN",
    );
    if (open) return { transaction: { ...open }, reused: true };
    // OTA-074: reuse above is an old transaction answering; creating
    // a NEW session is the dangerous write the flag locks.
    if (!paymentSalesOpen(this.systemConfig)) {
      throw errPaymentNotAccepting();
    }
    const paymentTransactionId = randomUUID();
    const transaction: PaymentTransactionRecord = {
      paymentTransactionId,
      orderId,
      // Server snapshot total; the client never supplies an amount.
      amountVnd: order.totalPriceVnd,
      currency: "VND",
      status: "OPEN",
      gateway: "fake",
      redirectUrl: fakeGatewayRedirectUrl(paymentTransactionId),
      expiresAt,
      createdAt: nowIso,
      gatewayTransactionId: null,
      resultAt: null,
    };
    this.paymentTransactions.push(transaction);
    // OTA-029 pattern: event in the same unit of work, creation only,
    // non-PII payload (ids + amount + expiry).
    this.recordEvent(orderId, "PAYMENT_TRANSACTION_CREATED", {
      paymentTransactionId,
      amountVnd: transaction.amountVnd,
      currency: transaction.currency,
      gateway: transaction.gateway,
      expiresAt: transaction.expiresAt,
    });
    return { transaction: { ...transaction }, reused: false };
  }
  async latestPaymentTransaction(
    orderId: string,
  ): Promise<PaymentTransactionRecord | null> {
    // OTA-058: newest by createdAt, id tiebreak — same ordering as
    // the Postgres ORDER BY created_at DESC, id DESC.
    let latest: PaymentTransactionRecord | null = null;
    for (const t of this.paymentTransactions) {
      if (t.orderId !== orderId) continue;
      if (!latest || t.createdAt > latest.createdAt ||
          (t.createdAt === latest.createdAt &&
            t.paymentTransactionId > latest.paymentTransactionId)) {
        latest = t;
      }
    }
    return latest ? { ...latest } : null;
  }
  async orderConfirmationState(
    orderId: string,
  ): Promise<OrderConfirmationState> {
    const refundedTotalVnd = this.paymentRefunds
      .filter((r) => r.orderId === orderId)
      .reduce((sum, r) => sum + r.amountVnd, 0);
    // Latest attempt = last claimed (insertion order mirrors the
    // Postgres created_at/id ordering for sequential claims).
    const attempt = this.ticketingAttempts
      .filter((a) => a.orderId === orderId)
      .at(-1);
    return {
      refundedTotalVnd,
      ticketingStatus: attempt?.status ?? null,
      documents: attempt?.status === "TICKETED"
        ? publicTicketDocuments(attempt.verifiedDocuments)
        : [],
    };
  }
  /**
   * OTA-054/055 shared apply for both sources. No awaits in this body:
   * find-decide-apply is atomic in-process, mirroring the Postgres
   * row locks — concurrent duplicate results still apply exactly
   * once, and a LATE_PAID opens its support case in the same unit.
   */
  private applyPaymentResult(
    tx: PaymentTransactionRecord, input: ApplyPaymentIpnInput,
  ): ApplyPaymentIpnResult {
    const { outcome, nextStatus } = paymentResultDecision(
      tx,
      input,
      this.paymentTransactions.some(
        (t) => t.paymentTransactionId !== tx.paymentTransactionId &&
          t.gatewayTransactionId === input.gatewayTransactionId,
      ),
    );
    if (outcome !== "APPLIED" || nextStatus === null) {
      return { outcome, transaction: { ...tx } };
    }
    tx.status = nextStatus;
    tx.gatewayTransactionId = input.gatewayTransactionId;
    tx.resultAt = input.nowIso;
    if (nextStatus === "LATE_PAID") {
      // Hand the order to support unassigned (an existing case keeps
      // its assignee); the order status itself is never changed and
      // nothing is ticketed (OTA-056).
      if (!this.supportCases.has(tx.orderId)) {
        this.supportCases.set(tx.orderId, {
          assignee: null, claimedAt: null, updatedAt: input.nowIso,
        });
      }
      const order = this.orders.get(tx.orderId);
      if (order && order.supportEscalatedAt === null) {
        order.supportEscalatedAt = input.nowIso;
      }
    }
    // OTA-029 pattern: the result event in the same unit of work,
    // exactly once.
    this.recordEvent(
      tx.orderId,
      paymentResultEventType(nextStatus),
      paymentResultEventPayload(tx, input, nextStatus),
    );
    return { outcome, transaction: { ...tx } };
  }
  async applyPaymentIpn(input: ApplyPaymentIpnInput): Promise<ApplyPaymentIpnResult> {
    const tx = this.paymentTransactions.find(
      (t) => t.paymentTransactionId === input.paymentTransactionId,
    );
    if (!tx) return { outcome: "REJECTED", transaction: null };
    return this.applyPaymentResult(tx, input);
  }
  async reconcilePaymentTransaction(
    input: ReconcilePaymentTransactionInput,
  ): Promise<ApplyPaymentIpnResult> {
    // Scope first (404 unknown order / 403 not assignee-or-lead, like
    // every support write); only then the generic result decision, so
    // a transaction of another order is indistinguishable from an
    // unknown one. No awaits: atomic in-process, like applyPaymentIpn.
    this.supportOrderOrThrow(input.orderId);
    this.checkSupportScope(input.orderId, input.staffId, input.role);
    const tx = this.paymentTransactions.find(
      (t) => t.paymentTransactionId === input.paymentTransactionId,
    );
    if (!tx || tx.orderId !== input.orderId) {
      return { outcome: "REJECTED", transaction: null };
    }
    return this.applyPaymentResult(tx, input);
  }
  async recordPaymentRefund(
    input: RecordPaymentRefundInput,
  ): Promise<RecordPaymentRefundResult> {
    // No awaits in this body: scope-check, idempotency, cumulative
    // cap and insert are atomic in-process, mirroring the Postgres
    // order+transaction row locks — concurrent recordings cannot
    // overshoot the paid amount or double-record one key.
    this.supportOrderOrThrow(input.orderId);
    this.checkSupportScope(input.orderId, input.staffId, input.role);
    const refundedTotalFor = (paymentTransactionId: string): number =>
      this.paymentRefunds
        .filter((r) => r.paymentTransactionId === paymentTransactionId)
        .reduce((sum, r) => sum + r.amountVnd, 0);
    const existing = this.paymentRefunds.find(
      (r) => r.idempotencyKey === input.idempotencyKey,
    );
    if (existing) {
      if (!sameRefundPayload(existing, input)) throw errIdempotencyConflict();
      const tx = this.paymentTransactions.find(
        (t) => t.paymentTransactionId === existing.paymentTransactionId,
      );
      return {
        refund: publicPaymentRefund(existing),
        duplicate: true,
        // The transaction always exists (FK in Postgres).
        transactionStatus: tx?.status ?? "REFUNDED",
        refundedTotalVnd: refundedTotalFor(existing.paymentTransactionId),
      };
    }
    const tx = this.paymentTransactions.find(
      (t) => t.paymentTransactionId === input.paymentTransactionId,
    );
    // Unknown and other-order transactions answer the same 404.
    if (!tx || tx.orderId !== input.orderId) throw errNotFound("Giao dịch thanh toán");
    // OTA-056: a ticketed order must not record a refund without a
    // void/cancel flow (later OTA) — that would leave live tickets
    // on returned money.
    if (this.orders.get(input.orderId)?.status === "TICKETED") {
      throw errPaymentRefundNotAllowed();
    }
    // OTA-066: same guard one step earlier — while a ticketing
    // attempt funded by THIS transaction is ISSUING/UNKNOWN (the
    // provider call is in flight or its outcome is unproven), a
    // refund here would let completion ticket on returned money.
    // Scoped to the funding transaction: refunding a duplicate
    // collection on another transaction stays allowed.
    if (this.ticketingAttempts.some(
      (a) => a.orderId === input.orderId &&
        a.paymentTransactionId === tx.paymentTransactionId &&
        a.status !== "FAILED",
    )) {
      throw errPaymentRefundNotAllowed();
    }
    if (tx.status !== "PAID" && tx.status !== "LATE_PAID") {
      throw errPaymentRefundNotAllowed();
    }
    const refundedTotalVnd = refundedTotalFor(tx.paymentTransactionId) + input.amountVnd;
    if (refundedTotalVnd > tx.amountVnd) throw errPaymentRefundExceeds();
    const refund: PaymentRefund = {
      refundId: randomUUID(),
      paymentTransactionId: tx.paymentTransactionId,
      orderId: tx.orderId,
      amountVnd: input.amountVnd,
      currency: "VND",
      reason: input.reason,
      evidenceRef: input.evidenceRef,
      recordedBy: input.staffId,
      createdAt: input.nowIso,
    };
    this.paymentRefunds.push({ ...refund, idempotencyKey: input.idempotencyKey });
    if (refundedTotalVnd === tx.amountVnd) tx.status = "REFUNDED";
    // OTA-029 pattern: event in the same unit of work; ids + amount +
    // reason only, never the evidence reference.
    this.recordEvent(tx.orderId, "PAYMENT_REFUND_RECORDED", {
      refundId: refund.refundId,
      paymentTransactionId: tx.paymentTransactionId,
      amountVnd: refund.amountVnd,
      currency: refund.currency,
      reason: refund.reason,
      refundedTotalVnd,
      transactionStatus: tx.status,
      recordedBy: refund.recordedBy,
    });
    return {
      refund, duplicate: false,
      transactionStatus: tx.status, refundedTotalVnd,
    };
  }

  /** OTA-056: public copy of a stored attempt (no idempotency key,
   *  documents masked only). */
  private publicTicketingAttempt(
    stored: (typeof this.ticketingAttempts)[number],
  ): TicketingAttemptRecord {
    const { idempotencyKey, verifiedDocuments, ...attempt } = stored;
    void idempotencyKey;
    return {
      ...attempt,
      expectedDirections: [...attempt.expectedDirections],
      documents: publicTicketDocuments(verifiedDocuments),
    };
  }
  async claimTicketing(input: ClaimTicketingInput): Promise<ClaimTicketingResult> {
    // No awaits: scope, replay, single-initiator, eligibility and
    // insert are atomic in-process, mirroring the Postgres order
    // lock + partial unique index — two staff racing still produce
    // exactly one claimed attempt.
    const order = this.supportOrderOrThrow(input.orderId);
    this.checkSupportScope(input.orderId, input.staffId, input.role);
    const replay = this.ticketingAttempts.find(
      (a) => a.idempotencyKey === input.idempotencyKey,
    );
    if (replay) {
      if (replay.orderId !== input.orderId ||
          replay.paymentTransactionId !== input.paymentTransactionId) {
        throw errIdempotencyConflict();
      }
      return {
        attempt: this.publicTicketingAttempt(replay),
        claimed: false, duplicate: true,
      };
    }
    // OTA-074: replay above answers the old attempt; a NEW claim is
    // the dangerous write the ticketing flag locks.
    if (!ticketingOpen(this.systemConfig)) {
      throw errTicketingNotAccepting();
    }
    const active = this.ticketingAttempts.find(
      (a) => a.orderId === input.orderId && a.status !== "FAILED",
    );
    if (active) throw errTicketingAlreadyInitiated();
    const tx = this.paymentTransactions.find(
      (t) => t.paymentTransactionId === input.paymentTransactionId,
    );
    // Unknown and other-order transactions answer the same 404.
    if (!tx || tx.orderId !== input.orderId) {
      throw errNotFound("Giao dịch thanh toán");
    }
    const directions = checkTicketingEligibility({
      status: order.status,
      scheduleChanged:
        order.scheduleChangedAt !== null ||
        order.legs.some((l) => l.scheduleChanged),
      priceMismatch: order.priceMismatchAt !== null,
      pnr: order.pnr,
      holdUntil: order.holdUntil,
      payBy: order.payBy,
      passengerCount: order.passengers.length,
      legs: order.legs,
      totalPriceVnd: order.totalPriceVnd,
      transaction: tx,
      refundedTotalVnd: this.paymentRefunds
        .filter((r) => r.paymentTransactionId === tx.paymentTransactionId)
        .reduce((sum, r) => sum + r.amountVnd, 0),
      nowIso: input.nowIso,
    });
    const attempt: (typeof this.ticketingAttempts)[number] = {
      attemptId: randomUUID(),
      orderId: input.orderId,
      paymentTransactionId: input.paymentTransactionId,
      status: "ISSUING",
      provider: "fake",
      initiatedBy: input.staffId,
      expectedPassengerCount: order.passengers.length,
      expectedDirections: directions,
      failureReason: null,
      documents: [],
      createdAt: input.nowIso,
      updatedAt: input.nowIso,
      idempotencyKey: input.idempotencyKey,
      verifiedDocuments: [],
    };
    this.ticketingAttempts.push(attempt);
    this.recordEvent(input.orderId, "TICKETING_INITIATED", {
      attemptId: attempt.attemptId,
      paymentTransactionId: input.paymentTransactionId,
      provider: "fake",
      initiatedBy: input.staffId,
      expectedPassengerCount: attempt.expectedPassengerCount,
      expectedDirections: directions,
    });
    return {
      attempt: this.publicTicketingAttempt(attempt),
      claimed: true, duplicate: false,
    };
  }
  async getTicketingAttempt(
    orderId: string, staffId: string, role: SupportRole, attemptId?: string,
  ): Promise<TicketingAttemptRecord | null> {
    this.supportOrderOrThrow(orderId);
    this.checkSupportScope(orderId, staffId, role);
    const mine = this.ticketingAttempts.filter((a) => a.orderId === orderId);
    const found = attemptId
      ? mine.find((a) => a.attemptId === attemptId)
      : (mine.filter((a) => a.status !== "FAILED").at(-1) ?? mine.at(-1));
    return found ? this.publicTicketingAttempt(found) : null;
  }
  /** OTA-056 shared transition lookup: scope + attempt ownership. */
  private ticketingAttemptOrThrow(
    input: TicketingTransitionInput,
  ): (typeof this.ticketingAttempts)[number] {
    this.supportOrderOrThrow(input.orderId);
    this.checkSupportScope(input.orderId, input.staffId, input.role);
    const attempt = this.ticketingAttempts.find(
      (a) => a.attemptId === input.attemptId && a.orderId === input.orderId,
    );
    if (!attempt) throw errNotFound("Lượt xuất vé");
    return attempt;
  }
  /** OTA-057: queue the ticket email for one ticket version,
   *  exactly once (dedupe key). No contact email -> no row, like
   *  the worker's enqueueNotification. The payload carries masked
   *  facts + the version only; the signed link is minted by the
   *  worker at send time and never stored. */
  private enqueueTicketIssuedNotification(
    order: OrderRecord,
    attemptId: string,
    documentsMasked: string[],
    nowIso: string,
  ): void {
    const dedupeKey = ticketIssuedDedupeKey(order.orderId, attemptId);
    if (this.ticketNotifications.some((n) => n.dedupeKey === dedupeKey)) {
      return;
    }
    const destination = order.contact.email?.trim() ?? "";
    if (!destination) return;
    this.ticketNotifications.push({
      notificationId: randomUUID(),
      orderId: order.orderId,
      kind: "TICKET_ISSUED",
      dedupeKey,
      channel: "email",
      payload: ticketIssuedPayload({
        orderCode: order.orderCode,
        origin: order.offer.origin ?? null,
        destination: order.offer.destination ?? null,
        departureAt: order.offer.departureAt ?? null,
        totalPriceVnd: order.totalPriceVnd,
        attemptId,
        documentsMasked,
      }),
      status: "PENDING",
      scheduledFor: nowIso,
      destination,
    });
  }
  async completeTicketing(
    input: CompleteTicketingInput,
  ): Promise<TicketingAttemptRecord> {
    const attempt = this.ticketingAttemptOrThrow(input);
    if (attempt.status === "TICKETED") {
      // OTA-057: replay/reconcile of the same version queues
      // nothing twice (dedupe), and backfills the row for an order
      // ticketed before OTA-057 shipped — but only while the order
      // is still TICKETED.
      const order = this.orders.get(input.orderId);
      if (order?.status === "TICKETED") {
        this.enqueueTicketIssuedNotification(
          order, attempt.attemptId,
          publicTicketDocuments(attempt.verifiedDocuments)
            .map((d) => d.documentMasked),
          input.nowIso,
        );
      }
      return this.publicTicketingAttempt(attempt);
    }
    const order = this.orders.get(input.orderId) as OrderRecord;
    // OTA-066: recheck funding at completion, not only at claim —
    // a refund recorded after the claim (another path, legacy row)
    // must park the attempt UNKNOWN for support instead of
    // ticketing on returned money. The provider may already hold
    // tickets, so this is a conflict to resolve, never FAILED.
    const fundingTx = this.paymentTransactions.find(
      (t) => t.paymentTransactionId === attempt.paymentTransactionId,
    );
    const fundingRefundedVnd = this.paymentRefunds
      .filter((r) => r.paymentTransactionId === attempt.paymentTransactionId)
      .reduce((sum, r) => sum + r.amountVnd, 0);
    const fundingIntact = fundingTx?.status === "PAID" &&
      fundingRefundedVnd === 0;
    const verified = verifyTicketDocuments(attempt, input.documents);
    // One document number must never ticket two attempts/orders.
    const hashUsedElsewhere = verified !== null && this.ticketingAttempts.some(
      (a) => a.attemptId !== attempt.attemptId &&
        a.verifiedDocuments.some((d) =>
          verified.some((v) => v.documentHash === d.documentHash)),
    );
    // A verified set arriving for a FAILED attempt (provider said
    // NOT_ISSUED, then documents appear) or for an order that left
    // HELD contradicts what was proven — park it UNKNOWN for a
    // human instead of ticketing or freeing a second initiation.
    if (!verified || hashUsedElsewhere || !fundingIntact ||
        attempt.status === "FAILED" || order.status !== "HELD") {
      const reason = !verified || hashUsedElsewhere
        ? "DOCUMENT_VERIFICATION_FAILED"
        : "TICKETING_STATE_CONFLICT";
      if (attempt.status !== "UNKNOWN" || attempt.failureReason !== reason) {
        attempt.status = "UNKNOWN";
        attempt.failureReason = reason;
        attempt.updatedAt = input.nowIso;
        if (order.supportEscalatedAt === null) {
          order.supportEscalatedAt = input.nowIso;
        }
        this.recordEvent(input.orderId, "TICKETING_UNKNOWN", {
          attemptId: attempt.attemptId,
          paymentTransactionId: attempt.paymentTransactionId,
          reason,
          source: input.source,
          expectedDocumentCount:
            attempt.expectedPassengerCount * attempt.expectedDirections.length,
          receivedDocumentCount: Array.isArray(input.documents)
            ? input.documents.length : 0,
        });
      }
      return this.publicTicketingAttempt(attempt);
    }
    attempt.verifiedDocuments = verified;
    attempt.status = "TICKETED";
    attempt.failureReason = null;
    attempt.updatedAt = input.nowIso;
    order.status = "TICKETED";
    order.paymentLockExpiresAt = null;
    this.recordEvent(input.orderId, "TICKETING_TICKETED", {
      attemptId: attempt.attemptId,
      paymentTransactionId: attempt.paymentTransactionId,
      provider: "fake",
      source: input.source,
      documentCount: verified.length,
      passengerCount: attempt.expectedPassengerCount,
      directions: attempt.expectedDirections,
    });
    // OTA-057: ticket email queued in the same unit of work as the
    // TICKETED transition — never for a PAID-but-unticketed order,
    // never twice for one ticket version (dedupe key).
    this.enqueueTicketIssuedNotification(
      order, attempt.attemptId,
      publicTicketDocuments(verified).map((d) => d.documentMasked),
      input.nowIso,
    );
    return this.publicTicketingAttempt(attempt);
  }
  async getTicketedItinerary(
    orderId: string, attemptId: string,
  ): Promise<ItineraryRecord | null> {
    const order = this.orders.get(orderId);
    if (!order || order.status !== "TICKETED") return null;
    // Current version = latest TICKETED attempt for the order.
    const current = this.ticketingAttempts
      .filter((a) => a.orderId === orderId && a.status === "TICKETED")
      .at(-1);
    if (!current || current.attemptId !== attemptId) return null;
    const documents = publicTicketDocuments(current.verifiedDocuments);
    if (documents.length === 0) return null;
    return { order, attemptId: current.attemptId, documents };
  }
  async markTicketingUnknown(
    input: TicketingTransitionInput & { reason: string },
  ): Promise<TicketingAttemptRecord> {
    const attempt = this.ticketingAttemptOrThrow(input);
    if (attempt.status === "ISSUING") {
      attempt.status = "UNKNOWN";
      attempt.failureReason = input.reason;
      attempt.updatedAt = input.nowIso;
      const order = this.orders.get(input.orderId);
      if (order && order.supportEscalatedAt === null) {
        order.supportEscalatedAt = input.nowIso;
      }
      this.recordEvent(input.orderId, "TICKETING_UNKNOWN", {
        attemptId: attempt.attemptId,
        paymentTransactionId: attempt.paymentTransactionId,
        reason: input.reason,
      });
    }
    return this.publicTicketingAttempt(attempt);
  }
  async markTicketingFailed(
    input: TicketingTransitionInput & { reason: string },
  ): Promise<TicketingAttemptRecord> {
    const attempt = this.ticketingAttemptOrThrow(input);
    if (attempt.status === "ISSUING" || attempt.status === "UNKNOWN") {
      attempt.status = "FAILED";
      attempt.failureReason = input.reason;
      attempt.updatedAt = input.nowIso;
      this.recordEvent(input.orderId, "TICKETING_FAILED", {
        attemptId: attempt.attemptId,
        paymentTransactionId: attempt.paymentTransactionId,
        reason: input.reason,
      });
    }
    return this.publicTicketingAttempt(attempt);
  }
  /** OTA-057 test helper: queued TICKET_ISSUED rows for one order
   *  (copies, destination withheld like the public shape). */
  ticketNotificationsFor(orderId: string): QueuedTicketNotification[] {
    return this.ticketNotifications
      .filter((n) => n.orderId === orderId)
      .map(({ destination, ...row }) => {
        void destination;
        return { ...row, payload: { ...row.payload } };
      });
  }
  /** OTA-056 test helper: stored attempts for one order (copies). */
  ticketingAttemptsFor(orderId: string): TicketingAttemptRecord[] {
    return this.ticketingAttempts
      .filter((a) => a.orderId === orderId)
      .map((a) => this.publicTicketingAttempt(a));
  }
  /** OTA-053 test helper: stored transactions for one order (copies). */
  paymentTransactionsFor(orderId: string): PaymentTransactionRecord[] {
    return this.paymentTransactions
      .filter((t) => t.orderId === orderId)
      .map((t) => ({ ...t }));
  }
  /** OTA-055 test helper: recorded refunds for one order (copies). */
  paymentRefundsFor(orderId: string): PaymentRefund[] {
    return this.paymentRefunds
      .filter((r) => r.orderId === orderId)
      .map(publicPaymentRefund);
  }
  async close(): Promise<void> {}
}

/* ---------------- PostgreSQL ---------------- */

type Row = Record<string, unknown>;
const iso = (v: unknown): string | null =>
  v === null || v === undefined ? null : v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();

function mapQuote(r: Row): QuoteRecord {
  return {
    quoteId: String(r.quote_id),
    searchId: String(r.search_id),
    sessionId: String(r.session_id),
    offerId: String(r.offer_id),
    packageId: String(r.package_id),
    status: r.status as QuoteRecord["status"],
    totalPriceVnd: Number(r.total_price_vnd),
    previousTotalPriceVnd: r.previous_total_price_vnd === null ? null : Number(r.previous_total_price_vnd),
    serviceFeeVnd: Number(r.service_fee_vnd),
    expiresAt: iso(r.expires_at) as string,
    offer: r.offer as FlightOffer,
    passengers: r.passengers as PassengerCounts,
    scenario: r.scenario as Scenario,
    providerSnapshot: r.provider_snapshot ?? undefined,
  };
}

/**
 * OTA-028: read the stored price snapshot. Rows written before OTA-028
 * have a NULL price_snapshot column — rebuild the best snapshot we can
 * from the stored offer + totals and mark it with feeVersion 0 /
 * termsVersion "unknown" so nobody mistakes a rebuilt snapshot for a
 * recorded acceptance.
 */
function snapshotFromRow(r: Row, offer: FlightOffer): OrderPriceSnapshot {
  if (r.price_snapshot) return r.price_snapshot as OrderPriceSnapshot;
  const selected = offer.selectedPackage;
  return {
    quoteId: String(r.quote_id),
    offerId: offer.offerId,
    packageId: selected?.packageId ?? "",
    fareGroup: selected?.fareGroup ?? "",
    bookingClass: selected?.bookingClass ?? "",
    priceBreakdown: selected?.priceBreakdown ?? [],
    serviceFeeVnd: Number(r.service_fee_vnd),
    totalPriceVnd: Number(r.total_price_vnd),
    conditions: selected?.conditions ?? { refundable: false, changeable: false, description: "" },
    baggageKg: selected?.baggageKg ?? 0,
    cabinBaggageKg: selected?.cabinBaggageKg ?? 0,
    feeVersion: 0,
    termsVersion: "unknown",
    acceptedAt: iso(r.created_at) as string,
  };
}

function mapPaymentTransaction(r: Row): PaymentTransactionRecord {
  return {
    paymentTransactionId: String(r.id),
    orderId: String(r.order_id),
    amountVnd: Number(r.amount_vnd),
    currency: "VND",
    status: r.status as PaymentTransactionStatus,
    gateway: "fake",
    redirectUrl: String(r.redirect_url),
    expiresAt: iso(r.expires_at) as string,
    createdAt: iso(r.created_at) as string,
    // OTA-054 columns; null until a verified IPN result is recorded
    // (and on rows written before the columns existed).
    gatewayTransactionId:
      r.gateway_transaction_id === null || r.gateway_transaction_id === undefined
        ? null
        : String(r.gateway_transaction_id),
    resultAt: iso(r.result_at),
  };
}

/** OTA-054: payment_transactions columns mapPaymentTransaction reads. */
const PAYMENT_TRANSACTION_COLUMNS =
  "id, order_id, amount_vnd, currency, status, gateway, redirect_url, " +
  "expires_at, created_at, gateway_transaction_id, result_at";

/** OTA-055: one payment_refunds row as the API returns it. */
function mapPaymentRefund(r: Row): PaymentRefund {
  return {
    refundId: String(r.id),
    paymentTransactionId: String(r.payment_transaction_id),
    orderId: String(r.order_id),
    amountVnd: Number(r.amount_vnd),
    currency: "VND",
    reason: r.reason as PaymentRefund["reason"],
    evidenceRef: String(r.evidence_ref),
    recordedBy: String(r.recorded_by),
    createdAt: iso(r.created_at) as string,
  };
}
const PAYMENT_REFUND_COLUMNS =
  "id, payment_transaction_id, order_id, amount_vnd, currency, reason, " +
  "evidence_ref, recorded_by, created_at";


/** OTA-056: ticketing_attempts columns mapTicketingAttempt reads. */
const TICKETING_ATTEMPT_COLUMNS =
  "id, order_id, payment_transaction_id, provider, status, initiated_by, " +
  "expected_passenger_count, expected_directions, failure_reason, " +
  "created_at, updated_at";
function mapTicketingAttempt(
  r: Row, documents: TicketDocument[] = [],
): TicketingAttemptRecord {
  return {
    attemptId: String(r.id),
    orderId: String(r.order_id),
    paymentTransactionId: String(r.payment_transaction_id),
    status: r.status as TicketingAttemptStatus,
    provider: "fake",
    initiatedBy: String(r.initiated_by),
    expectedPassengerCount: Number(r.expected_passenger_count),
    expectedDirections:
      r.expected_directions as ("outbound" | "return")[],
    failureReason: (r.failure_reason as string | null) ?? null,
    documents,
    createdAt: iso(r.created_at) as string,
    updatedAt: iso(r.updated_at) as string,
  };
}

export class PgStore implements Store {
  /** #134: the one in-flight ping query, shared by concurrent callers.
   *  Cleared only when the query itself settles — not when a caller's
   *  timeout wins — so a hung Postgres queues at most one SELECT 1 in
   *  the pool no matter how often healthchecks fire. */
  private pingInFlight: Promise<unknown> | null = null;

  constructor(
    private pool: Pool,
    private pingTimeoutMs = 2000,
  ) {}

  async ping(): Promise<void> {
    // #133: bounded so a hung/dead Postgres fails the readiness probe
    // fast instead of piling up healthcheck waits (covers both
    // pool-acquire and query time). #134: concurrent/repeated pings
    // share the single in-flight query above.
    if (!this.pingInFlight) {
      const query = this.pool.query("SELECT 1");
      query.catch(() => undefined); // race loser must not reject unhandled
      const tracked: Promise<unknown> = query.finally(() => {
        if (this.pingInFlight === tracked) this.pingInFlight = null;
      });
      tracked.catch(() => undefined);
      this.pingInFlight = tracked;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.pingInFlight,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("database ping timed out")),
            this.pingTimeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async getSystemConfig(): Promise<SystemConfig> {
    const { rows } = await this.pool.query(`SELECT config FROM "SystemConfig" WHERE id = 'global'`);
    return rows[0] ? (rows[0].config as SystemConfig) : DEFAULT_SYSTEM_CONFIG;
  }
  async createSearch(rec: SearchRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO flight_searches (search_id, session_id, origin, destination, departure_date, passengers, scenario, expires_at, provider_ref, fee_version, trip_type, return_date, offers, provider_snapshot)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb)`,
      [rec.searchId, rec.sessionId, rec.origin, rec.destination, rec.departureDate,
       JSON.stringify(rec.passengers), rec.scenario, rec.expiresAt, rec.providerRef, rec.feeVersion,
       rec.tripType ?? "OW", rec.returnDate ?? null,
       JSON.stringify(rec.offers),
       rec.providerSnapshot ? JSON.stringify(rec.providerSnapshot) : null],
    );
  }
  async getSearch(searchId: string, sessionId: string): Promise<SearchRecord | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM flight_searches WHERE search_id = $1 AND session_id = $2`,
      [searchId, sessionId],
    );
    if (!rows[0]) return null;
    const r = rows[0] as Row;
    return {
      searchId: String(r.search_id), sessionId: String(r.session_id),
      origin: String(r.origin), destination: String(r.destination),
      departureDate: String(r.departure_date),
      // OTA-RT-01: rows written before RT search read OW / null.
      tripType: r.trip_type === "RT" ? "RT" : "OW",
      returnDate: typeof r.return_date === "string" ? r.return_date : null,
      passengers: r.passengers as PassengerCounts,
      scenario: r.scenario as Scenario,
      // Rows written before OTA-018 have no expiry: treat them as already
      // expired (stale cache) instead of honouring them forever.
      expiresAt: iso(r.expires_at) ?? new Date(0).toISOString(),
      providerRef: String(r.provider_ref ?? ""),
      feeVersion: Number(r.fee_version ?? 0),
      offers: r.offers as FlightOffer[],
      providerSnapshot: r.provider_snapshot ?? undefined,
    };
  }
  async hasQuoteFor(sessionId: string, searchId: string, offerId: string, packageId: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM quotes WHERE session_id=$1 AND search_id=$2 AND offer_id=$3 AND package_id=$4 LIMIT 1`,
      [sessionId, searchId, offerId, packageId],
    );
    return rows.length > 0;
  }
  async createQuote(rec: QuoteRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO quotes (quote_id, search_id, session_id, offer_id, package_id, status,
         total_price_vnd, previous_total_price_vnd, service_fee_vnd, expires_at, offer, passengers, scenario, provider_snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14::jsonb)`,
      [rec.quoteId, rec.searchId, rec.sessionId, rec.offerId, rec.packageId, rec.status,
       rec.totalPriceVnd, rec.previousTotalPriceVnd, rec.serviceFeeVnd, rec.expiresAt,
       JSON.stringify(rec.offer), JSON.stringify(rec.passengers), rec.scenario,
       rec.providerSnapshot ? JSON.stringify(rec.providerSnapshot) : null],
    );
  }
  async getQuote(quoteId: string, sessionId: string): Promise<QuoteRecord | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM quotes WHERE quote_id = $1 AND session_id = $2`, [quoteId, sessionId],
    );
    return rows[0] ? mapQuote(rows[0] as Row) : null;
  }
  async acceptQuote(quoteId: string, sessionId: string): Promise<QuoteRecord> {
    const quote = await this.getQuote(quoteId, sessionId);
    if (!quote) throw errNotFound("Báo giá");
    if (new Date(quote.expiresAt).getTime() <= Date.now()) throw errQuoteExpired();
    if (quote.status !== "ACTIVE") {
      await this.pool.query(`UPDATE quotes SET status='ACTIVE' WHERE quote_id=$1`, [quoteId]);
      quote.status = "ACTIVE";
    }
    return quote;
  }

  private async fetchOrder(client: Pool | PoolClient, orderId: string, sessionId: string | null): Promise<OrderRecord | null> {
    // sessionId null only for OTA-040 grant reads, where the grant row
    // (checked by the caller) is the authorisation, not the session
    // that created the order.
    const { rows } = sessionId === null
      ? await client.query(`SELECT * FROM orders WHERE id = $1`, [orderId])
      : await client.query(
          `SELECT * FROM orders WHERE id = $1 AND session_id = $2`, [orderId, sessionId],
        );
    if (!rows[0]) return null;
    const r = rows[0] as Row;
    const pax = await client.query(
      `SELECT type, first_name, last_name, date_of_birth, associated_adult_index FROM order_passengers WHERE order_id=$1 ORDER BY id`,
      [orderId],
    );
    const offer = r.offer as FlightOffer;
    // OTA-043: per-direction PNR rows, outbound first. Orders written
    // before order_pnrs existed have none — synthesize the outbound
    // leg from the order row so every reader sees the same shape.
    const legRows = await client.query(
      `SELECT direction, status, pnr, passenger_count, departure_at,
              previous_departure_at, schedule_changed, reason,
              hold_code, total_price_vnd, hold_until, pay_by
       FROM order_pnrs WHERE order_id=$1
       ORDER BY CASE direction WHEN 'outbound' THEN 0 ELSE 1 END`,
      [orderId],
    );
    const scheduleChangedAt = iso(r.schedule_changed_at);
    const legs: OrderLeg[] = legRows.rows.length > 0
      ? legRows.rows.map((l: Row) => ({
          direction: l.direction as OrderLeg["direction"],
          status: l.status as OrderLeg["status"],
          pnr: (l.pnr as string | null) ?? null,
          // OTA-RT-01: NULL on rows written before these columns.
          holdCode: (l.hold_code as string | null) ?? null,
          totalPriceVnd: l.total_price_vnd === null || l.total_price_vnd === undefined
            ? null : Number(l.total_price_vnd),
          holdUntil: iso(l.hold_until),
          payBy: iso(l.pay_by),
          passengerCount: Number(l.passenger_count ?? 0),
          departureAt: iso(l.departure_at),
          previousDepartureAt: iso(l.previous_departure_at),
          scheduleChanged: l.schedule_changed === true,
          reason: (l.reason as string | null) ?? null,
        }))
      : [(() => {
          const legStatus: OrderLeg["status"] =
            r.status === "HELD" || r.status === "PARTIAL" || r.status === "TICKETED"
              ? "HELD"
              : r.status === "REJECTED"
                ? "REJECTED"
                : r.status === "UNKNOWN"
                  ? "UNKNOWN"
                  : r.status === "AWAITING_PAYMENT"
                    ? "AWAITING_PAYMENT"
                    : "PENDING";
          const held = legStatus === "HELD";
          return {
            direction: "outbound" as const,
            status: legStatus,
            pnr: held ? ((r.pnr as string | null) ?? null) : null,
            // OTA-RT-01: only a HELD leg carries code/deadlines;
            // PARTIAL never carries a payment deadline.
            holdCode: held ? ((r.hold_code as string | null) ?? null) : null,
            totalPriceVnd: Number(r.total_price_vnd) - Number(r.service_fee_vnd),
            holdUntil: held ? iso(r.hold_until) : null,
            payBy: held && r.status !== "PARTIAL" ? iso(r.pay_by) : null,
            passengerCount: pax.rows.length,
            departureAt: offer.departureAt ?? null,
            previousDepartureAt: null,
            scheduleChanged: scheduleChangedAt !== null,
            reason: null,
          };
        })()];
    // OTA-028: PII is stored encrypted — decrypt on read. A wrong key or
    // tampered ciphertext throws here (fail closed) instead of returning
    // garbage or plaintext to the caller.
    return {
      orderId: String(r.id), orderCode: String(r.order_code), quoteId: String(r.quote_id),
      sessionId: String(r.session_id), status: r.status as OrderStatus,
      totalPriceVnd: Number(r.total_price_vnd), serviceFeeVnd: Number(r.service_fee_vnd),
      holdCode: (r.hold_code as string | null) ?? null,
      holdUntil: iso(r.hold_until), payBy: iso(r.pay_by),
      // OTA-030: provider confirmation recorded by the worker; NULL
      // for orders created before OTA-030 or not yet booked.
      pnr: (r.pnr as string | null) ?? null,
      providerBookingCode: (r.provider_booking_code as string | null) ?? null,
      providerPaymentStatus: (r.provider_payment_status as string | null) ?? null,
      providerPaymentInstructions:
        parseProviderPaymentInstructions(r.provider_payment_instructions),
      providerSnapshot: r.provider_snapshot ?? undefined,
      bookedTotalPriceVnd: r.booked_total_price_vnd === null || r.booked_total_price_vnd === undefined
        ? null
        : Number(r.booked_total_price_vnd),
      priceDeltaVnd: r.price_delta_vnd === null || r.price_delta_vnd === undefined
        ? null
        : Number(r.price_delta_vnd),
      passengers: pax.rows.map((p: Row) => ({
        ...decryptPassenger({
          type: p.type as OrderPassenger["type"],
          firstName: String(p.first_name), lastName: String(p.last_name),
          dateOfBirth: String(p.date_of_birth),
        }),
        associatedAdultIndex: p.associated_adult_index === null ||
            p.associated_adult_index === undefined
          ? null : Number(p.associated_adult_index),
      })),
      contact: decryptContact(r.contact as OrderContact),
      offer,
      scenario: r.scenario as Scenario,
      createdAt: iso(r.created_at) as string,
      priceSnapshot: snapshotFromRow(r, offer),
      // OTA-031: rows written before OTA-031 have 0 / NULL here —
      // never synced from the provider.
      retrieveVersion: Number(r.retrieve_version ?? 0),
      lastRetrievedAt: iso(r.last_retrieved_at),
      // OTA-032: NULL for orders dispatched before the lock existed
      // (migration backfills from hold_until where there is one).
      paymentLockExpiresAt: iso(r.payment_lock_expires_at),
      supportEscalatedAt: iso(r.support_escalated_at),
      legs,
      scheduleChangedAt,
      priceMismatchAt: iso(r.price_mismatch_at),
    };
  }

  async getOrder(orderId: string, sessionId: string): Promise<OrderRecord | null> {
    return this.fetchOrder(this.pool, orderId, sessionId);
  }

  async listOrderEvents(orderId: string, sessionId: string): Promise<OrderEvent[]> {
    const { rows } = await this.pool.query(
      `SELECT e.seq, e.order_id, e.type, e.payload, e.created_at
       FROM order_events e JOIN orders o ON o.id = e.order_id
       WHERE e.order_id = $1 AND o.session_id = $2 ORDER BY e.seq ASC`,
      [orderId, sessionId],
    );
    return rows.map((r: Row) => ({
      seq: Number(r.seq),
      orderId: String(r.order_id),
      type: r.type as OrderEventType,
      payload: r.payload as Record<string, unknown>,
      createdAt: iso(r.created_at) as string,
    }));
  }

  async listReconciliation(orderId: string, sessionId: string): Promise<ReconciliationEntry[]> {
    const { rows } = await this.pool.query(
      `SELECT l.order_id, l.command_id, l.outcome, l.reference_hash, l.price_delta_vnd, l.note, l.checked_at
       FROM reconciliation_log l JOIN orders o ON o.id = l.order_id
       WHERE l.order_id = $1 AND o.session_id = $2 ORDER BY l.id ASC`,
      [orderId, sessionId],
    );
    return rows.map((r: Row) => ({
      orderId: String(r.order_id),
      commandId: String(r.command_id),
      outcome: r.outcome as ReconciliationOutcome,
      referenceHash: String(r.reference_hash),
      priceDeltaVnd: r.price_delta_vnd === null ? null : Number(r.price_delta_vnd),
      checkedAt: iso(r.checked_at) as string,
      note: String(r.note ?? ""),
    }));
  }

  async requestRetrieve(orderId: string, sessionId: string): Promise<RetrieveRequest> {
    // OTA-031: the partial unique index makes the insert a no-op when a
    // PENDING request already exists for this order; the existing row is
    // then returned, so a double-tap queues nothing twice.
    const inserted = await this.pool.query(
      `INSERT INTO retrieve_requests (id, order_id, session_id, status)
       VALUES ($1,$2,$3,'PENDING')
       ON CONFLICT (order_id) WHERE status = 'PENDING' DO NOTHING
       RETURNING id, order_id, session_id, status, outcome, source_version, note, created_at`,
      [randomUUID(), orderId, sessionId],
    );
    const row = inserted.rows[0] ??
      (await this.pool.query(
        `SELECT id, order_id, session_id, status, outcome, source_version, note, created_at
         FROM retrieve_requests WHERE order_id = $1 AND session_id = $2 AND status = 'PENDING'
         ORDER BY created_at ASC LIMIT 1`,
        [orderId, sessionId],
      )).rows[0];
    if (!row) throw new Error("retrieve request vanished after insert");
    const r = row as Row;
    return {
      retrieveId: String(r.id),
      orderId: String(r.order_id),
      sessionId: String(r.session_id),
      status: r.status as RetrieveRequest["status"],
      outcome: (r.outcome as RetrieveOutcome | null) ?? null,
      sourceVersion: r.source_version === null || r.source_version === undefined
        ? null
        : Number(r.source_version),
      note: String(r.note ?? ""),
      createdAt: iso(r.created_at) as string,
    };
  }

  async createOrder(input: CreateOrderInput): Promise<OrderRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const idem = await client.query(
        `SELECT payload_hash, resource_id FROM idempotency_keys
         WHERE session_id=$1 AND operation='create-order' AND key=$2`,
        [input.sessionId, input.idempotencyKey],
      );
      if (idem.rows[0]) {
        if (idem.rows[0].payload_hash !== input.payloadHash) throw errIdempotencyConflict();
        const existing = await this.fetchOrder(client, String(idem.rows[0].resource_id), input.sessionId);
        await client.query("COMMIT");
        if (existing) return existing;
        throw errNotFound("Đơn hàng");
      }
      const cfg = await client.query(
        `SELECT config FROM "SystemConfig" WHERE id = 'global'`,
      );
      const config = cfg.rows[0]
        ? (cfg.rows[0].config as SystemConfig) : DEFAULT_SYSTEM_CONFIG;
      if (!holdSalesOpen(config)) throw errHoldNotAccepting();
      const q = await client.query(
        `SELECT * FROM quotes WHERE quote_id=$1 AND session_id=$2 FOR UPDATE`,
        [input.quoteId, input.sessionId],
      );
      if (!q.rows[0]) throw errNotFound("Báo giá");
      const quote = mapQuote(q.rows[0] as Row);
      checkQuoteUsable(quote);
      try {
        await client.query(
          `INSERT INTO orders (id, order_code, quote_id, session_id, status,
             total_price_vnd, service_fee_vnd, contact, offer, scenario, price_snapshot, provider_snapshot)
           VALUES ($1,$2,$3,$4,'DRAFT',$5,$6,$7::jsonb,$8::jsonb,$9,$10::jsonb,$11::jsonb)`,
          [input.orderId, input.orderCode, input.quoteId, input.sessionId,
           quote.totalPriceVnd, quote.serviceFeeVnd, JSON.stringify(encryptContact(input.contact)),
           JSON.stringify(quote.offer), quote.scenario, JSON.stringify(input.priceSnapshot),
           quote.providerSnapshot ? JSON.stringify(quote.providerSnapshot) : null],
        );
      } catch (e) {
        if ((e as { code?: string }).code === "23505") {
          throw new StoreError(409, "QUOTE_ALREADY_USED", "Báo giá này đã tạo đơn, không thể tạo đơn thứ hai.", "NONE", false);
        }
        throw e;
      }
      for (const p of input.passengers) {
        // OTA-028: PII is encrypted before it touches the database.
        const enc = encryptPassenger(p);
        await client.query(
          `INSERT INTO order_passengers (order_id, type, first_name, last_name, date_of_birth, associated_adult_index)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [input.orderId, p.type, enc.firstName, enc.lastName, enc.dateOfBirth,
           p.associatedAdultIndex ?? null],
        );
      }
      // OTA-RT-01: persist the initial PENDING legs (RT: both
      // directions with pure fare + departure) in the same tx.
      for (const leg of initialOrderLegs(quote, input.passengers.length)) {
        await client.query(
          `INSERT INTO order_pnrs (order_id, direction, status, pnr,
             passenger_count, departure_at, previous_departure_at,
             schedule_changed, reason, hold_code, total_price_vnd,
             hold_until, pay_by)
           VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8,$9,$10,$11,$12::timestamptz,$13::timestamptz)
           ON CONFLICT (order_id, direction) DO NOTHING`,
          [input.orderId, leg.direction, leg.status, leg.pnr,
           leg.passengerCount, leg.departureAt, leg.previousDepartureAt,
           leg.scheduleChanged, leg.reason, leg.holdCode, leg.totalPriceVnd,
           leg.holdUntil, leg.payBy],
        );
      }
      await client.query(
        `INSERT INTO idempotency_keys (session_id, operation, key, payload_hash, resource_id)
         VALUES ($1,'create-order',$2,$3,$4)`,
        [input.sessionId, input.idempotencyKey, input.payloadHash, input.orderId],
      );
      // OTA-029 (TC-18): the ORDER_CREATED event is written in the same
      // transaction as the order row — a committed order always has its
      // event, and a rolled-back attempt leaves none behind. Payload is
      // non-PII by construction (ids + totals only).
      await client.query(
        `INSERT INTO order_events (order_id, type, payload)
         VALUES ($1,'ORDER_CREATED',$2::jsonb)`,
        [input.orderId, JSON.stringify({
          orderCode: input.orderCode,
          quoteId: input.quoteId,
          totalPriceVnd: quote.totalPriceVnd,
          serviceFeeVnd: quote.serviceFeeVnd,
        })],
      );
      const order = await this.fetchOrder(client, input.orderId, input.sessionId);
      await client.query("COMMIT");
      if (!order) throw new Error("order vanished after insert");
      return order;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      // Concurrent same-key insert may have committed meanwhile: replay it.
      if (e instanceof StoreError && e.code === "QUOTE_ALREADY_USED") {
        const idem = await this.pool.query(
          `SELECT payload_hash, resource_id FROM idempotency_keys
           WHERE session_id=$1 AND operation='create-order' AND key=$2`,
          [input.sessionId, input.idempotencyKey],
        );
        if (idem.rows[0] && idem.rows[0].payload_hash === input.payloadHash) {
          const existing = await this.fetchOrder(this.pool, String(idem.rows[0].resource_id), input.sessionId);
          if (existing) return existing;
        }
      }
      throw e;
    } finally {
      client.release();
    }
  }

  async bookOrder(input: BookOrderInput): Promise<OrderRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query(
        `SELECT status, scenario FROM orders WHERE id=$1 AND session_id=$2 FOR UPDATE`,
        [input.orderId, input.sessionId],
      );
      if (!locked.rows[0]) throw errNotFound("Đơn hàng");
      const idem = await client.query(
        `SELECT payload_hash FROM idempotency_keys
         WHERE session_id=$1 AND operation='book' AND key=$2`,
        [input.sessionId, input.idempotencyKey],
      );
      if (idem.rows[0] && idem.rows[0].payload_hash !== input.payloadHash) {
        throw errIdempotencyConflict();
      }
      if (!idem.rows[0]) {
        if (locked.rows[0].status === "DRAFT") {
          const cfg = await client.query(
            `SELECT config FROM "SystemConfig" WHERE id = 'global'`,
          );
          const config = cfg.rows[0]
            ? (cfg.rows[0].config as SystemConfig) : DEFAULT_SYSTEM_CONFIG;
          if (!holdSalesOpen(config)) throw errHoldNotAccepting();
          // Command + outbox row in the same transaction as the status
          // change; UNIQUE(order_id) guarantees a single hold command.
          // rowCount tells whether THIS transaction created the command:
          // a concurrent book that committed first leaves rowCount 0,
          // so exactly one BOOK_INITIATED event exists per command
          // (OTA-029, TC-16/TC-18).
          const inserted = await client.query(
            `INSERT INTO hold_commands (id, order_id, client_ref, scenario, status)
             VALUES ($1,$2,$3,$4,'PENDING') ON CONFLICT (order_id) DO NOTHING`,
            [input.commandId, input.orderId, input.clientRef, locked.rows[0].scenario],
          );
          if (inserted.rowCount === 1) {
            await client.query(
              `INSERT INTO order_events (order_id, type, payload)
               VALUES ($1,'BOOK_INITIATED',$2::jsonb)`,
              [input.orderId, JSON.stringify({
                commandId: input.commandId,
                clientRef: input.clientRef,
                scenario: locked.rows[0].scenario,
              })],
            );
          }
          await client.query(
            `UPDATE orders SET status='PENDING', updated_at=now() WHERE id=$1`,
            [input.orderId],
          );
        }
        await client.query(
          `INSERT INTO idempotency_keys (session_id, operation, key, payload_hash, resource_id)
           VALUES ($1,'book',$2,$3,$4) ON CONFLICT DO NOTHING`,
          [input.sessionId, input.idempotencyKey, input.payloadHash, input.orderId],
        );
      }
      const order = await this.fetchOrder(client, input.orderId, input.sessionId);
      await client.query("COMMIT");
      if (!order) throw errNotFound("Đơn hàng");
      return order;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async findOrdersByLookupCode(code: string): Promise<OrderRecord[]> {
    const { rows } = await this.pool.query(
      `SELECT id FROM orders WHERE upper(order_code) = $1 OR upper(pnr) = $1 OR upper(provider_booking_code) = $1`, [code],
    );
    const orders: OrderRecord[] = [];
    for (const r of rows as Row[]) {
      const order = await this.fetchOrder(this.pool, String(r.id), null);
      if (order) orders.push(order);
    }
    return orders;
  }
  async countRecentLookupChallenges(
    requestKeyHash: string, sessionId: string, sinceIso: string,
  ): Promise<{ byKey: number; bySession: number }> {
    const { rows } = await this.pool.query(
      `SELECT
         count(*) FILTER (WHERE request_key_hash = $1) AS by_key,
         count(*) FILTER (WHERE session_id = $2) AS by_session
       FROM order_lookup_challenges WHERE created_at >= $3`,
      [requestKeyHash, sessionId, sinceIso],
    );
    const r = rows[0] as Row;
    return { byKey: Number(r.by_key ?? 0), bySession: Number(r.by_session ?? 0) };
  }
  async createLookupChallenge(
    rec: LookupChallengeRecord, delivery: LookupOtpDelivery | null,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (rec.orderId) {
        // A resend supersedes earlier unconsumed challenges for the same
        // order (any contact channel): only the newest OTP can verify.
        await client.query(
          `UPDATE order_lookup_challenges SET consumed_at = $1
           WHERE order_id = $2 AND consumed_at IS NULL`,
          [rec.createdAt, rec.orderId],
        );
      }
      await client.query(
        `INSERT INTO order_lookup_challenges
           (id, order_id, session_id, request_key_hash, contact_hash, otp_hash, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [rec.challengeId, rec.orderId, rec.sessionId, rec.requestKeyHash,
         rec.contactHash, rec.otpHash, rec.expiresAt, rec.createdAt],
      );
      if (delivery) {
        await client.query(
          `INSERT INTO order_lookup_otp_outbox
             (id, challenge_id, channel, destination_encrypted, otp_encrypted, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [randomUUID(), rec.challengeId, delivery.channel,
           encryptPiiField(delivery.destination), encryptPiiField(delivery.otp),
           rec.expiresAt],
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  async verifyLookupChallenge(input: {
    challengeId: string; sessionId: string; otpHash: string; nowIso: string;
    maxAttempts: number; grantHash: string; grantExpiresAt: string;
  }): Promise<{ orderId: string } | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `SELECT order_id, session_id, otp_hash, attempts, expires_at, consumed_at
         FROM order_lookup_challenges WHERE id = $1 FOR UPDATE`,
        [input.challengeId],
      );
      const r = rows[0] as Row | undefined;
      if (!r || String(r.session_id) !== input.sessionId) {
        await client.query("COMMIT");
        return null;
      }
      const attempts = Number(r.attempts) + 1;
      await client.query(
        `UPDATE order_lookup_challenges SET attempts = $1 WHERE id = $2`,
        [attempts, input.challengeId],
      );
      const ok =
        r.order_id !== null && r.consumed_at === null &&
        (iso(r.expires_at) as string) > input.nowIso &&
        attempts <= input.maxAttempts &&
        hashesEqual(String(r.otp_hash), input.otpHash);
      if (!ok) {
        await client.query("COMMIT");
        return null;
      }
      await client.query(
        `UPDATE order_lookup_challenges SET consumed_at = $1 WHERE id = $2`,
        [input.nowIso, input.challengeId],
      );
      await client.query(
        `INSERT INTO order_lookup_grants (grant_hash, order_id, session_id, expires_at)
         VALUES ($1,$2,$3,$4)`,
        [input.grantHash, String(r.order_id), input.sessionId, input.grantExpiresAt],
      );
      await client.query("COMMIT");
      return { orderId: String(r.order_id) };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  async getOrderByLookupGrant(
    grantHash: string, sessionId: string, nowIso: string,
  ): Promise<OrderRecord | null> {
    const { rows } = await this.pool.query(
      `SELECT order_id FROM order_lookup_grants
       WHERE grant_hash = $1 AND session_id = $2 AND expires_at > $3`,
      [grantHash, sessionId, nowIso],
    );
    if (!rows[0]) return null;
    return this.fetchOrder(this.pool, String((rows[0] as Row).order_id), null);
  }

  async getWorkerHealthInput(): Promise<WorkerHealthInput> {
    // OTA-039: one aggregate read; ages are derived by the caller so the
    // alert rules stay pure/testable. DISPATCHING age uses updated_at —
    // the claim stamp the worker writes when it takes the lock.
    const { rows } = await this.pool.query(
      `SELECT
         (SELECT max(last_seen_at) FROM worker_heartbeats) AS last_heartbeat_at,
         (SELECT count(*) FROM worker_heartbeats) AS worker_count,
         count(*) FILTER (WHERE status = 'PENDING') AS pending,
         count(*) FILTER (WHERE status = 'DISPATCHING') AS dispatching,
         count(*) FILTER (WHERE status = 'UNKNOWN') AS unknown,
         min(created_at) FILTER (WHERE status = 'PENDING') AS oldest_pending_at,
         min(updated_at) FILTER (WHERE status = 'DISPATCHING') AS oldest_dispatching_at,
         (SELECT count(*) FROM retrieve_requests WHERE status = 'PENDING') AS retrieve_pending,
         (SELECT min(created_at) FROM retrieve_requests WHERE status = 'PENDING') AS oldest_retrieve_at
       FROM hold_commands`,
    );
    const r = rows[0] as Row;
    return {
      lastHeartbeatAt: iso(r.last_heartbeat_at),
      workerCount: Number(r.worker_count ?? 0),
      outbox: {
        pending: Number(r.pending ?? 0),
        dispatching: Number(r.dispatching ?? 0),
        unknown: Number(r.unknown ?? 0),
        retrievePending: Number(r.retrieve_pending ?? 0),
        oldestPendingAt: iso(r.oldest_pending_at),
        oldestDispatchingAt: iso(r.oldest_dispatching_at),
        oldestRetrievePendingAt: iso(r.oldest_retrieve_at),
      },
    };
  }
  /** OTA-060: operations facts for one order (see the interface).
   *  Gateway refs, redirect URLs and refund evidence never selected. */
  private async supportOperationsFacts(
    orderId: string,
  ): Promise<SupportOperationsFacts> {
    const txRows = await this.pool.query(
      `SELECT t.id, t.status, t.amount_vnd, t.currency, t.result_at,
              t.expires_at, t.created_at,
              COALESCE(SUM(r.amount_vnd), 0) AS refunded_total
       FROM payment_transactions t
       LEFT JOIN payment_refunds r ON r.payment_transaction_id = t.id
       WHERE t.order_id = $1
       GROUP BY t.id
       ORDER BY t.created_at ASC, t.id ASC`,
      [orderId],
    );
    const attemptRows = await this.pool.query(
      `SELECT id, status FROM ticketing_attempts
       WHERE order_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [orderId],
    );
    const attempt = attemptRows.rows[0] as Row | undefined;
    const noteRows = await this.pool.query(
      `SELECT body FROM support_notes WHERE order_id = $1`,
      [orderId],
    );
    return {
      agencyRefundedTotalVnd: agencyRefundedTotalFromNotes(
        (noteRows.rows as Row[]).map((r) => String(r.body)),
      ),
      transactions: (txRows.rows as Row[]).map((r) => ({
        paymentTransactionId: String(r.id),
        status: r.status as PaymentTransactionStatus,
        amountVnd: Number(r.amount_vnd),
        currency: String(r.currency),
        refundedTotalVnd: Number(r.refunded_total),
        resultAt: iso(r.result_at),
        expiresAt: iso(r.expires_at) as string,
        createdAt: iso(r.created_at) as string,
      })),
      ticketing: attempt
        ? {
            attemptId: String(attempt.id),
            status: attempt.status as TicketingAttemptStatus,
            documents: attempt.status === "TICKETED"
              ? await this.ticketDocumentsFor(this.pool, String(attempt.id))
              : [],
          }
        : null,
    };
  }
  async supportSearchOrders(criteria: SupportSearchCriteria): Promise<SupportOrderSummary[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (clause: string, value: unknown): void => {
      params.push(value);
      where.push(clause.replace("?", `$${params.length}`));
    };
    if (criteria.code) {
      params.push(criteria.code.toUpperCase());
      where.push(`(upper(o.order_code) = $${params.length} OR upper(o.pnr) = $${params.length})`);
    }
    if (criteria.status) add("o.status = ?", criteria.status);
    if (criteria.assignee === "unassigned") where.push("c.assignee IS NULL");
    else if (criteria.assignee !== undefined) add("c.assignee = ?", criteria.assignee);
    if (criteria.createdFrom) add("o.created_at >= ?", criteria.createdFrom);
    if (criteria.createdTo) add("o.created_at <= ?", criteria.createdTo);
    const nowIso = criteria.nowIso ?? new Date().toISOString();
    // OTA-060: queue classification in SQL, BEFORE the LIMIT, mirroring
    // deriveSupportOperations exactly (keep the two in step). The
    // lateral aggregates only run their joins for queue searches.
    // #171: provider-collected money (Airdata QR) — SQL mirror of the
    // providerPaid test in deriveSupportOperations.
    const providerPaidSql = `((o.status = 'TICKETED'
        OR (o.status = 'HELD' AND btrim(COALESCE(o.pnr, '')) <> ''))
      AND regexp_replace(upper(trim(COALESCE(o.provider_payment_status, ''))), '[\\s_-]+', '_', 'g')
        IN ('PAID', 'PAID_FULL', 'PAID_IN_FULL', 'FULLY_PAID', 'PAYMENT_IN_FULL', 'SUCCESS', 'SUCCESSFUL', 'PAYMENT_SUCCESS', 'PAYMENT_SUCCESSFUL', 'PAYMENT_PAID', 'PAYMENT_COMPLETED', 'PAYMENT_COMPLETE', 'PAYMENT_DONE', 'COMPLETED', 'COMPLETE', 'DONE', 'SETTLED', 'FULLY_SETTLED', 'PAYMENT_SETTLED'))`;
    let queueJoins = "";
    if (criteria.queue !== undefined) {
      queueJoins = `
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS passenger_count
         FROM order_passengers p WHERE p.order_id = o.id
       ) pax ON true
       LEFT JOIN LATERAL (
         SELECT
           EXISTS (SELECT 1 FROM order_pnrs l
                   WHERE l.order_id = o.id AND l.schedule_changed)
             AS leg_schedule_changed,
           COUNT(*) FILTER (
             WHERE l.direction NOT IN ('outbound', 'return')
                OR l.status <> 'HELD'
                OR l.passenger_count <> pax.passenger_count
           ) AS bad_leg_count
         FROM order_pnrs l WHERE l.order_id = o.id
       ) legs ON true
       LEFT JOIN LATERAL (
         SELECT
           COALESCE(SUM(t.amount_vnd) FILTER (
             WHERE t.status IN ('PAID', 'LATE_PAID', 'REFUNDED')), 0)
           + CASE WHEN ${providerPaidSql} AND NOT EXISTS (
               SELECT 1 FROM payment_transactions gt
               WHERE gt.order_id = o.id
                 AND gt.status IN ('PAID', 'LATE_PAID', 'REFUNDED'))
             THEN COALESCE(o.booked_total_price_vnd, o.total_price_vnd)
             ELSE 0 END
             AS paid_amount,
           COALESCE((SELECT SUM(r.amount_vnd) FROM payment_refunds r
                     WHERE r.order_id = o.id), 0)
           -- #355 mirror: recorded manual agency refund counts only
           -- on the agency rail (provider-paid, no gateway money).
           + CASE WHEN ${providerPaidSql} AND NOT EXISTS (
               SELECT 1 FROM payment_transactions gt
               WHERE gt.order_id = o.id
                 AND gt.status IN ('PAID', 'LATE_PAID', 'REFUNDED'))
             THEN COALESCE((SELECT SUM(
                    (substring(btrim(n.body) from
                      '^\\[agency-refund\\] outcome=REFUNDED amountVnd=([0-9]{1,15}) evidenceRef=[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'))::bigint)
                    FROM support_notes n WHERE n.order_id = o.id), 0)
             ELSE 0 END
             AS refunded_total,
           EXISTS (
             SELECT 1 FROM payment_transactions lt
             WHERE lt.order_id = o.id AND lt.status = 'LATE_PAID'
               AND COALESCE((SELECT SUM(r.amount_vnd)
                             FROM payment_refunds r
                             WHERE r.payment_transaction_id = lt.id), 0)
                   < lt.amount_vnd
           ) AS late_paid_open,
           (SELECT COUNT(*) FROM payment_transactions ct
            WHERE ct.order_id = o.id
              AND ct.status IN ('PAID', 'LATE_PAID', 'REFUNDED')
              AND COALESCE((SELECT SUM(r.amount_vnd)
                            FROM payment_refunds r
                            WHERE r.payment_transaction_id = ct.id), 0)
                  < ct.amount_vnd
           ) AS open_collected_count,
           EXISTS (
             SELECT 1 FROM payment_transactions pt
             WHERE pt.order_id = o.id AND pt.status = 'PAID'
               AND pt.amount_vnd = o.total_price_vnd
               AND pt.currency = 'VND'
               AND NOT EXISTS (SELECT 1 FROM payment_refunds r
                               WHERE r.payment_transaction_id = pt.id)
           ) AS has_clean_paid
         FROM payment_transactions t WHERE t.order_id = o.id
       ) pay ON true
       LEFT JOIN LATERAL (
         SELECT a.status AS ticketing_status
         FROM ticketing_attempts a WHERE a.order_id = o.id
         ORDER BY a.created_at DESC, a.id DESC LIMIT 1
       ) att ON true`;
      const scheduleChanged =
        "(o.schedule_changed_at IS NOT NULL OR legs.leg_schedule_changed)";
      const fullyRefunded =
        "(pay.paid_amount > 0 AND pay.refunded_total >= pay.paid_amount)";
      const refundable = "(pay.paid_amount - pay.refunded_total > 0)";
      // COALESCE: no attempt yet -> ticketing_status is NULL, and
      // NOT (false OR NULL) would silently drop the order.
      const ticketed =
        "(o.status = 'TICKETED' OR COALESCE(att.ticketing_status, '') = 'TICKETED')";
      const paidNotTicketed = `(${refundable} AND NOT ${ticketed})`;
      if (criteria.queue === "paid-not-ticketed") {
        where.push(paidNotTicketed);
      } else {
        // The clock parameter is only bound for the discrepancy
        // predicate (the only place eligibility is evaluated in SQL);
        // an unreferenced parameter makes Postgres reject the query.
        params.push(nowIso);
        const nowParam = `$${params.length}::timestamptz`;
        // OTA-056 eligibility, SQL mirror of checkTicketingEligibility
        // plus the single-initiator attempt block. No order_pnrs rows =
        // the synthesized outbound leg (fetchOrder), which passes
        // exactly when the order is HELD for the full party.
        const ticketingEligible = `(
          o.status = 'HELD'
          AND btrim(COALESCE(o.pnr, '')) <> ''
          AND COALESCE(o.hold_until, o.pay_by) > ${nowParam}
          AND NOT ${scheduleChanged}
          AND o.price_mismatch_at IS NULL
          AND pax.passenger_count > 0
          AND legs.bad_leg_count = 0
          AND (att.ticketing_status IS NULL
               OR att.ticketing_status = 'FAILED')
          AND pay.has_clean_paid
        )`;
        // discrepancy = any specific reason, or PAID money that
        // cannot be ticketed as-is (deriveSupportOperations adds
        // PAID_NOT_TICKETABLE only when no specific reason exists;
        // the union below is the same set).
        where.push(`(
          pay.late_paid_open
          OR (pay.refunded_total > 0 AND NOT ${fullyRefunded})
          OR o.price_mismatch_at IS NOT NULL
          OR ${scheduleChanged}
          OR o.status = 'PARTIAL'
          OR att.ticketing_status = 'UNKNOWN'
          OR (att.ticketing_status = 'FAILED' AND ${refundable})
          OR pay.open_collected_count > 1
          OR (${ticketed} AND ${fullyRefunded})
          OR (o.status = 'AWAITING_PAYMENT'
              AND COALESCE(o.pay_by, o.hold_until) <= ${nowParam}
              -- #337 mirror: gateway money already recorded drops
              -- the QR-expired reason in deriveSupportOperations
              -- (PAID still surfaces via paid-not-ticketed below;
              -- fully refunded is resolved and drops out entirely).
              AND NOT EXISTS (SELECT 1 FROM payment_transactions gt
                              WHERE gt.order_id = o.id
                                AND gt.status IN
                                  ('PAID', 'LATE_PAID', 'REFUNDED')))
          OR (regexp_replace(upper(trim(COALESCE(o.provider_payment_status, ''))), '[\\s_-]+', '_', 'g')
                IN ('PAID', 'PAID_FULL', 'PAID_IN_FULL', 'FULLY_PAID', 'PAYMENT_IN_FULL', 'SUCCESS', 'SUCCESSFUL', 'PAYMENT_SUCCESS', 'PAYMENT_SUCCESSFUL', 'PAYMENT_PAID', 'PAYMENT_COMPLETED', 'PAYMENT_COMPLETE', 'PAYMENT_DONE', 'COMPLETED', 'COMPLETE', 'DONE', 'SETTLED', 'FULLY_SETTLED', 'PAYMENT_SETTLED')
              AND NOT ${providerPaidSql}
              AND o.status <> 'TICKETED')
          OR (${paidNotTicketed} AND NOT ${ticketingEligible}
              AND NOT ${providerPaidSql}
              AND COALESCE(att.ticketing_status, '')
                  NOT IN ('ISSUING', 'UNKNOWN'))
        )`);
      }
    }
    params.push(criteria.limit);
    const { rows } = await this.pool.query(
      `SELECT o.id, c.assignee FROM orders o
       LEFT JOIN support_cases c ON c.order_id = o.id
       ${queueJoins}
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY o.created_at DESC LIMIT $${params.length}`,
      params,
    );
    const summaries: SupportOrderSummary[] = [];
    for (const r of rows as Row[]) {
      const order = await this.fetchOrder(this.pool, String(r.id), null);
      if (order) {
        summaries.push({
          order,
          assignee: (r.assignee as string | null) ?? null,
          operations: deriveSupportOperations(
            order, await this.supportOperationsFacts(order.orderId), nowIso,
          ),
        });
      }
    }
    return summaries;
  }
  async getSupportCase(orderId: string): Promise<SupportCase | null> {
    const order = await this.fetchOrder(this.pool, orderId, null);
    if (!order) return null;
    const caseRow = await this.pool.query(
      `SELECT assignee FROM support_cases WHERE order_id = $1`, [orderId],
    );
    const noteRows = await this.pool.query(
      `SELECT id, order_id, author, body, created_at FROM support_notes
       WHERE order_id = $1 ORDER BY created_at ASC, id ASC`,
      [orderId],
    );
    return {
      order,
      assignee: (caseRow.rows[0]?.assignee as string | null) ?? null,
      notes: (noteRows.rows as Row[]).map((r) => ({
        id: String(r.id), orderId: String(r.order_id), author: String(r.author),
        body: String(r.body), createdAt: iso(r.created_at) as string,
      })),
      operations: deriveSupportOperations(
        order, await this.supportOperationsFacts(orderId),
        new Date().toISOString(),
      ),
    };
  }
  /**
   * OTA-042: run `fn` in a transaction that first locks the order row
   * and its case row (when one exists). Locking the order row
   * serialises every support write for that order — two staff claiming
   * at once cannot both win, and the previous assignee read inside is
   * exact. Throws 404 when the order does not exist.
   */
  private async withSupportCaseLock<T>(
    orderId: string,
    fn: (client: PoolClient, order: Row, assignee: string | null) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const orderRows = await client.query(
        `SELECT id, session_id, status FROM orders WHERE id = $1 FOR UPDATE`, [orderId],
      );
      if (!orderRows.rows[0]) throw errNotFound("Đơn hàng");
      const caseRows = await client.query(
        `SELECT assignee FROM support_cases WHERE order_id = $1 FOR UPDATE`, [orderId],
      );
      const assignee = (caseRows.rows[0]?.assignee as string | null) ?? null;
      const result = await fn(client, orderRows.rows[0] as Row, assignee);
      await client.query("COMMIT");
      return result;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  async supportClaim(
    orderId: string, staffId: string, role: SupportRole,
  ): Promise<{ assignee: string; previousAssignee: string | null }> {
    return this.withSupportCaseLock(orderId, async (client, _order, previousAssignee) => {
      if (previousAssignee !== null && previousAssignee !== staffId && role !== "support_lead") {
        throw errSupportClaimed();
      }
      await client.query(
        `INSERT INTO support_cases (order_id, assignee, claimed_at, updated_at)
         VALUES ($1,$2,now(),now())
         ON CONFLICT (order_id) DO UPDATE SET
           assignee = EXCLUDED.assignee,
           claimed_at = CASE WHEN support_cases.assignee = EXCLUDED.assignee
                             THEN support_cases.claimed_at ELSE now() END,
           updated_at = now()`,
        [orderId, staffId],
      );
      return { assignee: staffId, previousAssignee };
    });
  }
  async supportRelease(
    orderId: string, staffId: string, role: SupportRole,
  ): Promise<{ assignee: null; previousAssignee: string | null }> {
    return this.withSupportCaseLock(orderId, async (client, _order, previousAssignee) => {
      if (previousAssignee !== staffId && role !== "support_lead") throw errSupportForbidden();
      await client.query(
        `INSERT INTO support_cases (order_id, assignee, claimed_at, updated_at)
         VALUES ($1,NULL,NULL,now())
         ON CONFLICT (order_id) DO UPDATE SET
           assignee = NULL, claimed_at = NULL, updated_at = now()`,
        [orderId],
      );
      return { assignee: null, previousAssignee };
    });
  }
  async supportAddNote(
    orderId: string, staffId: string, role: SupportRole, body: string,
  ): Promise<SupportNote> {
    return this.withSupportCaseLock(orderId, async (client, _order, assignee) => {
      if (assignee !== staffId && role !== "support_lead") throw errSupportForbidden();
      const note: SupportNote = {
        id: randomUUID(), orderId, author: staffId, body,
        createdAt: new Date().toISOString(),
      };
      const inserted = await client.query(
        `INSERT INTO support_notes (id, order_id, author, body)
         VALUES ($1,$2,$3,$4) RETURNING created_at`,
        [note.id, orderId, staffId, body],
      );
      note.createdAt = iso(inserted.rows[0].created_at) as string;
      return note;
    });
  }
  async supportSync(
    orderId: string, staffId: string, role: SupportRole,
  ): Promise<RetrieveRequest> {
    // Scope + DRAFT checks under the case lock; the retrieve queueing
    // itself is requestRetrieve's own atomic insert (dedupe pending),
    // run after commit with the order's own session.
    const sessionId = await this.withSupportCaseLock(
      orderId, async (_client, order, assignee) => {
        if (assignee !== staffId && role !== "support_lead") throw errSupportForbidden();
        if (order.status === "DRAFT") throw errSupportSyncDraft();
        return String(order.session_id);
      },
    );
    return this.requestRetrieve(orderId, sessionId);
  }
  async supportAudit(
    actor: string, action: SupportAuditAction,
    orderId: string | null, detail: Record<string, unknown>,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO support_audit (order_id, actor, action, detail)
       VALUES ($1,$2,$3,$4::jsonb)`,
      [orderId, actor, action, JSON.stringify(detail)],
    );
  }
  async createOrReusePaymentTransaction(
    orderId: string, sessionId: string, nowIso: string,
  ): Promise<CreatePaymentTransactionResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Lock the order row first: every payment-transaction attempt for
      // this order serialises here, so two tabs cannot both create.
      // The partial unique index (one OPEN per order) is the backstop.
      // Session scope is part of the lock query — wrong session is the
      // same 404 as a missing order, and nothing is written.
      const locked = await client.query(
        `SELECT status, total_price_vnd, pay_by, hold_until,
                schedule_changed_at, price_mismatch_at,
                provider_payment_status
         FROM orders WHERE id = $1 AND session_id = $2 FOR UPDATE`,
        [orderId, sessionId],
      );
      if (!locked.rows[0]) throw errNotFound("Đơn hàng");
      const o = locked.rows[0] as Row;
      // OTA-043: a leg-level schedule change blocks payment exactly
      // like the order-level stamp (orders written before order_pnrs
      // have no leg rows; their schedule_changed_at covers them).
      const leg = await client.query(
        `SELECT EXISTS(
           SELECT 1 FROM order_pnrs
           WHERE order_id = $1 AND schedule_changed
         ) AS schedule_changed`,
        [orderId],
      );
      // Eligibility before any write: a 422 rolls back having created
      // (and expired) nothing.
      const expiresAt = paymentTransactionExpiresAt({
        status: o.status as OrderStatus,
        scheduleChanged:
          o.schedule_changed_at !== null ||
          (leg.rows[0] as Row).schedule_changed === true,
        priceMismatch: o.price_mismatch_at !== null,
        providerPaymentRecorded: isProviderPaymentRecordedStatus(
          o.provider_payment_status as string | null),
        payBy: iso(o.pay_by),
        holdUntil: iso(o.hold_until),
        nowMs: new Date(nowIso).getTime(),
      });
      // Follow-up #123: net collected (PAID/LATE_PAID/REFUNDED
      // amounts minus recorded refunds) under the same order-row
      // lock, after eligibility and before the sweep/reuse below —
      // the 409 rolls back having written nothing (no EXPIRED
      // sweep either) and a live OPEN session is never handed back
      // for a second payment. Fully refunded nets to zero and may
      // open fresh.
      const collected = await client.query(
        `SELECT
           COALESCE((SELECT SUM(amount_vnd) FROM payment_transactions
                     WHERE order_id = $1
                       AND status IN ('PAID', 'LATE_PAID', 'REFUNDED')), 0)
           - COALESCE((SELECT SUM(amount_vnd) FROM payment_refunds
                       WHERE order_id = $1), 0) AS net_collected_vnd`,
        [orderId],
      );
      assertNoNetCollectedPayment(
        Number((collected.rows[0] as Row).net_collected_vnd),
      );
      // An OPEN transaction past its expiry is dead: mark it EXPIRED
      // (freeing the one-OPEN slot) before looking for a reusable one.
      await client.query(
        `UPDATE payment_transactions
         SET status = 'EXPIRED', updated_at = $2
         WHERE order_id = $1 AND status = 'OPEN' AND expires_at <= $2`,
        [orderId, nowIso],
      );
      const open = await client.query(
        `SELECT ${PAYMENT_TRANSACTION_COLUMNS}
         FROM payment_transactions
         WHERE order_id = $1 AND status = 'OPEN'`,
        [orderId],
      );
      if (open.rows[0]) {
        await client.query("COMMIT");
        return {
          transaction: mapPaymentTransaction(open.rows[0] as Row),
          reused: true,
        };
      }
      // OTA-074: reuse above is an old transaction answering;
      // creating a NEW session is what payment=false locks.
      const cfg = await client.query(
        `SELECT config FROM "SystemConfig" WHERE id = 'global'`,
      );
      const config = cfg.rows[0]
        ? (cfg.rows[0].config as SystemConfig) : DEFAULT_SYSTEM_CONFIG;
      if (!paymentSalesOpen(config)) throw errPaymentNotAccepting();
      const paymentTransactionId = randomUUID();
      const inserted = await client.query(
        `INSERT INTO payment_transactions
           (id, order_id, amount_vnd, currency, status, gateway,
            redirect_url, expires_at, created_at, updated_at)
         VALUES ($1,$2,$3,'VND','OPEN','fake',$4,$5,$6,$6)
         RETURNING ${PAYMENT_TRANSACTION_COLUMNS}`,
        [
          paymentTransactionId,
          orderId,
          // Server snapshot total; the client never supplies an amount.
          Number(o.total_price_vnd),
          fakeGatewayRedirectUrl(paymentTransactionId),
          expiresAt,
          nowIso,
        ],
      );
      // OTA-029 pattern: the event commits with the transaction row,
      // creation only (reuse above returns before this), non-PII.
      await client.query(
        `INSERT INTO order_events (order_id, type, payload)
         VALUES ($1,'PAYMENT_TRANSACTION_CREATED',$2::jsonb)`,
        [orderId, JSON.stringify({
          paymentTransactionId,
          amountVnd: Number(o.total_price_vnd),
          currency: "VND",
          gateway: "fake",
          expiresAt,
        })],
      );
      await client.query("COMMIT");
      return {
        transaction: mapPaymentTransaction(inserted.rows[0] as Row),
        reused: false,
      };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  async latestPaymentTransaction(
    orderId: string,
  ): Promise<PaymentTransactionRecord | null> {
    // OTA-058: read-only, no lock, no expiry sweep (see interface).
    const { rows } = await this.pool.query(
      `SELECT ${PAYMENT_TRANSACTION_COLUMNS}
       FROM payment_transactions
       WHERE order_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [orderId],
    );
    return rows[0] ? mapPaymentTransaction(rows[0] as Row) : null;
  }
  async orderConfirmationState(
    orderId: string,
  ): Promise<OrderConfirmationState> {
    // OTA-059: read-only; documents only for a TICKETED attempt,
    // masked by ticketDocumentsFor (***last4, never the full number).
    const refund = await this.pool.query(
      `SELECT COALESCE(SUM(amount_vnd), 0) AS total
       FROM payment_refunds WHERE order_id = $1`,
      [orderId],
    );
    const attempt = await this.pool.query(
      `SELECT id, status FROM ticketing_attempts
       WHERE order_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [orderId],
    );
    const row = attempt.rows[0] as Row | undefined;
    const status = row ? (String(row.status) as TicketingAttemptStatus) : null;
    return {
      refundedTotalVnd: Number((refund.rows[0] as Row).total),
      ticketingStatus: status,
      documents: status === "TICKETED" && row
        ? await this.ticketDocumentsFor(this.pool, String(row.id))
        : [],
    };
  }
  /**
   * OTA-054/055 shared apply inside the caller's transaction. The
   * caller must already hold the order row lock (and, for reconcile,
   * the support-case lock) and the transaction row lock, in that
   * order — every payment write path locks order -> transaction, so
   * a late IPN opening a support case can never deadlock against a
   * concurrent refund recording. The partial unique index on
   * gateway_transaction_id (schema.ts) is the backstop against one
   * gateway reference landing on two transactions.
   */
  private async applyPaymentResultPg(
    client: PoolClient,
    tx: PaymentTransactionRecord,
    input: ApplyPaymentIpnInput,
  ): Promise<ApplyPaymentIpnResult> {
    const elsewhere = await client.query(
      `SELECT EXISTS(
         SELECT 1 FROM payment_transactions
         WHERE gateway_transaction_id = $1 AND id <> $2
       ) AS used`,
      [input.gatewayTransactionId, input.paymentTransactionId],
    );
    const { outcome, nextStatus } = paymentResultDecision(
      tx, input, (elsewhere.rows[0] as Row).used === true,
    );
    if (outcome !== "APPLIED" || nextStatus === null) {
      // DUPLICATE / CONFLICT / REJECTED write nothing at all.
      return { outcome, transaction: tx };
    }
    const updated = await client.query(
      `UPDATE payment_transactions
       SET status = $2, gateway_transaction_id = $3,
           result_at = $4, updated_at = $4
       WHERE id = $1 AND status = $5
       RETURNING ${PAYMENT_TRANSACTION_COLUMNS}`,
      [input.paymentTransactionId, nextStatus,
       input.gatewayTransactionId, input.nowIso, tx.status],
    );
    // The row lock makes this unreachable, but never write the event
    // (or open the support case) for a transition that did not happen.
    if (!updated.rows[0]) return { outcome: "REJECTED", transaction: tx };
    const applied = mapPaymentTransaction(updated.rows[0] as Row);
    if (nextStatus === "LATE_PAID") {
      // OTA-055: hand the order to support unassigned in the same
      // transaction. An existing case keeps its assignee (DO NOTHING)
      // and an existing escalation stamp is kept; the order status
      // itself is never changed and nothing is ticketed (OTA-056).
      await client.query(
        `INSERT INTO support_cases (order_id, assignee, claimed_at, updated_at)
         VALUES ($1,NULL,NULL,$2)
         ON CONFLICT (order_id) DO NOTHING`,
        [applied.orderId, input.nowIso],
      );
      await client.query(
        `UPDATE orders
         SET support_escalated_at = COALESCE(support_escalated_at, $2),
             updated_at = $2
         WHERE id = $1`,
        [applied.orderId, input.nowIso],
      );
    }
    // OTA-029 pattern: the result event commits with the transition,
    // exactly once.
    await client.query(
      `INSERT INTO order_events (order_id, type, payload)
       VALUES ($1,$2,$3::jsonb)`,
      [applied.orderId, paymentResultEventType(nextStatus),
       JSON.stringify(paymentResultEventPayload(applied, input, nextStatus))],
    );
    return { outcome, transaction: applied };
  }

  /** QA #114: two different transactions can race the same gateway
   *  reference past the EXISTS check (different row locks); the
   *  partial unique index then rejects the loser's UPDATE with 23505.
   *  That is the same "reference already recorded elsewhere" case the
   *  sequential path rejects, so answer REJECTED (generic 400, nothing
   *  written) instead of surfacing a 500. Applies to the late-PAID
   *  path too (OTA-055). */
  private static isGatewayRefRace(e: unknown): boolean {
    const pgErr = e as { code?: string; constraint?: string };
    return pgErr.code === "23505" &&
      pgErr.constraint === "payment_transactions_gateway_ref_idx";
  }

  async applyPaymentIpn(input: ApplyPaymentIpnInput): Promise<ApplyPaymentIpnResult> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Find the owning order first (order_id never changes), then
      // lock order -> transaction like every other payment write.
      const owner = await client.query(
        `SELECT order_id FROM payment_transactions WHERE id = $1`,
        [input.paymentTransactionId],
      );
      if (!owner.rows[0]) {
        await client.query("COMMIT");
        return { outcome: "REJECTED", transaction: null };
      }
      await client.query(
        `SELECT id FROM orders WHERE id = $1 FOR UPDATE`,
        [(owner.rows[0] as Row).order_id],
      );
      const locked = await client.query(
        `SELECT ${PAYMENT_TRANSACTION_COLUMNS}
         FROM payment_transactions WHERE id = $1 FOR UPDATE`,
        [input.paymentTransactionId],
      );
      if (!locked.rows[0]) {
        await client.query("COMMIT");
        return { outcome: "REJECTED", transaction: null };
      }
      const result = await this.applyPaymentResultPg(
        client, mapPaymentTransaction(locked.rows[0] as Row), input,
      );
      await client.query("COMMIT");
      return result;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (PgStore.isGatewayRefRace(e)) {
        return { outcome: "REJECTED", transaction: null };
      }
      throw e;
    } finally {
      client.release();
    }
  }

  async reconcilePaymentTransaction(
    input: ReconcilePaymentTransactionInput,
  ): Promise<ApplyPaymentIpnResult> {
    try {
      // withSupportCaseLock: 404 unknown order, order+case row locks.
      return await this.withSupportCaseLock(
        input.orderId, async (client, _order, assignee) => {
          if (assignee !== input.staffId && input.role !== "support_lead") {
            throw errSupportForbidden();
          }
          const locked = await client.query(
            `SELECT ${PAYMENT_TRANSACTION_COLUMNS}
             FROM payment_transactions WHERE id = $1 FOR UPDATE`,
            [input.paymentTransactionId],
          );
          const tx = locked.rows[0]
            ? mapPaymentTransaction(locked.rows[0] as Row)
            : null;
          // Unknown and other-order transactions reject identically.
          if (!tx || tx.orderId !== input.orderId) {
            return { outcome: "REJECTED" as const, transaction: null };
          }
          return this.applyPaymentResultPg(client, tx, input);
        },
      );
    } catch (e) {
      if (PgStore.isGatewayRefRace(e)) {
        return { outcome: "REJECTED", transaction: null };
      }
      throw e;
    }
  }

  async recordPaymentRefund(
    input: RecordPaymentRefundInput,
  ): Promise<RecordPaymentRefundResult> {
    try {
      // withSupportCaseLock serialises every refund for this order
      // (order row lock); the transaction row lock below then makes
      // the cumulative-cap check exact against concurrent recordings.
      return await this.withSupportCaseLock(
        input.orderId, async (client, _order, assignee) => {
          if (assignee !== input.staffId && input.role !== "support_lead") {
            throw errSupportForbidden();
          }
          const refundedTotalFor = async (
            paymentTransactionId: string,
          ): Promise<number> => {
            const sum = await client.query(
              `SELECT COALESCE(SUM(amount_vnd), 0) AS total
               FROM payment_refunds WHERE payment_transaction_id = $1`,
              [paymentTransactionId],
            );
            return Number((sum.rows[0] as Row).total);
          };
          // Idempotent replay first: it must succeed even when the
          // original recording already moved the transaction to
          // REFUNDED (status/cap checks would otherwise refuse it).
          const existing = await client.query(
            `SELECT ${PAYMENT_REFUND_COLUMNS} FROM payment_refunds
             WHERE idempotency_key = $1`,
            [input.idempotencyKey],
          );
          if (existing.rows[0]) {
            const refund = mapPaymentRefund(existing.rows[0] as Row);
            if (!sameRefundPayload(refund, input)) {
              throw errIdempotencyConflict();
            }
            const txRow = await client.query(
              `SELECT status FROM payment_transactions WHERE id = $1`,
              [refund.paymentTransactionId],
            );
            return {
              refund,
              duplicate: true,
              transactionStatus:
                (txRow.rows[0] as Row).status as PaymentTransactionStatus,
              refundedTotalVnd: await refundedTotalFor(refund.paymentTransactionId),
            };
          }
          const locked = await client.query(
            `SELECT ${PAYMENT_TRANSACTION_COLUMNS}
             FROM payment_transactions WHERE id = $1 FOR UPDATE`,
            [input.paymentTransactionId],
          );
          const tx = locked.rows[0]
            ? mapPaymentTransaction(locked.rows[0] as Row)
            : null;
          // Unknown and other-order transactions answer the same 404.
          if (!tx || tx.orderId !== input.orderId) {
            throw errNotFound("Giao dịch thanh toán");
          }
          // OTA-056: no refund recording on a ticketed order without
          // a void/cancel flow (later OTA).
          if (_order.status === "TICKETED") {
            throw errPaymentRefundNotAllowed();
          }
          // OTA-066: nor while a ticketing attempt funded by THIS
          // transaction is ISSUING/UNKNOWN/TICKETED — completion
          // would ticket on returned money. The order row lock
          // (withSupportCaseLock) serialises this against claim and
          // completion, which take the same lock. Refunding a
          // duplicate collection on another transaction stays
          // allowed.
          const fundingAttempt = await client.query(
            `SELECT 1 FROM ticketing_attempts
             WHERE order_id = $1 AND payment_transaction_id = $2
               AND status <> 'FAILED'
             LIMIT 1`,
            [input.orderId, tx.paymentTransactionId],
          );
          if (fundingAttempt.rows.length > 0) {
            throw errPaymentRefundNotAllowed();
          }
          if (tx.status !== "PAID" && tx.status !== "LATE_PAID") {
            throw errPaymentRefundNotAllowed();
          }
          const refundedTotalVnd =
            await refundedTotalFor(tx.paymentTransactionId) + input.amountVnd;
          if (refundedTotalVnd > tx.amountVnd) throw errPaymentRefundExceeds();
          const inserted = await client.query(
            `INSERT INTO payment_refunds
               (id, payment_transaction_id, order_id, amount_vnd, currency,
                reason, evidence_ref, recorded_by, idempotency_key, created_at)
             VALUES ($1,$2,$3,$4,'VND',$5,$6,$7,$8,$9)
             RETURNING ${PAYMENT_REFUND_COLUMNS}`,
            [randomUUID(), tx.paymentTransactionId, tx.orderId,
             input.amountVnd, input.reason, input.evidenceRef,
             input.staffId, input.idempotencyKey, input.nowIso],
          );
          const refund = mapPaymentRefund(inserted.rows[0] as Row);
          let transactionStatus: PaymentTransactionStatus = tx.status;
          if (refundedTotalVnd === tx.amountVnd) {
            await client.query(
              `UPDATE payment_transactions
               SET status = 'REFUNDED', updated_at = $2 WHERE id = $1`,
              [tx.paymentTransactionId, input.nowIso],
            );
            transactionStatus = "REFUNDED";
          }
          // OTA-029 pattern: event commits with the recording; ids +
          // amount + reason only, never the evidence reference.
          await client.query(
            `INSERT INTO order_events (order_id, type, payload)
             VALUES ($1,'PAYMENT_REFUND_RECORDED',$2::jsonb)`,
            [tx.orderId, JSON.stringify({
              refundId: refund.refundId,
              paymentTransactionId: tx.paymentTransactionId,
              amountVnd: refund.amountVnd,
              currency: refund.currency,
              reason: refund.reason,
              refundedTotalVnd,
              transactionStatus,
              recordedBy: refund.recordedBy,
            })],
          );
          return {
            refund, duplicate: false, transactionStatus, refundedTotalVnd,
          };
        },
      );
    } catch (e) {
      // Same Idempotency-Key raced on a DIFFERENT order (this order's
      // lock cannot serialise that): the unique index rejected the
      // insert. Re-read the winner and answer replay/conflict exactly
      // like the sequential path instead of a 500.
      const pgErr = e as { code?: string; constraint?: string };
      if (pgErr.code !== "23505" ||
          pgErr.constraint !== "payment_refunds_idempotency_key_unique") {
        throw e;
      }
      const existing = await this.pool.query(
        `SELECT ${PAYMENT_REFUND_COLUMNS} FROM payment_refunds
         WHERE idempotency_key = $1`,
        [input.idempotencyKey],
      );
      if (!existing.rows[0]) throw e;
      const refund = mapPaymentRefund(existing.rows[0] as Row);
      if (!sameRefundPayload(refund, input)) throw errIdempotencyConflict();
      const txRow = await this.pool.query(
        `SELECT status FROM payment_transactions WHERE id = $1`,
        [refund.paymentTransactionId],
      );
      const sum = await this.pool.query(
        `SELECT COALESCE(SUM(amount_vnd), 0) AS total
         FROM payment_refunds WHERE payment_transaction_id = $1`,
        [refund.paymentTransactionId],
      );
      return {
        refund,
        duplicate: true,
        transactionStatus:
          (txRow.rows[0] as Row).status as PaymentTransactionStatus,
        refundedTotalVnd: Number((sum.rows[0] as Row).total),
      };
    }
  }
  /** OTA-056: stored documents for one attempt, masked. */
  private async ticketDocumentsFor(
    client: Pool | PoolClient, attemptId: string,
  ): Promise<TicketDocument[]> {
    const { rows } = await client.query(
      `SELECT passenger_index, direction, document_last4
       FROM ticket_documents WHERE attempt_id = $1
       ORDER BY direction ASC, passenger_index ASC`,
      [attemptId],
    );
    return (rows as Row[]).map((r) => ({
      passengerIndex: Number(r.passenger_index),
      direction: r.direction as "outbound" | "return",
      documentMasked: `***${String(r.document_last4)}`,
      status: "ISSUED" as const,
    }));
  }
  async claimTicketing(input: ClaimTicketingInput): Promise<ClaimTicketingResult> {
    try {
      // withSupportCaseLock serialises every claim for this order
      // (order row lock); the partial unique index is the backstop.
      return await this.withSupportCaseLock(
        input.orderId, async (client, _order, assignee) => {
          if (assignee !== input.staffId && input.role !== "support_lead") {
            throw errSupportForbidden();
          }
          const replay = await client.query(
            `SELECT ${TICKETING_ATTEMPT_COLUMNS}, idempotency_key
             FROM ticketing_attempts WHERE idempotency_key = $1`,
            [input.idempotencyKey],
          );
          if (replay.rows[0]) {
            const attempt = mapTicketingAttempt(replay.rows[0] as Row);
            if (attempt.orderId !== input.orderId ||
                attempt.paymentTransactionId !== input.paymentTransactionId) {
              throw errIdempotencyConflict();
            }
            attempt.documents = await this.ticketDocumentsFor(
              client, attempt.attemptId,
            );
            return { attempt, claimed: false, duplicate: true };
          }
          // OTA-074: replay above answers the old attempt; a NEW
          // claim is what ticketing=false locks.
          const cfg = await client.query(
            `SELECT config FROM "SystemConfig" WHERE id = 'global'`,
          );
          const config = cfg.rows[0]
            ? (cfg.rows[0].config as SystemConfig)
            : DEFAULT_SYSTEM_CONFIG;
          if (!ticketingOpen(config)) throw errTicketingNotAccepting();
          const active = await client.query(
            `SELECT id FROM ticketing_attempts
             WHERE order_id = $1 AND status <> 'FAILED' LIMIT 1`,
            [input.orderId],
          );
          if (active.rows[0]) throw errTicketingAlreadyInitiated();
          const orderRows = await client.query(
            `SELECT status, total_price_vnd, pnr, hold_until, pay_by,
                    schedule_changed_at, price_mismatch_at,
                    (SELECT count(*) FROM order_passengers
                      WHERE order_id = orders.id) AS passenger_count
             FROM orders WHERE id = $1`,
            [input.orderId],
          );
          const o = orderRows.rows[0] as Row;
          const legRows = await client.query(
            `SELECT direction, status, passenger_count, schedule_changed
             FROM order_pnrs WHERE order_id = $1
             ORDER BY CASE direction WHEN 'outbound' THEN 0 ELSE 1 END`,
            [input.orderId],
          );
          const passengerCount = Number(o.passenger_count);
          // Orders written before order_pnrs have no leg rows:
          // synthesize the outbound leg like fetchOrder does.
          const legs = legRows.rows.length > 0
            ? (legRows.rows as Row[]).map((l) => ({
                direction: String(l.direction),
                status: String(l.status),
                passengerCount: Number(l.passenger_count ?? 0),
              }))
            : [{
                direction: "outbound",
                status: o.status === "HELD" ? "HELD" : String(o.status),
                passengerCount,
              }];
          const locked = await client.query(
            `SELECT ${PAYMENT_TRANSACTION_COLUMNS}
             FROM payment_transactions WHERE id = $1 FOR UPDATE`,
            [input.paymentTransactionId],
          );
          const tx = locked.rows[0]
            ? mapPaymentTransaction(locked.rows[0] as Row)
            : null;
          // Unknown and other-order transactions answer the same 404.
          if (!tx || tx.orderId !== input.orderId) {
            throw errNotFound("Giao dịch thanh toán");
          }
          const refundSum = await client.query(
            `SELECT COALESCE(SUM(amount_vnd), 0) AS total
             FROM payment_refunds WHERE payment_transaction_id = $1`,
            [tx.paymentTransactionId],
          );
          const directions = checkTicketingEligibility({
            status: o.status as OrderStatus,
            scheduleChanged:
              o.schedule_changed_at !== null ||
              (legRows.rows as Row[]).some((l) => l.schedule_changed === true),
            priceMismatch: o.price_mismatch_at !== null,
            pnr: (o.pnr as string | null) ?? null,
            holdUntil: iso(o.hold_until),
            payBy: iso(o.pay_by),
            passengerCount,
            legs,
            totalPriceVnd: Number(o.total_price_vnd),
            transaction: tx,
            refundedTotalVnd: Number((refundSum.rows[0] as Row).total),
            nowIso: input.nowIso,
          });
          const inserted = await client.query(
            `INSERT INTO ticketing_attempts
               (id, order_id, payment_transaction_id, provider, status,
                initiated_by, idempotency_key, expected_passenger_count,
                expected_directions, created_at, updated_at)
             VALUES ($1,$2,$3,'fake','ISSUING',$4,$5,$6,$7::jsonb,$8,$8)
             RETURNING ${TICKETING_ATTEMPT_COLUMNS}`,
            [randomUUID(), input.orderId, input.paymentTransactionId,
             input.staffId, input.idempotencyKey, passengerCount,
             JSON.stringify(directions), input.nowIso],
          );
          const attempt = mapTicketingAttempt(inserted.rows[0] as Row);
          await client.query(
            `INSERT INTO order_events (order_id, type, payload)
             VALUES ($1,'TICKETING_INITIATED',$2::jsonb)`,
            [input.orderId, JSON.stringify({
              attemptId: attempt.attemptId,
              paymentTransactionId: input.paymentTransactionId,
              provider: "fake",
              initiatedBy: input.staffId,
              expectedPassengerCount: passengerCount,
              expectedDirections: directions,
            })],
          );
          return { attempt, claimed: true, duplicate: false };
        },
      );
    } catch (e) {
      // Same Idempotency-Key raced on a DIFFERENT order: the unique
      // index rejected the insert. Re-read the winner and answer
      // replay/conflict like the sequential path (OTA-055 pattern).
      const pgErr = e as { code?: string; constraint?: string };
      if (pgErr.code !== "23505" ||
          pgErr.constraint !== "ticketing_attempts_idempotency_key_unique") {
        throw e;
      }
      const existing = await this.pool.query(
        `SELECT ${TICKETING_ATTEMPT_COLUMNS} FROM ticketing_attempts
         WHERE idempotency_key = $1`,
        [input.idempotencyKey],
      );
      if (!existing.rows[0]) throw e;
      const attempt = mapTicketingAttempt(existing.rows[0] as Row);
      if (attempt.orderId !== input.orderId ||
          attempt.paymentTransactionId !== input.paymentTransactionId) {
        throw errIdempotencyConflict();
      }
      attempt.documents = await this.ticketDocumentsFor(
        this.pool, attempt.attemptId,
      );
      return { attempt, claimed: false, duplicate: true };
    }
  }
  async getTicketingAttempt(
    orderId: string, staffId: string, role: SupportRole, attemptId?: string,
  ): Promise<TicketingAttemptRecord | null> {
    return this.withSupportCaseLock(orderId, async (client, _order, assignee) => {
      if (assignee !== staffId && role !== "support_lead") {
        throw errSupportForbidden();
      }
      const { rows } = attemptId
        ? await client.query(
            `SELECT ${TICKETING_ATTEMPT_COLUMNS} FROM ticketing_attempts
             WHERE order_id = $1 AND id = $2`,
            [orderId, attemptId],
          )
        : await client.query(
            `SELECT ${TICKETING_ATTEMPT_COLUMNS} FROM ticketing_attempts
             WHERE order_id = $1
             ORDER BY (status = 'FAILED') ASC, created_at DESC LIMIT 1`,
            [orderId],
          );
      if (!rows[0]) return null;
      const attempt = mapTicketingAttempt(rows[0] as Row);
      attempt.documents = await this.ticketDocumentsFor(
        client, attempt.attemptId,
      );
      return attempt;
    });
  }
  /** OTA-056 shared Pg transition: scope + attempt row lock inside
   *  the support-case (order) lock, then `fn` decides the write. */
  private async withTicketingAttempt<T>(
    input: TicketingTransitionInput,
    fn: (
      client: PoolClient,
      orderStatus: string,
      attempt: TicketingAttemptRecord,
    ) => Promise<T>,
  ): Promise<T> {
    return this.withSupportCaseLock(
      input.orderId, async (client, order, assignee) => {
        if (assignee !== input.staffId && input.role !== "support_lead") {
          throw errSupportForbidden();
        }
        const locked = await client.query(
          `SELECT ${TICKETING_ATTEMPT_COLUMNS} FROM ticketing_attempts
           WHERE id = $1 AND order_id = $2 FOR UPDATE`,
          [input.attemptId, input.orderId],
        );
        if (!locked.rows[0]) throw errNotFound("Lượt xuất vé");
        const attempt = mapTicketingAttempt(locked.rows[0] as Row);
        attempt.documents = await this.ticketDocumentsFor(
          client, attempt.attemptId,
        );
        return fn(client, String(order.status), attempt);
      },
    );
  }
  /**
   * OTA-057: queue the TICKET_ISSUED notification inside the
   * caller's transaction (the OTA-041 outbox pattern: same commit
   * as the TICKETED transition, dedupe_key UNIQUE per ticket
   * version so reconcile/replay/restart can never queue it twice).
   * destination_encrypted copies the already-encrypted contact
   * email (enc:v1:) and is cleared by the worker after
   * send/skip/fail; no contact email -> no row. The payload holds
   * masked facts + the version only — the signed itinerary link is
   * minted by the worker at send time and never stored.
   */
  private async enqueueTicketIssuedNotification(
    client: PoolClient,
    orderId: string,
    attemptId: string,
    documentsMasked: string[],
    nowIso: string,
  ): Promise<void> {
    const { rows } = await client.query(
      `SELECT order_code, contact, offer, total_price_vnd
       FROM orders WHERE id = $1`,
      [orderId],
    );
    if (!rows[0]) return;
    const row = rows[0] as Row;
    const contact = row.contact as { email?: string } | null;
    const destinationEncrypted = contact?.email ?? "";
    if (!destinationEncrypted) return;
    const offer = row.offer as {
      origin?: string; destination?: string; departureAt?: string;
    } | null;
    const payload = ticketIssuedPayload({
      orderCode: String(row.order_code),
      origin: offer?.origin ?? null,
      destination: offer?.destination ?? null,
      departureAt: offer?.departureAt ?? null,
      totalPriceVnd: Number(row.total_price_vnd),
      attemptId,
      documentsMasked,
    });
    await client.query(
      `INSERT INTO notification_outbox
         (id, order_id, kind, dedupe_key, channel,
          destination_encrypted, payload, scheduled_for)
       VALUES ($1, $2, 'TICKET_ISSUED', $3, 'email', $4, $5::jsonb,
               $6::timestamptz)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [randomUUID(), orderId, ticketIssuedDedupeKey(orderId, attemptId),
       destinationEncrypted, JSON.stringify(payload), nowIso],
    );
  }
  async completeTicketing(
    input: CompleteTicketingInput,
  ): Promise<TicketingAttemptRecord> {
    return this.withTicketingAttempt(input, async (client, orderStatus, attempt) => {
      if (attempt.status === "TICKETED") {
        // OTA-057: replay/reconcile of the same version queues
        // nothing twice (dedupe), and backfills the row for an
        // order ticketed before OTA-057 shipped — but only while
        // the order is still TICKETED.
        if (orderStatus === "TICKETED") {
          await this.enqueueTicketIssuedNotification(
            client, input.orderId, attempt.attemptId,
            attempt.documents.map((d) => d.documentMasked),
            input.nowIso,
          );
        }
        return attempt;
      }
      // OTA-066: recheck funding at completion, not only at claim —
      // a refund recorded after the claim must park the attempt
      // UNKNOWN for support instead of ticketing on returned
      // money. Read under the order lock (withTicketingAttempt),
      // the same lock refund recording takes.
      const funding = await client.query(
        `SELECT t.status,
                COALESCE((SELECT SUM(r.amount_vnd) FROM payment_refunds r
                          WHERE r.payment_transaction_id = t.id), 0)
                  AS refunded_total
         FROM payment_transactions t WHERE t.id = $1`,
        [attempt.paymentTransactionId],
      );
      const fundingRow = funding.rows[0] as Row | undefined;
      const fundingIntact = fundingRow !== undefined &&
        String(fundingRow.status) === "PAID" &&
        Number(fundingRow.refunded_total) === 0;
      const verified = verifyTicketDocuments(attempt, input.documents);
      // One document number must never ticket two attempts/orders
      // (the hash unique index is the backstop, this keeps the
      // outcome a clean UNKNOWN instead of a 500).
      let hashUsedElsewhere = false;
      if (verified) {
        const clash = await client.query(
          `SELECT 1 FROM ticket_documents
           WHERE attempt_id <> $1 AND document_hash = ANY($2::text[])
           LIMIT 1`,
          [attempt.attemptId, verified.map((d) => d.documentHash)],
        );
        hashUsedElsewhere = clash.rows.length > 0;
      }
      if (!verified || hashUsedElsewhere || !fundingIntact ||
          attempt.status === "FAILED" || orderStatus !== "HELD") {
        const reason = !verified || hashUsedElsewhere
          ? "DOCUMENT_VERIFICATION_FAILED"
          : "TICKETING_STATE_CONFLICT";
        if (attempt.status !== "UNKNOWN" || attempt.failureReason !== reason) {
          const updated = await client.query(
            `UPDATE ticketing_attempts
             SET status = 'UNKNOWN', failure_reason = $2, updated_at = $3
             WHERE id = $1
             RETURNING ${TICKETING_ATTEMPT_COLUMNS}`,
            [attempt.attemptId, reason, input.nowIso],
          );
          await client.query(
            `UPDATE orders
             SET support_escalated_at = COALESCE(support_escalated_at, $2),
                 updated_at = $2
             WHERE id = $1`,
            [input.orderId, input.nowIso],
          );
          await client.query(
            `INSERT INTO order_events (order_id, type, payload)
             VALUES ($1,'TICKETING_UNKNOWN',$2::jsonb)`,
            [input.orderId, JSON.stringify({
              attemptId: attempt.attemptId,
              paymentTransactionId: attempt.paymentTransactionId,
              reason,
              source: input.source,
              expectedDocumentCount:
                attempt.expectedPassengerCount *
                attempt.expectedDirections.length,
              receivedDocumentCount: Array.isArray(input.documents)
                ? input.documents.length : 0,
            })],
          );
          return mapTicketingAttempt(updated.rows[0] as Row);
        }
        return attempt;
      }
      for (const doc of verified) {
        await client.query(
          `INSERT INTO ticket_documents
             (id, attempt_id, order_id, passenger_index, direction,
              document_hash, document_last4, status, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'ISSUED',$8)`,
          [randomUUID(), attempt.attemptId, input.orderId,
           doc.passengerIndex, doc.direction, doc.documentHash,
           doc.documentLast4, input.nowIso],
        );
      }
      const updated = await client.query(
        `UPDATE ticketing_attempts
         SET status = 'TICKETED', failure_reason = NULL,
             updated_at = $2, completed_at = $2
         WHERE id = $1
         RETURNING ${TICKETING_ATTEMPT_COLUMNS}`,
        [attempt.attemptId, input.nowIso],
      );
      // Guarded HELD -> TICKETED; the order lock + status read above
      // make a miss unreachable, but never ticket a moved order.
      const orderUpdated = await client.query(
        `UPDATE orders
         SET status = 'TICKETED', payment_lock_expires_at = NULL,
             updated_at = $2
         WHERE id = $1 AND status = 'HELD'`,
        [input.orderId, input.nowIso],
      );
      if (orderUpdated.rowCount !== 1) {
        throw errTicketingNotAllowed(
          "Đơn không còn ở trạng thái HELD nên chưa đánh dấu đã xuất vé.",
        );
      }
      await client.query(
        `INSERT INTO order_events (order_id, type, payload)
         VALUES ($1,'TICKETING_TICKETED',$2::jsonb)`,
        [input.orderId, JSON.stringify({
          attemptId: attempt.attemptId,
          paymentTransactionId: attempt.paymentTransactionId,
          provider: "fake",
          source: input.source,
          documentCount: verified.length,
          passengerCount: attempt.expectedPassengerCount,
          directions: attempt.expectedDirections,
        })],
      );
      // OTA-057: ticket email queued in the SAME transaction as
      // the TICKETED transition — a committed ticketed order never
      // lacks its notification, a rollback leaves no orphan row,
      // and the dedupe key (per ticket version) stops a second
      // row on reconcile/replay.
      await this.enqueueTicketIssuedNotification(
        client, input.orderId, attempt.attemptId,
        publicTicketDocuments(verified).map((d) => d.documentMasked),
        input.nowIso,
      );
      const done = mapTicketingAttempt(updated.rows[0] as Row);
      done.documents = publicTicketDocuments(verified);
      return done;
    });
  }
  async markTicketingUnknown(
    input: TicketingTransitionInput & { reason: string },
  ): Promise<TicketingAttemptRecord> {
    return this.withTicketingAttempt(input, async (client, _status, attempt) => {
      if (attempt.status !== "ISSUING") return attempt;
      const updated = await client.query(
        `UPDATE ticketing_attempts
         SET status = 'UNKNOWN', failure_reason = $2, updated_at = $3
         WHERE id = $1
         RETURNING ${TICKETING_ATTEMPT_COLUMNS}`,
        [attempt.attemptId, input.reason, input.nowIso],
      );
      await client.query(
        `UPDATE orders
         SET support_escalated_at = COALESCE(support_escalated_at, $2),
             updated_at = $2
         WHERE id = $1`,
        [input.orderId, input.nowIso],
      );
      await client.query(
        `INSERT INTO order_events (order_id, type, payload)
         VALUES ($1,'TICKETING_UNKNOWN',$2::jsonb)`,
        [input.orderId, JSON.stringify({
          attemptId: attempt.attemptId,
          paymentTransactionId: attempt.paymentTransactionId,
          reason: input.reason,
        })],
      );
      return mapTicketingAttempt(updated.rows[0] as Row);
    });
  }
  async markTicketingFailed(
    input: TicketingTransitionInput & { reason: string },
  ): Promise<TicketingAttemptRecord> {
    return this.withTicketingAttempt(input, async (client, _status, attempt) => {
      if (attempt.status !== "ISSUING" && attempt.status !== "UNKNOWN") {
        return attempt;
      }
      const updated = await client.query(
        `UPDATE ticketing_attempts
         SET status = 'FAILED', failure_reason = $2, updated_at = $3,
             completed_at = $3
         WHERE id = $1
         RETURNING ${TICKETING_ATTEMPT_COLUMNS}`,
        [attempt.attemptId, input.reason, input.nowIso],
      );
      await client.query(
        `INSERT INTO order_events (order_id, type, payload)
         VALUES ($1,'TICKETING_FAILED',$2::jsonb)`,
        [input.orderId, JSON.stringify({
          attemptId: attempt.attemptId,
          paymentTransactionId: attempt.paymentTransactionId,
          reason: input.reason,
        })],
      );
      return mapTicketingAttempt(updated.rows[0] as Row);
    });
  }
  async getTicketedItinerary(
    orderId: string, attemptId: string,
  ): Promise<ItineraryRecord | null> {
    // One read transaction so status + current version + documents
    // are judged on one snapshot. The token (already verified by
    // the API) is the authorisation — no session scoping here,
    // like the OTA-040 grant read.
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const order = await this.fetchOrder(client, orderId, null);
      if (!order || order.status !== "TICKETED") {
        await client.query("ROLLBACK");
        return null;
      }
      const { rows } = await client.query(
        `SELECT id FROM ticketing_attempts
         WHERE order_id = $1 AND status = 'TICKETED'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        [orderId],
      );
      const currentAttemptId = rows[0] ? String((rows[0] as Row).id) : null;
      if (!currentAttemptId || currentAttemptId !== attemptId) {
        await client.query("ROLLBACK");
        return null;
      }
      const documents = await this.ticketDocumentsFor(client, attemptId);
      await client.query("COMMIT");
      if (documents.length === 0) return null;
      return { order, attemptId: currentAttemptId, documents };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
}
