/**
 * Demo S0 API (OTA-003..007/010). Fixed contract for FE — see
 * packages/contracts. Guest session via httpOnly cookie `ota_session`;
 * every object is scoped to its session (wrong session -> 404).
 * POST /api/v1/* additionally requires header `x-csrf-token` matching
 * the csrfToken issued by GET /api/v1/session (else 403 CSRF_FAILED).
 * Errors: { code, message, traceId, action, retryable }.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import type {
  CabinClass, FlightQuote, Order, OrderLeg, OrderLookupOrderView, OrderStatus, PassengerCounts,
  RetrieveComparison,
  OrderConfirmationStage, OrderConfirmationSummary,
  PaymentRefundReason, PaymentStatusSummary, ProviderPaymentInstructions,
  Scenario,
  AgencyRefundOutcome, SupportAction, SupportOperations, SupportQueue,
} from "@ota/contracts";
import {
  directionPricesOf, fakeOffers, filterOffersByCriteria, mergePriceBreakdowns,
  offerLegsOf, orderPresentation, payloadHash, scaleDirectionPrices,
  searchAirports, searchAirlines, isValidAirportCode, withOfferLegs,
} from "./domain.js";
import {
  errNotFound,
  errSearchExpired,
  InMemoryStore,
  StoreError,
  type DerivedSupportOperations,
  type OrderConfirmationState,
  type OrderPriceSnapshot,
  type OrderRecord,
  type PaymentTransactionRecord,
  type QuoteRecord,
  type SearchRecord,
  type Store,
} from "./store.js";
import {
  buildSearchSample,
  createSampleSink,
  type SampleSink,
} from "./samples.js";
import {
  evaluateWorkerHealth,
  observabilityConfigFromEnv,
  observabilityMiddleware,
  redactText,
  RequestStats,
  traceIdOf,
  workerHealthConfigFromEnv,
} from "./observability.js";
import {
  applyPaymentCapabilityGuard,
  paymentCapabilityFromEnv,
  type PaymentCapability,
} from "./payment-capability.js";
import {
  FakeTicketingProvider,
  resolveTicketingMode,
  type TicketingMode,
  type TicketingProvider,
} from "./ticketing.js";
import type { TicketingAttemptRecord } from "./store.js";
import {
  resolvePaymentGatewayAcceptNewPayments,
  resolvePaymentGatewayIpnConfig,
  resolvePaymentGatewayMode,
  verifyPaymentIpnSignatureAny,
  type PaymentGatewayIpnConfig,
  type PaymentGatewayMode,
  type PaymentIpnSignedPayload,
} from "./payment-gateway.js";
import {
  contactMatches,
  generateGrantToken,
  generateOtp,
  hashLookupGrant,
  hashLookupOtp,
  isPlausibleLookupCode,
  LOOKUP_GENERIC_MESSAGE,
  LOOKUP_GRANT_TTL_MS,
  LOOKUP_MAX_ATTEMPTS,
  LOOKUP_MAX_CHALLENGES_PER_KEY,
  LOOKUP_MAX_CHALLENGES_PER_SESSION,
  LOOKUP_OTP_TTL_MS,
  LOOKUP_WINDOW_MS,
  lookupContactHash,
  lookupRequestKeyHash,
  maskContact,
  normalizeLookupCode,
  normalizeLookupContact,
  type OtpSender,
} from "./order-lookup.js";
import {
  authenticateSupport,
  hashSupportCode,
  maskPassengerName,
  maskPnr,
  type SupportStaff,
} from "./support.js";
import type { SupportAuditAction } from "./store.js";
import {
  assertSessionSecretConfigured,
  sessionSecret,
  signedSessionCookieValue,
  verifiedSessionId,
} from "./session.js";
import {
  clientIp,
  FixedWindowRateLimiter,
  rateLimitConfigFromEnv,
  type RateLimitConfig,
} from "./rate-limit.js";
import {
  assertItineraryLinkConfigured,
  verifyItineraryToken,
} from "./itinerary.js";
import { assertPiiKeyConfigured } from "./pii.js";
import {
  AnalyticsCounters,
  analyticsRateLimitFromEnv,
  validateAnalyticsEvent,
} from "./analytics.js";
import type { ItineraryRecord } from "./store.js";
import { fakeProviderLatencyMsFromEnv } from "./perf.js";
import { resolveAirdataConfig, resolveProviderMode } from "./provider-mode.js";
import {
  AirdataDevSearchProvider,
  AirdataError,
  type AirdataSearchProvider,
  type AirdataSearchSnapshot,
} from "./airdata.js";

const QUOTE_TTL_MS = 15 * 60_000;
/** OTA-018: search-cache lifetime. A search older than this is stale:
 *  its offers must not be quoted — the client re-searches instead. */
const SEARCH_TTL_MS = 30 * 60_000;
const SCENARIOS: Scenario[] = ["success", "price-change", "lost-response", "lost-response-unresolved", "sold-out", "rejected", "partial-return-failed", "partial-return-unknown", "schedule-changed"];
/** OTA-021: cabins the search form may request (contracts CabinClass). */
const CABIN_CLASSES: CabinClass[] = ["ECONOMY", "PREMIUM_ECONOMY", "BUSINESS", "FIRST"];

function fail(res: Response, status: number, code: string, message: string, action = "NONE", retryable = false): void {
  // OTA-027: the error carries the request's traceId (same id as the
  // x-trace-id header and the access log), so support can locate the
  // failing request without any customer data.
  res.status(status).json({ code, message, traceId: traceIdOf(res), action, retryable });
}
const badRequest = (res: Response, message: string) => fail(res, 400, "VALIDATION_ERROR", message);

/**
 * Existing guest session from the signed cookie, or null (never creates
 * one). Unsigned/tampered cookies are not sessions (#110): POSTs get
 * CSRF_FAILED and GET session mints a fresh signed cookie.
 */
function existingSessionId(req: Request): string | null {
  const cookie = req.headers.cookie ?? "";
  const values = cookie.split(";").map((c) => c.trim())
    .filter((c) => c.startsWith("ota_session="))
    .map((c) => c.slice("ota_session=".length));
  // OTA-007: two different ota_session values (cookie tossing from a
  // sibling subdomain) is ambiguous — never adopt either one. POSTs
  // get CSRF_FAILED and GET /session mints a fresh cookie instead of
  // silently accepting a planted session (fixation).
  if (new Set(values).size > 1) return null;
  return verifiedSessionId(values[0]);
}

/**
 * OTA-007 origin control, second layer behind the CSRF token for
 * cookie-authenticated POSTs. Browsers always send Origin on POST:
 * when present it must name this host, and Sec-Fetch-Site must not
 * say cross-site. Requests without Origin (non-browser clients) pass
 * this layer and still need the token. Hostnames are compared
 * without the port because the web nginx forwards `Host $host`
 * (port stripped) while Origin keeps the public port — the token
 * remains the primary defence, this layer stops cross-site forms
 * and same-site subdomain posts before any handler runs.
 */
function originAllowed(req: Request): boolean {
  const fetchSite = req.header("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite === "cross-site") return false;
  const origin = req.header("origin");
  if (origin === undefined) return true;
  const host = req.header("host");
  if (!host) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const hostName = new URL(`http://${host}`).hostname.toLowerCase();
    return url.hostname.toLowerCase() === hostName;
  } catch {
    return false; // "null" (sandboxed/opaque origin) or malformed
  }
}

/**
 * CSRF token bound to the guest session: HMAC(sessionId) keyed by
 * SESSION_SECRET (see session.ts — production without the secret fails
 * fast at startup). Stateless: any API instance with the same secret
 * verifies the token.
 */
function csrfTokenFor(sessionId: string): string {
  return createHmac("sha256", sessionSecret()).update(`csrf:${sessionId}`).digest("base64url");
}

function csrfTokenValid(sessionId: string, presented: string | undefined): boolean {
  if (!presented) return false;
  const expected = Buffer.from(csrfTokenFor(sessionId));
  const actual = Buffer.from(presented);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sessionIdOf(req: Request, res: Response): string {
  const existing = existingSessionId(req);
  if (existing) return existing;
  const sessionId = randomUUID();
  // Secure only over HTTPS: the demo runs on plain HTTP (localhost/LAN),
  // where a Secure cookie would silently break the guest session.
  const isHttps = req.protocol === "https" || req.header("x-forwarded-proto") === "https";
  const secure =
    process.env.COOKIE_SECURE === "true" || (process.env.COOKIE_SECURE !== "false" && isHttps)
      ? "; Secure"
      : "";
  res.setHeader(
    "Set-Cookie",
    `ota_session=${signedSessionCookieValue(sessionId)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${30 * 24 * 3600}${secure}`,
  );
  return sessionId;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const UUID_RE_GLOBAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * OTA-054/055: shape-check one signed gateway result (IPN callback or
 * staff reconciliation query result — same canonical-v1 payload).
 * Returns null for every malformed body; callers answer one generic
 * rejection and write nothing. Ids exclude whitespace/control
 * characters so the signed canonical string (newline-joined,
 * payment-gateway.ts) stays unambiguous. Extra fields are ignored
 * (they are not part of the signed payload).
 */
function parseSignedPaymentResult(
  body: unknown,
): { signed: PaymentIpnSignedPayload; signature: string } | null {
  if (!isRecord(body)) return null;
  const { merchantId, paymentTransactionId, gatewayTransactionId,
    amountVnd, currency, status, signature } = body;
  const idLike = (v: unknown): v is string =>
    typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
  if (!idLike(merchantId) || !idLike(gatewayTransactionId) ||
      typeof paymentTransactionId !== "string" ||
      !UUID_RE_GLOBAL.test(paymentTransactionId) ||
      typeof amountVnd !== "number" || !Number.isSafeInteger(amountVnd) ||
      amountVnd <= 0 ||
      typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) ||
      (status !== "PAID" && status !== "FAILED") ||
      typeof signature !== "string") {
    return null;
  }
  return {
    signed: {
      merchantId, paymentTransactionId, gatewayTransactionId,
      amountVnd, currency, status,
    },
    signature,
  };
}
function validDateString(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
function todayInVietnam(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date());
}
/** OTA-033 (TC-13): whole years of age on a YYYY-MM-DD date. Turning
 *  2/12 exactly on departure day counts as the older band. */
function ageOn(dateOfBirth: string, onDate: string): number {
  const [by, bm, bd] = dateOfBirth.split("-").map(Number);
  const [oy, om, od] = onDate.split("-").map(Number);
  let age = oy - by;
  if (om < bm || (om === bm && od < bd)) age -= 1;
  return age;
}

/** OTA-018: a search whose cache expired must not be read or quoted.
 *  Wrong session still 404s first (store.getSearch), so this only fires
 *  for the owning session — expiry is never leaked across sessions. */
function checkSearchUsable(search: SearchRecord): void {
  if (new Date(search.expiresAt).getTime() <= Date.now()) throw errSearchExpired();
}

function quoteView(q: QuoteRecord): FlightQuote {
  return {
    quoteId: q.quoteId,
    status: q.status,
    totalPriceVnd: q.totalPriceVnd,
    ...(q.previousTotalPriceVnd !== null ? { previousTotalPriceVnd: q.previousTotalPriceVnd } : {}),
    serviceFeeVnd: q.serviceFeeVnd,
    expiresAt: q.expiresAt,
    offer: withOfferLegs(q.offer),
    passengers: q.passengers,
  };
}

/** OTA-043: schedule change is recorded on the order and/or its legs. */
function orderScheduleChanged(o: OrderRecord): boolean {
  return o.scheduleChangedAt !== null || o.legs.some((l) => l.scheduleChanged);
}
/** OTA-044: post-hold price mismatch flagged by the worker. */
function orderPriceMismatch(o: OrderRecord): boolean {
  return o.priceMismatchAt !== null;
}
/** OTA-043/044: PARTIAL, schedule-changed or price-mismatch orders
 *  must not be paid. */
function orderPaymentBlocked(o: OrderRecord): boolean {
  // OTA-056: a ticketed order must never be paid again (payBy null).
  return o.status === "PARTIAL" || o.status === "TICKETED" ||
    // #162: Airdata draft awaiting payment — our payment flow must
    // never charge it (real payment stays locked; pay-first flow is
    // the provider's, pending partner confirmation #3).
    o.status === "AWAITING_PAYMENT" ||
    // #171: provider QR already took the money — our gateway must
    // never collect again (store eligibility 409s the POST too).
    providerPaymentRecorded(o) ||
    orderScheduleChanged(o) || orderPriceMismatch(o);
}

/** #171: provider (Airdata QR) paymentStatus spellings that mean
 *  the money was already taken, whatever the order status. */
function providerPaymentRecorded(o: OrderRecord): boolean {
  return /^(PAID|PAID[_\s-]+(IN[_\s-]+)?FULL|FULLY[_\s-]+(PAID|SETTLED)|SUCCESS|SUCCESSFUL|PAYMENT[_\s-]+(SUCCESS(FUL)?|PAID|COMPLETED|COMPLETE|DONE|SETTLED|IN[_\s-]+FULL)|COMPLETED|COMPLETE|DONE|SETTLED)$/.test(
    (o.providerPaymentStatus ?? "").trim().toUpperCase());
}

/** #171 QA #315/#316: the pay-by deadline a view may show. Our own
 *  payment flow stays blocked for an AWAITING_PAYMENT draft
 *  (paymentBlocked above), but the provider QR deadline the worker
 *  stored in pay_by (draft timeHold) is a different fact — masking
 *  it left the web QR panel permanently at "no deadline issued"
 *  and the QR visible past the provider deadline. The support
 *  console keeps the old rule (awaiting deadline always, other
 *  statuses unless payment is blocked) so cases sort by urgency.
 *  Customer/lookup views only show a deadline while paying is
 *  actually the next step: an unpaid AWAITING_PAYMENT draft with
 *  no price-mismatch/schedule-change, or an unpaid HELD order that
 *  is not blocked. A recorded provider payment (PAID-like, held
 *  or not) and every other status (EXPIRED/REJECTED/UNKNOWN/
 *  SUPPORT_REVIEW/DRAFT/PENDING/PARTIAL/TICKETED — the worker
 *  expire/reject paths leave stored pay_by behind) mask it, so
 *  neither the order nor a leg prints "hạn thanh toán" for an
 *  order that must not be paid (again). */
/** #335: money already recorded (gateway confirmation stage past
 *  awaiting-payment, not ticketed) — paying again is never the
 *  next step, whatever channel collected it. */
function confirmationPaymentRecorded(
  confirmation?: OrderConfirmationSummary,
): boolean {
  const stage = confirmation?.stage;
  return Boolean(stage && stage !== "awaiting-payment" &&
    stage !== "ticketed");
}

function payByDeadlineVisible(
  o: OrderRecord, support = false,
  confirmation?: OrderConfirmationSummary,
): boolean {
  if (support) {
    return o.status === "AWAITING_PAYMENT" || !orderPaymentBlocked(o);
  }
  if (providerPaymentRecorded(o)) return false;
  // #335: gateway-recorded money masks the deadline too — an
  // AWAITING_PAYMENT order paid through our gateway must not keep
  // printing "hạn thanh toán" (order or leg).
  if (confirmationPaymentRecorded(confirmation)) return false;
  if (o.status === "AWAITING_PAYMENT") {
    return !(orderPriceMismatch(o) || orderScheduleChanged(o));
  }
  return o.status === "HELD" && !orderPaymentBlocked(o);
}

function payByView(
  o: OrderRecord, support = false,
  confirmation?: OrderConfirmationSummary,
): string | null {
  return payByDeadlineVisible(o, support, confirmation)
    ? (o.payBy ?? o.holdUntil) : null;
}

/** OTA-RT-01: legs with the RT fields guaranteed (legacy records
 *  mutated/stored before the fields existed read nulls). #171: a
 *  leg's payBy follows the same visibility gate as the order-level
 *  deadline — a HELD leg keeps its stored pay_by in order_pnrs after
 *  the order turns TICKETED / price-mismatch / PARTIAL (the worker
 *  only clears orders.pay_by), and showing "hạn thanh toán" per leg
 *  then invites paying an order that must not be paid again. */
/** #369/#373: a recorded refund (either channel) ends the hold
 *  story — printing a "hạn giữ" (per-leg or order-level) next to
 *  the refund notice invites relying on a refunded order to fly.
 *  Unrefunded orders keep it (provider-paid HELD awaiting ticketing
 *  still shows the deadline, exactly like the held banner). */
function refundRecorded(confirmation?: OrderConfirmationSummary): boolean {
  return confirmation?.stage === "refunded" ||
    confirmation?.stage === "refund-processing";
}

function orderLegsView(
  o: OrderRecord, confirmation?: OrderConfirmationSummary,
): OrderLeg[] {
  const deadlineVisible = payByDeadlineVisible(o, false, confirmation);
  return o.legs.map((l) => ({
    ...l,
    holdCode: l.holdCode ?? null,
    totalPriceVnd: l.totalPriceVnd ?? null,
    holdUntil: refundRecorded(confirmation) ? null : (l.holdUntil ?? null),
    payBy: deadlineVisible ? (l.payBy ?? null) : null,
  }));
}

/**
 * OTA-RT-01 (#160): fake retrieve comparison, built from the stored
 * order/legs/offer/passengers once a retrieve has been applied.
 * This is a product-side comparison snapshot, NOT a live provider
 * read — real round-trip Retrieve UAT stays open in #98.
 */
function retrieveComparisonView(
  o: OrderRecord, confirmation?: OrderConfirmationSummary,
): RetrieveComparison | null {
  if (!o.lastRetrievedAt) return null;
  const legs = orderLegsView(o, confirmation);
  const offerLegs = offerLegsOf(o.offer);
  return {
    orderCode: o.orderCode,
    status: o.status,
    matched:
      legs.length > 0 &&
      legs.every((l) => l.status === "HELD" || l.status === "AWAITING_PAYMENT") &&
      o.bookedTotalPriceVnd !== null &&
      o.bookedTotalPriceVnd === o.totalPriceVnd,
    checkedAt: o.lastRetrievedAt,
    retrieveVersion: o.retrieveVersion,
    totalPriceVnd: o.totalPriceVnd,
    serviceFeeVnd: o.serviceFeeVnd,
    bookedTotalPriceVnd: o.bookedTotalPriceVnd,
    legs: legs.map((leg) => ({
      direction: leg.direction,
      status: leg.status,
      pnr: leg.pnr,
      holdCode: leg.holdCode,
      totalPriceVnd: leg.totalPriceVnd,
      departureAt: leg.departureAt,
      segments: (offerLegs.find((l) => l.direction === leg.direction)?.segments ?? [])
        .map((seg) => ({
          flightNumber: seg.flightNumber,
          origin: seg.origin,
          destination: seg.destination,
          departureAt: seg.departureAt,
          arrivalAt: seg.arrivalAt,
        })),
    })),
    passengers: o.passengers.map((p, i) => ({
      passengerIndex: i,
      type: p.type,
      firstName: p.firstName,
      lastName: p.lastName,
      directions: legs.map((l) => l.direction),
    })),
  };
}

/** #171: QR payment instructions are exposed ONLY while paying the
 *  provider QR is actually the next step: AWAITING_PAYMENT, no
 *  PAID-like provider payment recorded yet (still awaiting hold
 *  confirmation — a second scan would double-pay), no
 *  price-mismatch/schedule-change (the QR amount is stale), and
 *  the known pay-by deadline not yet passed (the web panel already
 *  hides the QR then; the API must not keep handing out a scannable
 *  QR for a dead hold). Same gate for the owning-session view and
 *  the read-only lookup view; mirrors payByDeadlineVisible. */
function providerPaymentInstructionsView(
  o: OrderRecord, confirmation?: OrderConfirmationSummary,
): ProviderPaymentInstructions | null {
  if (o.status !== "AWAITING_PAYMENT") return null;
  if (providerPaymentRecorded(o)) return null;
  // #335: gateway already recorded the money — handing out the
  // provider QR/bank details would invite a second payment.
  if (confirmationPaymentRecorded(confirmation)) return null;
  if (orderPriceMismatch(o) || orderScheduleChanged(o)) return null;
  const deadline = o.payBy ?? o.holdUntil;
  if (deadline) {
    const deadlineMs = Date.parse(deadline);
    if (!Number.isNaN(deadlineMs) && deadlineMs <= Date.now()) return null;
  }
  return o.providerPaymentInstructions ?? null;
}

function orderView(o: OrderRecord, confirmation: OrderConfirmationSummary): Order {
  const scheduleChanged = orderScheduleChanged(o);
  const priceMismatch = orderPriceMismatch(o);
  const paymentBlocked = orderPaymentBlocked(o);
  const { nextStep, actions } = orderPresentation(o.status, { scheduleChanged, priceMismatch, providerPaid: providerPaid(o), providerPaymentRecorded: providerPaymentRecorded(o), confirmationStage: confirmation.stage, agencyRefundedTotalVnd: confirmation.agencyRefundedTotalVnd });
  return {
    orderId: o.orderId,
    orderCode: o.orderCode,
    status: o.status,
    totalPriceVnd: o.totalPriceVnd,
    serviceFeeVnd: o.serviceFeeVnd,
    holdCode: o.holdCode,
    holdUntil: refundRecorded(confirmation) ? null : o.holdUntil,
    // OTA-043/#171: payByView owns the deadline rule (blocked =
    // null, except the provider QR deadline while awaiting).
    payBy: payByView(o, false, confirmation),
    // OTA-030: provider confirmation (null until the worker books).
    pnr: o.pnr,
    providerBookingCode: o.providerBookingCode ?? null,
    providerPaymentStatus: o.providerPaymentStatus ?? null,
    providerPaymentInstructions: providerPaymentInstructionsView(o, confirmation),
    bookedTotalPriceVnd: o.bookedTotalPriceVnd,
    priceDeltaVnd: o.priceDeltaVnd,
    // OTA-031: versioned sync state — 0 / null means never synced from
    // the provider, so what you see is only what we stored at book time.
    retrieveVersion: o.retrieveVersion,
    lastRetrievedAt: o.lastRetrievedAt,
    // OTA-032: payment-lock deadline + support hand-off.
    paymentLockExpiresAt: o.paymentLockExpiresAt,
    supportEscalatedAt: o.supportEscalatedAt,
    // OTA-043: per-direction state + payment block.
    legs: orderLegsView(o, confirmation),
    paymentBlocked,
    scheduleChanged,
    priceMismatch,
    confirmation,
    // OTA-RT-01: null until a retrieve has been applied.
    retrieveComparison: retrieveComparisonView(o, confirmation),
    passengers: o.passengers,
    contact: o.contact,
    offer: withOfferLegs(o.offer),
    scenario: o.scenario,
    createdAt: o.createdAt,
    nextStep,
    actions,
  };
}

/**
 * OTA-058 (#59): minimised payment status for customer reads
 * (payment-status endpoint + OTP lookup view). Only status/amount/
 * currency/expiry/result time — never the redirect URL, the gateway
 * reference or the transaction id. An OPEN transaction past its
 * expiry reads as EXPIRED, derived here; the stored row is left
 * untouched (the next create/reuse POST sweeps it, OTA-053).
 */
function paymentStatusSummary(
  tx: PaymentTransactionRecord | null, nowMs: number,
): PaymentStatusSummary | null {
  if (!tx) return null;
  const status = tx.status === "OPEN" && new Date(tx.expiresAt).getTime() <= nowMs
    ? "EXPIRED"
    : tx.status;
  return {
    status,
    amountVnd: tx.amountVnd,
    currency: tx.currency,
    expiresAt: tx.expiresAt,
    resultAt: tx.resultAt,
  };
}

/**
 * OTA-059 (#60): derive the customer confirmation stage on the
 * SERVER from recorded facts only (order status, latest payment
 * transaction, recorded refund total, latest ticketing attempt) —
 * never from a client parameter. Precedence: a recorded refund
 * outranks ticketing/payment (money is on its way back, support
 * owns it); ticketed outranks a stale PAID; ISSUING/UNKNOWN reads
 * as ticketing in progress, never as ticketed; a FAILED attempt
 * with PAID money reads payment-received (support re-issues, the
 * customer must not pay again). Documents pass through only when
 * a ticket was actually issued — the store already withholds them
 * otherwise, and this re-check keeps a partial set from ever
 * reaching the customer. #423: that fact survives a later recorded
 * refund (stage refund-processing/refunded outranks ticketed), so
 * the masked documents stay available for reference; the FE words
 * them as not-to-fly, never as a usable ticket.
 */
async function confirmationFor(
  store: Store, o: OrderRecord,
): Promise<OrderConfirmationSummary> {
  const [tx, state, supportCase] = await Promise.all([
    store.latestPaymentTransaction(o.orderId),
    store.orderConfirmationState(o.orderId),
    // #349: a manual agency refund recorded by support is the only
    // refund fact for provider-QR money (no gateway transaction) —
    // the customer confirmation must show it, not "payment received"
    // forever. Only read notes when provider money was recorded.
    providerPaymentRecorded(o)
      ? store.getSupportCase(o.orderId)
      : Promise.resolve(null),
  ]);
  const agencyRefundedTotalVnd = supportCase
    ? agencyRefundSummary(
        supportCase.notes, o.bookedTotalPriceVnd ?? o.totalPriceVnd,
      ).recordedRefundedVnd
    : 0;
  return confirmationSummary(
    o, tx, state, Date.now(), agencyRefundedTotalVnd);
}

/** #171: provider (Airdata QR) already took the money. */
function providerPaid(o: OrderRecord): boolean {
  // #171: whitespace-only PNR is not a confirmed hold.
  return o.status === "HELD" && Boolean(o.pnr?.trim()) &&
    providerPaymentRecorded(o);
}

function confirmationSummary(
  o: OrderRecord,
  tx: PaymentTransactionRecord | null,
  state: OrderConfirmationState,
  nowMs: number,
  agencyRefundedTotalVnd = 0,
): OrderConfirmationSummary {
  const payment = paymentStatusSummary(tx, nowMs);
  const ticketingStatus =
    state.ticketingStatus === null ? "not-started"
    : state.ticketingStatus === "ISSUING" ? "processing"
    : state.ticketingStatus === "UNKNOWN" ? "unknown"
    : state.ticketingStatus === "TICKETED" ? "ticketed"
    : "failed";
  const ticketed = o.status === "TICKETED" || ticketingStatus === "ticketed";
  const refundedTotalVnd = state.refundedTotalVnd + agencyRefundedTotalVnd;
  // #349: agency-held sum mirrors the support derivation — the
  // provider-confirmed total. A recorded agency refund covering it
  // is a full refund even though no gateway refund row exists.
  const agencyHeldVnd = o.bookedTotalPriceVnd ?? o.totalPriceVnd;
  let stage: OrderConfirmationStage;
  if (refundedTotalVnd > 0 &&
      (payment?.status === "REFUNDED" ||
        (payment !== null && state.refundedTotalVnd >= payment.amountVnd) ||
        (agencyRefundedTotalVnd > 0 &&
          agencyRefundedTotalVnd >= agencyHeldVnd))) {
    stage = "refunded";
  } else if (refundedTotalVnd > 0) {
    stage = "refund-processing";
  } else if (ticketed) {
    stage = "ticketed";
  } else if (ticketingStatus === "processing" || ticketingStatus === "unknown") {
    stage = "ticketing";
  } else if (payment?.status === "PAID" ||
      // #171 QA #318: Airdata QR — recorded provider paymentStatus
      // is the fact, never read as unpaid. While the order is still
      // AWAITING_PAYMENT / HELD (PNR or not) that is payment
      // received awaiting hold/ticketing confirmation, with no
      // gateway transaction of ours.
      (providerPaymentRecorded(o) &&
        (o.status === "AWAITING_PAYMENT" || o.status === "HELD"))) {
    stage = "payment-received";
  } else if (payment?.status === "LATE_PAID" ||
      // #171 QA #318: recorded provider payment on any other
      // non-ticketed status (UNKNOWN/EXPIRED/REJECTED/…) is money
      // support must reconcile before ticketing or a manual agency
      // refund — never "awaiting-payment" / "chưa ghi nhận".
      providerPaymentRecorded(o)) {
    stage = "late-payment-support";
  } else {
    stage = "awaiting-payment";
  }
  return {
    stage,
    payment,
    refundedTotalVnd,
    agencyRefundedTotalVnd,
    ticketingStatus,
    documents: ticketed ? state.documents : [],
  };
}

/** OTA-040: what a lookup grant may see — no DOB, masked contact, no
 *  write actions. The owning session still gets the full orderView.
 *  OTA-058: paymentStatus is the read-only summary (or null); the
 *  caller fetches the latest transaction after the grant check. */
function lookupOrderView(
  o: OrderRecord, confirmation: OrderConfirmationSummary,
): OrderLookupOrderView {
  const scheduleChanged = orderScheduleChanged(o);
  const priceMismatch = orderPriceMismatch(o);
  const paymentBlocked = orderPaymentBlocked(o);
  const { nextStep } = orderPresentation(o.status, { scheduleChanged, priceMismatch, providerPaid: providerPaid(o), providerPaymentRecorded: providerPaymentRecorded(o), confirmationStage: confirmation.stage, agencyRefundedTotalVnd: confirmation.agencyRefundedTotalVnd });
  return {
    orderCode: o.orderCode,
    status: o.status,
    totalPriceVnd: o.totalPriceVnd,
    serviceFeeVnd: o.serviceFeeVnd,
    bookedTotalPriceVnd: o.bookedTotalPriceVnd,
    holdUntil: refundRecorded(confirmation) ? null : o.holdUntil,
    payBy: payByView(o, false, confirmation),
    pnr: o.pnr,
    providerPaymentStatus: o.providerPaymentStatus ?? null,
    providerPaymentInstructions: providerPaymentInstructionsView(o, confirmation),
    passengers: o.passengers.map((p) => ({
      type: p.type, firstName: p.firstName, lastName: p.lastName,
    })),
    contactMasked: maskContact(o.contact),
    offer: withOfferLegs(o.offer),
    createdAt: o.createdAt,
    // OTA-043: leg state, but no per-leg PNR in the lookup view.
    legs: o.legs.map((l) => ({
      direction: l.direction,
      status: l.status,
      passengerCount: l.passengerCount,
      departureAt: l.departureAt,
      previousDepartureAt: l.previousDepartureAt,
      scheduleChanged: l.scheduleChanged,
    })),
    paymentBlocked,
    scheduleChanged,
    priceMismatch,
    paymentStatus: confirmation.payment,
    confirmation,
    nextStep,
    actions: [],
  };
}

/**
 * OTA-057 (#58): what a signed itinerary link may see — the ticket
 * itself, minimised like the support view (masked passenger names,
 * masked PNR, documents ***last4, no DOB, no contact, no full
 * document number — the full number was never stored, OTA-056).
 * Brand/support wording comes from SystemConfig, never hard-coded.
 * The return leg's route is the outbound route reversed; its
 * flight number/arrival are not on the order snapshot, so they
 * are null rather than fabricated from the outbound offer.
 */
function itineraryView(
  record: ItineraryRecord,
  brand: { brandName: string; supportChannelLabel: string },
  linkExpiresAt: string,
  agencyRefundedTotalVnd = 0,
  gatewayRefundedTotalVnd = 0,
  gatewayRefundFullyRecorded = false,
) {
  const o = record.order;
  // #353: same agency-held sum as the confirmation (#349).
  const agencyHeldVnd = o.bookedTotalPriceVnd ?? o.totalPriceVnd;
  const agencyRefundFullyRecorded =
    agencyRefundedTotalVnd > 0 && agencyRefundedTotalVnd >= agencyHeldVnd;
  return {
    orderCodeMasked:
      o.orderCode.length <= 5
        ? "***"
        : `${o.orderCode.slice(0, 3)}•••${o.orderCode.slice(-2)}`,
    status: o.status,
    brandName: brand.brandName,
    supportChannelLabel: brand.supportChannelLabel,
    totalPriceVnd: o.totalPriceVnd,
    currency: "VND",
    linkExpiresAt,
    // #347: ticket paid through the provider QR — the money sits
    // with the airline/agency, so cancel/refund is the manual
    // agency flow (mirrors the web notice in #341 and the
    // TICKET_ISSUED email in #345, whose link lands here).
    // Gateway-recorded money alone never claims the agency
    // holds it; no amount/timeline is promised either way.
    // #351: once a manual agency refund covering the agency-held
    // sum is recorded (#349), the notice must not keep inviting
    // the traveller to request cancel/refund again. A partial
    // recorded refund keeps it: the remainder is still manual.
    cancelRefundNotice: providerPaymentRecorded(o) &&
        !agencyRefundFullyRecorded
      ? "Khoản đã trả cho đơn này đang do hãng/agency giữ. " +
        "Nếu cần hủy/hoàn, việc xử lý thực hiện thủ công qua " +
        "agency theo điều kiện gói cước — không tự động trên " +
        "trang và không cam kết trước số tiền/thời gian hoàn. " +
        `Vui lòng liên hệ ${brand.supportChannelLabel} kèm mã đơn.`
      : null,
    // #353: a recorded manual agency refund must be visible on the
    // itinerary itself — after #351 the cancel/refund notice above
    // disappears once the refund is full, and without this the old
    // email link would read as a still-usable ticket with no refund
    // fact at all. Partial keeps the remainder manual; full warns
    // not to rely on this itinerary for travel. evidenceRef (staff
    // evidence) never enters this payload.
    // #411: partial must also warn not to rely on this itinerary
    // for travel until support confirms (mirrors the TICKET_ISSUED
    // email #405 and API nextStep #409), and full says a new trip
    // may be booked (mirrors #395/#397) instead of leaving the old
    // link reading as a dead end. #427: partial also keeps the
    // do-not-rebook guard the gateway branch below (#425), the web
    // banner (#363) and the confirmation panel (#421) already
    // carry — the remainder is still being handled manually.
    agencyRefundedTotalVnd,
    agencyRefundNotice: agencyRefundedTotalVnd > 0
      ? agencyRefundFullyRecorded
        ? "Agency đã ghi nhận hoàn thủ công đủ " +
          `${agencyRefundedTotalVnd.toLocaleString("vi-VN")} VND ` +
          "cho đơn này. Vui lòng không dựa vào hành trình này để " +
          "làm thủ tục bay; nếu vẫn cần đi, bạn có thể đặt chuyến " +
          "mới. Nếu cần hỗ trợ thêm, liên hệ " +
          `${brand.supportChannelLabel} kèm mã đơn.`
        : "Agency đã ghi nhận hoàn thủ công " +
          `${agencyRefundedTotalVnd.toLocaleString("vi-VN")} VND ` +
          "cho đơn này; phần còn lại (nếu có) vẫn xử lý thủ công " +
          "qua agency theo điều kiện gói cước, không cam kết trước " +
          "số tiền/thời gian hoàn. Vui lòng chưa dựa vào hành trình " +
          "này để làm thủ tục bay và chưa đặt lại tới khi bộ phận " +
          "hỗ trợ xác nhận; liên hệ " +
          `${brand.supportChannelLabel} kèm mã đơn.`
      : null,
    // #425: the same recorded-refund fact on the gateway rail
    // (`payment_refunds`) — a ticketed gateway order refunded
    // after issuance left this signed link printing masked
    // PNR/documents with no refund fact at all (email #383/#405
    // and web #413/#423 already follow it). Agency notice wins
    // when both rails somehow carry a refund (mirrors #383);
    // wording stays on the gateway/bank rail and recorded is
    // not proof the money reached the bank — no timing promise.
    gatewayRefundedTotalVnd,
    gatewayRefundNotice: gatewayRefundedTotalVnd > 0 &&
        agencyRefundedTotalVnd === 0
      ? gatewayRefundFullyRecorded
        ? "Toàn bộ số tiền thanh toán qua cổng thanh toán " +
          `(${gatewayRefundedTotalVnd.toLocaleString("vi-VN")} VND) ` +
          "đã được ghi nhận hoàn đủ cho đơn này. Thời điểm tiền " +
          "về tài khoản phụ thuộc ngân hàng/cổng thanh toán xử " +
          "lý. Vui lòng không dựa vào hành trình này để làm thủ " +
          "tục bay; nếu vẫn cần đi, bạn có thể đặt chuyến mới. " +
          "Nếu cần hỗ trợ thêm, liên hệ " +
          `${brand.supportChannelLabel} kèm mã đơn.`
        : "Một phần tiền thanh toán qua cổng thanh toán " +
          `(${gatewayRefundedTotalVnd.toLocaleString("vi-VN")} VND) ` +
          "đã được ghi nhận hoàn cho đơn này; phần còn lại bộ " +
          "phận hỗ trợ đang xử lý, không cam kết trước số " +
          "tiền/thời gian hoàn. Thời điểm tiền về tài khoản phụ " +
          "thuộc ngân hàng/cổng thanh toán xử lý. Vui lòng chưa " +
          "dựa vào hành trình này để làm thủ tục bay tới khi bộ " +
          "phận hỗ trợ xác nhận và chưa đặt lại; liên hệ " +
          `${brand.supportChannelLabel} kèm mã đơn.`
      : null,
    passengers: o.passengers.map((p) => ({
      type: p.type,
      nameMasked: maskPassengerName(p.firstName, p.lastName),
    })),
    legs: o.legs.map((leg) => ({
      direction: leg.direction,
      origin: leg.direction === "return" ? o.offer.destination : o.offer.origin,
      destination:
        leg.direction === "return" ? o.offer.origin : o.offer.destination,
      departureAt: leg.departureAt,
      arrivalAt: leg.direction === "outbound" ? o.offer.arrivalAt : null,
      airlineCode: leg.direction === "outbound" ? o.offer.airlineCode : null,
      airlineName: leg.direction === "outbound" ? o.offer.airlineName : null,
      flightNumber: leg.direction === "outbound" ? o.offer.flightNumber : null,
      cabinClass: o.offer.cabinClass,
      passengerCount: leg.passengerCount,
      pnrMasked: maskPnr(leg.pnr),
      documents: record.documents
        .filter((d) => d.direction === leg.direction)
        .map((d) => ({
          passengerIndex: d.passengerIndex,
          documentMasked: d.documentMasked,
          status: d.status,
        })),
    })),
  };
}

/** OTA-042: every order status support may filter by (contracts). */
const ORDER_STATUSES: OrderStatus[] = [
  "DRAFT", "PENDING", "HELD", "UNKNOWN", "REJECTED", "SUPPORT_REVIEW", "EXPIRED", "PARTIAL",
  "TICKETED", "AWAITING_PAYMENT",
];
const SUPPORT_SEARCH_LIMIT = 50;
const SUPPORT_NOTE_MAX_CHARS = 2000;

/**
 * OTA-042: what staff may see — masked PNR/contact/passenger names, no
 * date of birth, and an action list that NEVER contains "book":
 * support can claim/note/sync/release a case, never re-book it.
 *
 * OTA-060: the view also carries the server-derived operations state
 * (queues, discrepancy reasons, collected/refunded amounts, ticketing
 * state, masked documents). Actions grow only while the matching
 * fake mode is enabled AND the store derivation found an eligible
 * candidate — record-refund (fake gateway), issue-ticket /
 * reconcile-ticketing (TICKETING_MODE=fake); with a mode off the
 * action is absent and its endpoint stays 404. The transaction /
 * attempt id is included ONLY alongside its action: it is the handle
 * the authenticated, assignee-scoped write requires, and on its own
 * it authorises nothing (every write re-checks staff scope in the
 * store). Gateway references, redirect URLs, raw refund evidence and
 * full PNR/document numbers never enter this view.
 */
/** #171: one recorded manual agency refund, parsed from the exact
 *  structured note the agency-refunds endpoint writes. Staff could
 *  type the same shape by hand, but that is the same trust level as
 *  recording a false outcome through the endpoint itself. */
interface AgencyRefundRecord {
  outcome: AgencyRefundOutcome;
  amountVnd: number;
  evidenceRef: string;
  createdAt: string;
}
// #357: same 15-digit amount cap as the store.ts derivation parser
// and its SQL mirror (#356) — a hand-typed 16-digit amount is still
// a safe integer, so without the cap this parser counted it as a
// full refund (customer confirmation "refunded", action dropped)
// while the support derivation/queue ignored it. Recorded amounts
// are capped at the agency-held sum, far below this bound.
const AGENCY_REFUND_NOTE_RE =
  /^\[agency-refund\] outcome=(REQUESTED|APPROVED|REFUNDED|REJECTED) amountVnd=([0-9]{1,15}) evidenceRef=([A-Za-z0-9][A-Za-z0-9._:/-]{0,127})$/;
function agencyRefundRecords(
  notes: { body: string; createdAt: string }[],
): AgencyRefundRecord[] {
  const records: AgencyRefundRecord[] = [];
  for (const note of notes) {
    const m = AGENCY_REFUND_NOTE_RE.exec(note.body.trim());
    if (!m) continue;
    const amountVnd = Number(m[2]);
    if (!Number.isSafeInteger(amountVnd) || amountVnd <= 0) continue;
    records.push({
      outcome: m[1] as AgencyRefundOutcome, amountVnd,
      evidenceRef: m[3], createdAt: note.createdAt,
    });
  }
  return records;
}
function agencyRefundSummary(
  notes: { body: string; createdAt: string }[], agencyHeldVnd: number,
) {
  const records = agencyRefundRecords(notes);
  const recordedRefundedVnd = records
    .filter((r) => r.outcome === "REFUNDED")
    .reduce((sum, r) => sum + r.amountVnd, 0);
  const latest = records.at(-1);
  return {
    recordedRefundedVnd,
    remainingVnd: Math.max(0, agencyHeldVnd - recordedRefundedVnd),
    latestOutcome: latest?.outcome ?? null,
    latestAmountVnd: latest?.amountVnd ?? null,
    latestAt: latest?.createdAt ?? null,
  };
}

function supportOrderView(
  o: OrderRecord,
  assignee: string | null,
  derived: DerivedSupportOperations,
  modes: { paymentGatewayEnabled: boolean; ticketingEnabled: boolean },
  notes?: { body: string; createdAt: string }[],
) {
  const actions: SupportAction[] = ["claim", "note", "sync", "release"];
  const operations: SupportOperations = {
    queues: derived.queues,
    discrepancyReasons: derived.discrepancyReasons,
    payment: {
      state: derived.paymentState,
      paidAmountVnd: derived.paidAmountVnd,
      providerPaidAmountVnd: derived.providerPaidAmountVnd,
      refundedTotalVnd: derived.refundedTotalVnd,
      refundableVnd: derived.refundableVnd,
      resultAt: derived.resultAt,
    },
    ticketing: {
      state: derived.ticketingState,
      documents: derived.documents,
    },
  };
  // #171: agency-held money has no gateway refund; staff record the
  // manual agency outcome instead (evidence only, no money moves).
  // Detail view (notes present) also carries the recorded summary
  // and drops the action once REFUNDED records cover the held sum.
  if (derived.providerPaidAmountVnd > 0) {
    if (notes) {
      operations.payment.agencyRefund = agencyRefundSummary(
        notes, derived.providerPaidAmountVnd);
      if (operations.payment.agencyRefund.remainingVnd > 0) {
        actions.push("record-agency-refund");
      }
    } else {
      actions.push("record-agency-refund");
    }
  }
  if (modes.paymentGatewayEnabled && derived.refundTransactionId) {
    actions.push("record-refund");
    operations.payment.paymentTransactionId = derived.refundTransactionId;
  }
  if (modes.ticketingEnabled && derived.ticketingTransactionId) {
    actions.push("issue-ticket");
    operations.ticketing.paymentTransactionId =
      derived.ticketingTransactionId;
  }
  if (modes.ticketingEnabled && derived.reconcileAttemptId) {
    actions.push("reconcile-ticketing");
    operations.ticketing.attemptId = derived.reconcileAttemptId;
  }
  return {
    orderId: o.orderId,
    orderCode: o.orderCode,
    status: o.status,
    route: { origin: o.offer.origin, destination: o.offer.destination },
    departureDate: o.offer.departureAt ? o.offer.departureAt.slice(0, 10) : null,
    totalPriceVnd: o.totalPriceVnd,
    bookedTotalPriceVnd: o.bookedTotalPriceVnd,
    // #371: a fully recorded refund (either channel, #355
    // derivation) ends the hold/pay story for support too — the
    // stale deadline must not sort the case first, badge it
    // overdue, or print in detail/timeline as if staff still had
    // to hold/collect. Partial refunds keep the deadline: the
    // remainder is still held and still needs handling.
    holdUntil: derived.paymentState === "refunded" ? null : o.holdUntil,
    // OTA-047: the console sorts cases by deadline and shows the last
    // provider check, so the masked view carries both (#171: the
    // awaiting provider deadline included, see payByView).
    payBy: derived.paymentState === "refunded"
      ? null : payByView(o, true),
    lastRetrievedAt: o.lastRetrievedAt,
    pnrMasked: maskPnr(o.pnr),
    contactMasked: maskContact(o.contact),
    passengers: o.passengers.map((p) => ({
      type: p.type,
      nameMasked: maskPassengerName(p.firstName, p.lastName),
    })),
    // OTA-043: masked per-leg PNRs so support can see which direction
    // is held/refused without a usable booking code.
    legs: o.legs.map((l) => ({
      direction: l.direction,
      status: l.status,
      pnrMasked: maskPnr(l.pnr),
      passengerCount: l.passengerCount,
      departureAt: l.departureAt,
      previousDepartureAt: l.previousDepartureAt,
      scheduleChanged: l.scheduleChanged,
      reason: l.reason,
    })),
    paymentBlocked: orderPaymentBlocked(o),
    scheduleChanged: orderScheduleChanged(o),
    priceMismatch: orderPriceMismatch(o),
    priceDeltaVnd: o.priceDeltaVnd,
    assignee,
    createdAt: o.createdAt,
    supportEscalatedAt: o.supportEscalatedAt,
    operations,
    actions,
  };
}

export function createApp(
  store: Store = new InMemoryStore(),
  sampleSink: SampleSink = createSampleSink(),
  options: {
    otpSender?: OtpSender;
    paymentCapability?: PaymentCapability;
    /** OTA-053: injectable for tests; default reads PAYMENT_GATEWAY_MODE. */
    paymentGatewayMode?: PaymentGatewayMode;
    /** OTA-054: injectable for tests; default reads
     *  PAYMENT_GATEWAY_MERCHANT_ID / PAYMENT_GATEWAY_SECRET (plus the
     *  OTA-064 PAYMENT_GATEWAY_SECRET_PREVIOUS rotation window).
     *  Required (fail-fast) whenever the fake gateway is enabled. */
    paymentGatewayIpn?: PaymentGatewayIpnConfig;
    /** OTA-064: injectable for tests; default reads
     *  PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS (only "false" stops new
     *  transactions; IPN/reconciliation/status keep working). */
    paymentGatewayAcceptNewPayments?: boolean;
    /** OTA-056: injectable for tests; default reads TICKETING_MODE. */
    ticketingMode?: TicketingMode;
    /** OTA-056: injectable fake provider for tests (scenarios). */
    ticketingProvider?: TicketingProvider;
    rateLimit?: Partial<RateLimitConfig>;
    /** OTA-070: injectable for tests; default reads
     *  ANALYTICS_RATE_LIMIT_PER_MIN (per-IP funnel-event cap). */
    analyticsRateLimitPerMin?: number;
    /** #162: injectable Airdata search provider for tests (mock
     *  fetch); default builds the real dev client from env when
     *  PROVIDER_MODE=airdata-dev. */
    airdataSearchProvider?: AirdataSearchProvider;
  } = {},
): Express {
  // OTA-006: only the FakeFlightProvider exists; an unsupported
  // PROVIDER_MODE or production+fake without the explicit demo
  // opt-in fails fast at startup, before serving anything.
  const providerMode = resolveProviderMode();
  // #162: real Airdata dev search client (only in airdata-dev mode;
  // resolveProviderMode already validated key + dev host).
  const airdataSearchProvider: AirdataSearchProvider | null =
    providerMode === "airdata-dev"
      ? options.airdataSearchProvider ??
        new AirdataDevSearchProvider(resolveAirdataConfig())
      : null;
  // OTA-053: fake payment gateway is opt-in only and refused in
  // production — fail fast at startup, before serving anything.
  const paymentGatewayMode = resolvePaymentGatewayMode(options.paymentGatewayMode);
  // OTA-054: fake mode without merchant id + IPN secret fails fast —
  // an IPN endpoint that cannot verify signatures must never serve.
  const paymentGatewayIpn = resolvePaymentGatewayIpnConfig(
    paymentGatewayMode, options.paymentGatewayIpn,
  );
  // OTA-064: accepting NEW transactions is a separate switch from the
  // gateway mode — off means 503 on create/reuse only, while IPN,
  // reconciliation, refunds and status reads for existing
  // transactions keep working (see docs/environment-gateway-config.md).
  const paymentGatewayAcceptNewPayments =
    resolvePaymentGatewayAcceptNewPayments(options.paymentGatewayAcceptNewPayments);
  // OTA-064: signature verification accepts the current secret and,
  // during rotation, the previous one. Callers only ever see the
  // boolean — which secret matched is never logged or returned.
  const verifyGatewaySignature = (
    signed: PaymentIpnSignedPayload, signature: string,
  ): boolean => paymentGatewayIpn !== null && verifyPaymentIpnSignatureAny(
    signed, signature,
    paymentGatewayIpn.previousSecret
      ? [paymentGatewayIpn.secret, paymentGatewayIpn.previousSecret]
      : [paymentGatewayIpn.secret],
  );
  // OTA-056: fake ticketing is opt-in only and refused in
  // production — fail fast at startup, before serving anything.
  const ticketingMode = resolveTicketingMode(options.ticketingMode);
  const ticketingProvider: TicketingProvider =
    options.ticketingProvider ?? new FakeTicketingProvider();
  // #110: production without SESSION_SECRET must not start.
  assertSessionSecretConfigured();
  // OTA-057: production without an itinerary-link secret (or with
  // a malformed link TTL/base URL) must not start either — the
  // worker asserts the same before minting links at send time.
  assertItineraryLinkConfigured();
  // OTA-068: production without PII_ENCRYPTION_KEY must not start —
  // customer PII would be encrypted with the public dev fallback key.
  assertPiiKeyConfigured();
  // OTA-049: per-IP abuse limits (search quota, OTP bombing/guessing).
  const rateLimit: RateLimitConfig = { ...rateLimitConfigFromEnv(), ...options.rateLimit };
  const searchLimiter = new FixedWindowRateLimiter(rateLimit.searchPerMin, 60_000);
  const lookupChallengeLimiter = new FixedWindowRateLimiter(
    rateLimit.lookupChallengesPerIp, LOOKUP_WINDOW_MS,
  );
  const lookupVerifyLimiter = new FixedWindowRateLimiter(
    rateLimit.lookupVerifiesPerIp, LOOKUP_WINDOW_MS,
  );
  const ipOf = (req: Request): string => clientIp(req, rateLimit.trustProxy);
  // OTA-070: anonymous funnel counters (in-memory aggregates, see
  // analytics.ts) + their own per-IP cap so counter spam cannot
  // ride the search quota.
  const analyticsCounters = new AnalyticsCounters();
  const analyticsLimiter = new FixedWindowRateLimiter(
    options.analyticsRateLimitPerMin ?? analyticsRateLimitFromEnv(), 60_000,
  );
  // OTA-040: default OTP delivery queues into the store outbox (encrypted
  // in Postgres) for OTA-041 / a real email-SMS provider to send. The OTP
  // is never returned by the API and never logged.
  const otpSender: OtpSender = options.otpSender ?? {
    async send(input) {
      // The challenge row is created by the endpoint together with this
      // delivery (createLookupChallenge), so the default sender has
      // nothing extra to do — see the endpoint below.
      void input;
    },
  };
  const otpSenderIsDefault = options.otpSender === undefined;
  // OTA-045: fail-closed payment/ticketing capability (see
  // payment-capability.ts). Resolved once at startup from the
  // environment unless a test injects it.
  const paymentCapability = options.paymentCapability ?? paymentCapabilityFromEnv();
  const app = express();
  // OTA-027: trace + timing first — every request gets a traceId and one
  // structured access-log line (traceId, method, route, status,
  // durationMs; no query, no body).
  const stats = new RequestStats(observabilityConfigFromEnv());
  app.use(observabilityMiddleware(stats));
  // JSON parsing first: malformed/oversized bodies keep their 400/413
  // contract even before CSRF is checked (qa4). The verify hook records
  // the raw (inflated) body length: Content-Length alone is not proof
  // of size — chunked bodies carry none and gzip understates it
  // (QA #131, OTA-070 2 KB analytics cap).
  app.use(express.json({
    limit: "100kb",
    verify: (req, _res, buf) => {
      (req as unknown as { rawBodyLength?: number }).rawBodyLength = buf.length;
    },
  }));

  // CSRF: every POST under /api/v1 requires the ota_session cookie plus a
  // matching x-csrf-token header (issued by GET /api/v1/session). GETs are
  // read-only and need no token. A POST without a session cookie is
  // rejected here instead of silently minting a fresh session.
  app.use("/api/v1", (req, res, next) => {
    if (req.method !== "POST") return next();
    // OTA-042: support routes authenticate with a bearer token, not the
    // guest cookie, so CSRF (a cookie attack) does not apply to them.
    // req.url here is mount-relative: "/support/...".
    if (req.url === "/support" || req.url.startsWith("/support/") || req.url.startsWith("/support?")) {
      return next();
    }
    // OTA-054: the payment IPN is server-to-server (gateway -> API);
    // it has no guest cookie and authenticates by HMAC signature in
    // the handler instead. Exact path only — nothing else under
    // /payment-gateway/ is exempt, and with the gateway disabled the
    // handler still answers the plain 404.
    if (req.url === "/payment-gateway/ipn" || req.url.startsWith("/payment-gateway/ipn?")) {
      return next();
    }
    // OTA-070: the anonymous funnel-event beacon carries no cookie
    // and acts on no session/order — it only increments aggregate
    // counters behind a strict allowlist + per-IP rate limit, so
    // CSRF (a cookie attack) does not apply. Exact path only; the
    // staff-only funnel read below is a GET and needs no exemption.
    if (req.url === "/analytics/events" || req.url.startsWith("/analytics/events?")) {
      return next();
    }
    const sessionId = existingSessionId(req);
    if (!originAllowed(req) || !sessionId || !csrfTokenValid(sessionId, req.header("x-csrf-token"))) {
      return fail(
        res, 403, "CSRF_FAILED",
        "Phiên làm việc đã thay đổi hoặc thiếu mã bảo vệ CSRF. Vui lòng tải lại phiên và thử lại.",
        "REFRESH_SESSION", false,
      );
    }
    return next();
  });

  const wrap = (fn: (req: Request, res: Response) => Promise<void>) =>
    (req: Request, res: Response, next: NextFunction) => {
      fn(req, res).catch((e: unknown) => {
        if (e instanceof StoreError) {
          fail(res, e.status, e.code, e.message, e.action, e.retryable);
        } else {
          next(e);
        }
      });
    };

  // Liveness only: the process is up. Deliberately does NOT touch the
  // database — use /ready for readiness (#133).
  app.get("/health", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      status: "ok",
      providerMode,
      // OTA-020: provider-sample sink counters (recorded / dropped-quota /
      // write-errors). No sample content, no customer data here.
      samples: sampleSink.metrics(),
    });
  });

  // #133 readiness: 200 only when the store answers a ping, else 503.
  // No error detail leaks (no host/DSN/stack) — orchestrators and the
  // compose healthcheck only need the status code.
  app.get("/ready", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      await store.ping();
      res.json({ status: "ready", database: "ok" });
    } catch {
      res.status(503).json({ status: "not_ready", database: "unavailable" });
    }
  });

  // OTA-027: per-route latency (p50/p95/p99), provider-error counters,
  // search-quota watch and alerts. No passenger data, no session ids —
  // a slow request is located by its traceId alone.
  app.get("/api/v1/observability", wrap(async (_req, res) => {
    // OTA-039 (#40): worker heartbeat + outbox age/lock alerts ride along
    // with the OTA-027 snapshot; alerts clear themselves once the worker
    // drains the queue (evaluateWorkerHealth is stateless).
    const worker = evaluateWorkerHealth(
      await store.getWorkerHealthInput(),
      workerHealthConfigFromEnv(),
    );
    res.json({ ...stats.snapshot(), worker });
  }));

  app.get("/api/v1/session", (req, res) => {
    // The response carries the CSRF token: never cache it, even when
    // the API is reached without the web nginx in front.
    res.setHeader("Cache-Control", "no-store");
    const sessionId = sessionIdOf(req, res);
    res.json({ sessionId, csrfToken: csrfTokenFor(sessionId), serverTime: new Date().toISOString() });
  });

  app.get("/api/v1/system-config", wrap(async (req, res) => {
    sessionIdOf(req, res);
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json(applyPaymentCapabilityGuard(await store.getSystemConfig(), paymentCapability));
  }));

  app.get("/api/v1/airports", (req, res) => {
    sessionIdOf(req, res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(searchAirports(typeof req.query.q === "string" ? req.query.q : ""));
  });

  app.get("/api/v1/airlines", (req, res) => {
    sessionIdOf(req, res);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json(searchAirlines(typeof req.query.q === "string" ? req.query.q : ""));
  });

  app.post("/api/v1/flight-searches", wrap(async (req, res) => {
    // OTA-049: per-IP search cap, checked before any provider work so
    // spam cannot burn the provider quota (OTA-027 only alerts).
    const decision = searchLimiter.hit(ipOf(req));
    if (!decision.allowed) {
      res.setHeader("Retry-After", String(decision.retryAfterSeconds));
      return fail(
        res, 429, "RATE_LIMITED",
        "Bạn tìm kiếm quá nhiều lần. Vui lòng chờ một lát rồi thử lại.",
        "RETRY_LATER", true,
      );
    }
    const sessionId = sessionIdOf(req, res);
    const body = req.body as unknown;
    if (!isRecord(body)) return badRequest(res, "Nội dung tìm kiếm không hợp lệ.");
    const origin = typeof body.origin === "string" ? body.origin.toUpperCase() : "";
    const destination = typeof body.destination === "string" ? body.destination.toUpperCase() : "";
    if (!isValidAirportCode(origin) || !isValidAirportCode(destination)) {
      return badRequest(res, "Sân bay đi/đến không hợp lệ.");
    }
    if (origin === destination) return badRequest(res, "Sân bay đi và đến phải khác nhau.");
    if (!validDateString(body.departureDate)) return badRequest(res, "Ngày bay phải có dạng YYYY-MM-DD.");
    if (body.departureDate < todayInVietnam()) return badRequest(res, "Ngày bay không được ở quá khứ.");
    const p = isRecord(body.passengers) ? body.passengers : {};
    // OTA-003 QA #139: declared fields with the wrong JSON type are a
    // structural 400, never silently coerced ("1" adults, null scenario,
    // "yes" directOnly used to slip through as valid searches).
    if ([p.adults, p.children, p.infants].some(
      (v) => v !== undefined && typeof v !== "number",
    )) {
      return badRequest(res, "Số hành khách phải là số nguyên.");
    }
    const passengers: PassengerCounts = {
      adults: Number(p.adults),
      children: Number(p.children ?? 0),
      infants: Number(p.infants ?? 0),
    };
    if (
      !Number.isInteger(passengers.adults) || passengers.adults < 1 ||
      !Number.isInteger(passengers.children) || passengers.children < 0 ||
      !Number.isInteger(passengers.infants) || passengers.infants < 0 ||
      passengers.infants > passengers.adults ||
      passengers.adults + passengers.children + passengers.infants > 9
    ) {
      return badRequest(res, "Số hành khách không hợp lệ (tối đa 9, em bé không nhiều hơn người lớn).");
    }
    if (body.scenario !== undefined && typeof body.scenario !== "string") {
      return badRequest(res, "Kịch bản demo không hợp lệ.");
    }
    const scenario = (typeof body.scenario === "string" ? body.scenario : "success") as Scenario;
    if (!SCENARIOS.includes(scenario)) return badRequest(res, "Kịch bản demo không hợp lệ.");
    // OTA-021: cabin + direct-only criteria from the search form. Both
    // optional; an unknown cabin is a client bug, rejected loudly instead
    // of silently ignored.
    const cabinClass = body.cabinClass === undefined ? undefined : body.cabinClass as CabinClass;
    if (cabinClass !== undefined && !CABIN_CLASSES.includes(cabinClass)) {
      return badRequest(res, "Hạng ghế không hợp lệ.");
    }
    if (body.directOnly !== undefined && typeof body.directOnly !== "boolean") {
      return badRequest(res, "directOnly phải là true/false.");
    }
    const directOnly = body.directOnly === true;
    // OTA-RT-01 (#160): trip type resolution. Omitted tripType +
    // returnDate = RT; omitted both = OW; OW+returnDate, RT without
    // returnDate, any other tripType (incl. "MC"), and a malformed /
    // past / before-departure returnDate are structural 400s.
    // returnDate == departureDate (same-day return) is valid.
    if (body.tripType !== undefined && body.tripType !== "OW" && body.tripType !== "RT") {
      return badRequest(res, "Loại chuyến phải là OW (một chiều) hoặc RT (khứ hồi).");
    }
    if (body.returnDate !== undefined && !validDateString(body.returnDate)) {
      return badRequest(res, "Ngày về phải có dạng YYYY-MM-DD.");
    }
    const returnDate = typeof body.returnDate === "string" ? body.returnDate : null;
    const tripType: "OW" | "RT" =
      body.tripType === "OW" || body.tripType === "RT"
        ? body.tripType
        : returnDate ? "RT" : "OW";
    if (tripType === "OW" && returnDate) {
      return badRequest(res, "Chuyến một chiều không có ngày về.");
    }
    if (tripType === "RT" && !returnDate) {
      return badRequest(res, "Chuyến khứ hồi cần ngày về.");
    }
    if (returnDate && (returnDate < todayInVietnam() || returnDate < body.departureDate)) {
      return badRequest(res, "Ngày về không được ở quá khứ hoặc trước ngày đi.");
    }

    // OTA-067: artificial source latency for mock load measurement
    // (FAKE_PROVIDER_LATENCY_MS, default 0 = off). Lets load runs
    // separate provider time from application time; the fake provider
    // is in-process, so without this the "source" would measure ~0.
    const searchId = randomUUID();
    // OTA-018: bind the cached result to this session, to the provider's
    // search reference, to a 30-minute expiry, and to the fee-schedule
    // version in force right now (SystemConfig.version).
    const config = await store.getSystemConfig();
    const expiresAt = new Date(Date.now() + SEARCH_TTL_MS).toISOString();
    let providerRef: string;
    let offers;
    let providerSnapshot: AirdataSearchSnapshot | undefined;
    if (airdataSearchProvider) {
      // #162: real Airdata dev search. Scenario is a fake-only demo
      // knob and has no effect here; the provider snapshot
      // (fareValue etc.) stays server-side in the search record.
      let result;
      try {
        result = await airdataSearchProvider.search({
          origin, destination,
          departureDate: body.departureDate,
          tripType, returnDate, passengers,
        });
      } catch (e) {
        if (e instanceof AirdataError) {
          stats.recordProviderError("AIRDATA_SEARCH");
          return fail(
            res, 502, "PROVIDER_ERROR",
            "Hệ thống tìm chuyến của hãng đang gặp sự cố. Vui lòng thử lại sau ít phút.",
            "RETRY", e.retryable,
          );
        }
        throw e;
      }
      providerRef = result.providerRef;
      providerSnapshot = result.snapshot;
      offers = filterOffersByCriteria(result.offers, { cabinClass, directOnly });
      // Snapshot entries for offers filtered out above are dropped
      // so a quote can never reach a package outside the criteria.
      const kept = new Set(offers.flatMap((o) => o.farePackages.map((pkg) => pkg.packageId)));
      for (const id of Object.keys(providerSnapshot.packages)) {
        if (!kept.has(id)) delete providerSnapshot.packages[id];
      }
    } else {
      // OTA-067: artificial source latency for mock load measurement
      // (FAKE_PROVIDER_LATENCY_MS, default 0 = off).
      const fakeLatencyMs = fakeProviderLatencyMsFromEnv();
      if (fakeLatencyMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, fakeLatencyMs));
      }
      providerRef = `fake-${randomUUID()}`;
      // OTA-021: filter by the form criteria before caching — the cached
      // offers are exactly what the customer asked for, so quotes made from
      // this search can never escape the chosen cabin / direct-only filter.
      offers = filterOffersByCriteria(
        fakeOffers(origin, destination, body.departureDate, passengers, { tripType, returnDate }),
        { cabinClass, directOnly },
      );
    }
    await store.createSearch({
      searchId, sessionId, origin, destination,
      departureDate: body.departureDate, tripType, returnDate, passengers, scenario,
      expiresAt,
      providerRef,
      feeVersion: config.version,
      offers,
      providerSnapshot,
    });
    // OTA-027: quota watch counts completed searches (per-minute window).
    stats.recordSearch();
    // OTA-020: keep a filtered sample of the provider response for
    // support/debugging. Fire-and-forget — the sink never throws, so a
    // dead MongoDB cannot fail or delay the search response.
    void sampleSink.record(buildSearchSample({
      searchId,
      provider: providerMode,
      providerRef,
      scenario,
      origin,
      destination,
      departureDate: body.departureDate,
      passengers,
      offers,
    }));
    res.status(202).json({ searchId, status: "COMPLETED", tripType, returnDate, expiresAt });
  }));

  app.get("/api/v1/flight-searches/:searchId", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const search = await store.getSearch(String(req.params.searchId), sessionId);
    if (!search) throw errNotFound("Kết quả tìm kiếm");
    checkSearchUsable(search);
    res.json({
      searchId: search.searchId,
      status: "COMPLETED",
      origin: search.origin,
      destination: search.destination,
      departureDate: search.departureDate,
      tripType: search.tripType ?? "OW",
      returnDate: search.returnDate ?? null,
      passengers: search.passengers,
      scenario: search.scenario,
      expiresAt: search.expiresAt,
      offers: search.offers.map(withOfferLegs),
    });
  }));

  app.post("/api/v1/flight-quotes", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const body = req.body as unknown;
    if (!isRecord(body) || typeof body.searchId !== "string" ||
        typeof body.offerId !== "string" || typeof body.packageId !== "string") {
      return badRequest(res, "Thiếu searchId/offerId/packageId.");
    }
    const search = await store.getSearch(body.searchId, sessionId);
    if (!search) throw errNotFound("Kết quả tìm kiếm");
    checkSearchUsable(search);
    const offer = search.offers.find((o) => o.offerId === body.offerId);
    const pkg = offer?.farePackages.find((p) => p.packageId === body.packageId);
    if (!offer || !pkg) throw errNotFound("Chuyến bay/gói giá");
    // OTA-019 (TC-11): the provider reports this package sold out. The
    // flow stops here — no quote is created — and the customer picks
    // another package or re-searches instead of ordering on a dead offer.
    if (providerMode === "fake" && search.scenario === "sold-out") {
      // OTA-027: provider-side failure counted for the observability snapshot.
      stats.recordProviderError("SOLD_OUT");
      return fail(
        res, 409, "SOLD_OUT",
        "Gói giá này vừa hết chỗ. Vui lòng chọn gói khác hoặc tìm lại chuyến bay.",
        "CHOOSE_ANOTHER", false,
      );
    }

    let status: QuoteRecord["status"] = "ACTIVE";
    let totalPriceVnd = pkg.totalPriceVnd;
    let previousTotalPriceVnd: number | null = null;
    let selectedPackage = { ...pkg };
    if (providerMode === "fake" && search.scenario === "price-change") {
      const alreadyQuoted = await store.hasQuoteFor(sessionId, search.searchId, offer.offerId, pkg.packageId);
      // Scale fare lines +8% (fee unchanged) so the invariant
      // totalPriceVnd = sum(priceBreakdown) + serviceFeeVnd still holds.
      // OTA-RT-01: scale every direction too — total stays
      // sum(directionPrices) + serviceFeeVnd, fee charged once.
      const directionPrices = scaleDirectionPrices(directionPricesOf(pkg));
      const priceBreakdown = mergePriceBreakdowns(
        directionPrices.map((d) => d.priceBreakdown),
      );
      totalPriceVnd =
        directionPrices.reduce((sum, d) => sum + d.totalPriceVnd, 0) + pkg.serviceFeeVnd;
      selectedPackage = { ...pkg, priceBreakdown, directionPrices, totalPriceVnd };
      if (!alreadyQuoted) {
        status = "PRICE_CHANGED";
        previousTotalPriceVnd = pkg.totalPriceVnd;
        // OTA-027: provider reported a price move — counted, not just logged.
        stats.recordProviderError("PRICE_CHANGED");
      }
    }
    const quote: QuoteRecord = {
      quoteId: randomUUID(),
      searchId: search.searchId,
      sessionId,
      offerId: offer.offerId,
      packageId: pkg.packageId,
      status,
      totalPriceVnd,
      previousTotalPriceVnd,
      serviceFeeVnd: pkg.serviceFeeVnd,
      expiresAt: new Date(Date.now() + QUOTE_TTL_MS).toISOString(),
      offer: { ...offer, farePackages: [selectedPackage], selectedPackage },
      passengers: search.passengers,
      scenario: search.scenario,
      // #162: carry the selected package's server-only provider
      // snapshot into the quote (worker books from it via the
      // order copy). Missing in airdata mode = stale/foreign search
      // record — the worker will refuse rather than guess.
      providerSnapshot: (search.providerSnapshot as AirdataSearchSnapshot | undefined)
        ?.packages?.[pkg.packageId],
    };
    await store.createQuote(quote);
    res.status(201).json(quoteView(quote));
  }));

  app.post("/api/v1/flight-quotes/:quoteId/accept", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const quote = await store.acceptQuote(String(req.params.quoteId), sessionId);
    res.json(quoteView(quote));
  }));

  app.post("/api/v1/orders", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const idempotencyKey = req.header("Idempotency-Key");
    if (!idempotencyKey) return badRequest(res, "Thiếu header Idempotency-Key.");
    const body = req.body as unknown;
    if (!isRecord(body) || typeof body.quoteId !== "string") {
      return badRequest(res, "Thiếu quoteId.");
    }
    if (body.acceptedTerms !== true) {
      return fail(res, 422, "TERMS_NOT_ACCEPTED", "Vui lòng chấp thuận điều kiện vé trước khi tạo đơn.", "ACCEPT_TERMS");
    }
    const quote = await store.getQuote(body.quoteId, sessionId);
    if (!quote) throw errNotFound("Báo giá");
    // OTA-019 (TC-10): the client sends back the total it showed the
    // customer. The server is the only source of truth for price — a
    // total that no longer matches the quote snapshot blocks the order
    // (stale screen, tampered request, or a price that moved after the
    // quote). Absent means an older client: the snapshot check in the
    // store still guards the order.
    if (body.expectedTotalPriceVnd !== undefined) {
      const expectedTotal = body.expectedTotalPriceVnd;
      if (typeof expectedTotal !== "number" || !Number.isInteger(expectedTotal) || expectedTotal < 0) {
        return badRequest(res, "Tổng tiền dự kiến không hợp lệ.");
      }
      if (expectedTotal !== quote.totalPriceVnd) {
        return fail(
          res, 422, "TOTAL_MISMATCH",
          "Tổng tiền đã thay đổi, vui lòng kiểm tra lại giá mới trước khi tạo đơn.",
          "REQUOTE", false,
        );
      }
    }
    // Expiry/status enforced in store.createOrder so idempotent replay
    // of an already-created order still returns it after quote expiry.

    if (!Array.isArray(body.passengers)) return badRequest(res, "Thiếu danh sách hành khách.");
    const passengers = body.passengers.map((p) => (isRecord(p) ? p : {}));
    const counts = { ADT: 0, CHD: 0, INF: 0 } as Record<string, number>;
    // OTA-033 (TC-13/TC-14): the server re-checks what the form checked
    // — age band at the selected leg's departure date and the infant
    // -> adult link — so a tampered client cannot book an infant fare
    // for a 5-year-old or attach two infants to one adult.
    const departureDate = quote.offer.departureAt.slice(0, 10);
    const linkedAdults = new Set<number>();
    for (const [i, p] of passengers.entries()) {
      if (p.type !== "ADT" && p.type !== "CHD" && p.type !== "INF") {
        return badRequest(res, "Loại hành khách phải là ADT/CHD/INF.");
      }
      if (typeof p.firstName !== "string" || !p.firstName.trim() ||
          typeof p.lastName !== "string" || !p.lastName.trim() ||
          !validDateString(p.dateOfBirth) || p.dateOfBirth >= todayInVietnam()) {
        return badRequest(res, "Thông tin hành khách không hợp lệ (họ tên, ngày sinh).");
      }
      const age = ageOn(p.dateOfBirth, departureDate);
      if ((p.type === "ADT" && age < 12) ||
          (p.type === "CHD" && (age < 2 || age >= 12)) ||
          (p.type === "INF" && age >= 2)) {
        return badRequest(res,
          `Ngày sinh của hành khách ${i + 1} không khớp loại khách tại ngày bay.`);
      }
      if (p.type === "INF") {
        const a = p.associatedAdultIndex;
        if (typeof a !== "number" || !Number.isInteger(a) ||
            passengers[a]?.type !== "ADT" || linkedAdults.has(a)) {
          return badRequest(res,
            `Em bé (hành khách ${i + 1}) phải liên kết với một người lớn riêng trong cùng đơn.`);
        }
        linkedAdults.add(a);
      } else if (p.associatedAdultIndex !== undefined && p.associatedAdultIndex !== null) {
        return badRequest(res, "Chỉ em bé mới liên kết người lớn đi cùng.");
      }
      counts[p.type as string] += 1;
    }
    if (counts.ADT !== quote.passengers.adults || counts.CHD !== quote.passengers.children ||
        counts.INF !== quote.passengers.infants) {
      return badRequest(res, "Số hành khách không khớp với báo giá đã chọn.");
    }
    const contact = isRecord(body.contact) ? body.contact : {};
    if (typeof contact.name !== "string" || !contact.name.trim() ||
        typeof contact.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email) ||
        typeof contact.phone !== "string" || contact.phone.replace(/\D/g, "").length < 9) {
      return badRequest(res, "Thông tin liên hệ không hợp lệ (tên, email, số điện thoại).");
    }

    // OTA-028 (TC-15): freeze the accepted fare into an immutable
    // snapshot. Everything comes from the server-side quote (+ the fee
    // schedule version captured at search time + the terms version in
    // force now) — any totalPriceVnd / priceSnapshot the client sends
    // in the body is ignored entirely, so editing the price in the
    // browser cannot change what the order is charged.
    const selected = quote.offer.selectedPackage;
    if (!selected) throw new Error("quote has no selected package");
    const config = await store.getSystemConfig();
    const search = await store.getSearch(quote.searchId, sessionId);
    const priceSnapshot: OrderPriceSnapshot = {
      quoteId: quote.quoteId,
      offerId: quote.offerId,
      packageId: quote.packageId,
      fareGroup: selected.fareGroup,
      bookingClass: selected.bookingClass,
      priceBreakdown: selected.priceBreakdown,
      serviceFeeVnd: quote.serviceFeeVnd,
      totalPriceVnd: quote.totalPriceVnd,
      conditions: selected.conditions,
      baggageKg: selected.baggageKg,
      cabinBaggageKg: selected.cabinBaggageKg,
      feeVersion: search?.feeVersion ?? config.version,
      termsVersion: config.termsVersion,
      acceptedAt: new Date().toISOString(),
    };

    const order = await store.createOrder({
      orderId: randomUUID(),
      orderCode: `OTA${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      sessionId,
      quoteId: body.quoteId,
      passengers: passengers.map((p) => ({
        type: p.type as "ADT" | "CHD" | "INF",
        firstName: String(p.firstName).trim(),
        lastName: String(p.lastName).trim(),
        dateOfBirth: String(p.dateOfBirth),
        associatedAdultIndex: p.type === "INF" ? Number(p.associatedAdultIndex) : null,
      })),
      contact: {
        name: contact.name.trim(),
        email: contact.email.trim(),
        phone: contact.phone.trim(),
      },
      idempotencyKey,
      payloadHash: payloadHash(body),
      priceSnapshot,
    });
    res.status(201).json(orderView(order, await confirmationFor(store, order)));
  }));

  app.post("/api/v1/orders/:orderId/book", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const idempotencyKey = req.header("Idempotency-Key");
    if (!idempotencyKey) return badRequest(res, "Thiếu header Idempotency-Key.");
    const orderId = String(req.params.orderId);
    const order = await store.bookOrder({
      orderId,
      sessionId,
      commandId: randomUUID(),
      clientRef: `ota-${randomUUID()}`,
      idempotencyKey,
      payloadHash: payloadHash({ orderId, body: isRecord(req.body) ? req.body : {} }),
    });
    res.status(202).json(orderView(order, await confirmationFor(store, order)));
  }));

  app.get("/api/v1/orders/:orderId", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const order = await store.getOrder(String(req.params.orderId), sessionId);
    if (!order) throw errNotFound("Đơn hàng");
    res.json(orderView(order, await confirmationFor(store, order)));
  }));

  // OTA-030: the safe reconciliation log for one order (owning session
  // only — wrong session 404s exactly like GET /orders/:id, so the log
  // is never leaked across sessions). Entries carry only the sha256 of
  // the booking reference, never the PNR itself.
  app.get("/api/v1/orders/:orderId/reconciliation", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const orderId = String(req.params.orderId);
    const order = await store.getOrder(orderId, sessionId);
    if (!order) throw errNotFound("Đơn hàng");
    const entries = await store.listReconciliation(orderId, sessionId);
    res.json({ orderId, entries });
  }));

  // OTA-031 (TC-25): queue a re-read of the order from the provider.
  // The API only queues — the worker applies the provider state (the
  // API never calls the provider itself, see docs/retrieve.md). The
  // re-read is asynchronous: poll GET /orders/:id, whose retrieveVersion
  // / lastRetrievedAt move only when a NEWER provider state is applied;
  // an older or already-applied state is skipped, never overwriting.
  // DRAFT has no provider booking to read back (409 NOT_BOOKED).
  app.post("/api/v1/orders/:orderId/retrieve", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const orderId = String(req.params.orderId);
    const order = await store.getOrder(orderId, sessionId);
    if (!order) throw errNotFound("Đơn hàng");
    if (order.status === "DRAFT") {
      return fail(
        res, 409, "NOT_BOOKED",
        "Đơn chưa gửi giữ chỗ nên chưa có mã hãng để đọc lại.",
        "BOOK_ORDER", false,
      );
    }
    const request = await store.requestRetrieve(orderId, sessionId);
    res.status(202).json({ retrieveId: request.retrieveId, orderId, status: request.status });
  }));

  // OTA-053 (#54): open (or reuse) the payment transaction for a HELD
  // order — see docs/payment-transaction.md. Disabled by default: with
  // no fake gateway configured this is the same 404 as an unknown route
  // (OTA-045 behaviour; session/CSRF above still apply first, like any
  // POST). The request body is ignored entirely — amount/currency come
  // from the server-side order snapshot, so a client-sent amount can
  // never change what would be charged. Eligibility (HELD, unblocked,
  // deadline outside the safety buffer), one-OPEN-per-order reuse and
  // the creation event all live in the store, under the order lock.
  // 201 on creation, 200 with reused=true when a second tab/retry
  // returns the existing OPEN transaction.
  // OTA-064: with acceptance switched off
  // (PAYMENT_GATEWAY_ACCEPT_NEW_PAYMENTS=false) this answers a clear
  // 503 PAYMENT_NOT_ACCEPTING instead — nothing is created AND an
  // existing OPEN transaction is not reused/handed out again — while
  // that transaction can still settle via IPN/reconciliation below.
  // The FE surfaces the server message as-is (apps/web/src/api.ts),
  // so the wording must stand on its own. Disabled mode still 404s
  // first: acceptance only exists inside fake mode.
  app.post("/api/v1/orders/:orderId/payment-transactions", wrap(async (req, res) => {
    if (paymentGatewayMode !== "fake") {
      return fail(res, 404, "NOT_FOUND", "Đường dẫn không tồn tại.");
    }
    if (!paymentGatewayAcceptNewPayments) {
      return fail(
        res, 503, "PAYMENT_NOT_ACCEPTING",
        "Thanh toán trực tuyến đang tạm dừng nhận giao dịch mới. " +
          "Vui lòng thử lại sau hoặc liên hệ hỗ trợ.",
        "RETRY", true,
      );
    }
    const sessionId = sessionIdOf(req, res);
    const { transaction, reused } = await store.createOrReusePaymentTransaction(
      String(req.params.orderId), sessionId, new Date().toISOString(),
    );
    res.status(reused ? 200 : 201).json({ ...transaction, reused });
  }));

  // OTA-058 (#59): read the latest payment status — see
  // docs/payment-screen.md. Unlike the create POST this needs NO
  // gateway mode: it only reports what a verified IPN/reconciliation
  // already recorded, so the customer can always check (flag off,
  // lost tab, gateway return) without any money path opening.
  // Session-scoped exactly like GET /orders/:id (wrong session 404,
  // nothing leaked). No transaction yet -> status null. The reply
  // never carries redirectUrl/gatewayTransactionId/
  // paymentTransactionId; serverTime anchors the client countdown.
  app.get("/api/v1/orders/:orderId/payment-status", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const orderId = String(req.params.orderId);
    const order = await store.getOrder(orderId, sessionId);
    if (!order) throw errNotFound("Đơn hàng");
    const nowMs = Date.now();
    const summary = paymentStatusSummary(
      await store.latestPaymentTransaction(orderId), nowMs,
    );
    res.json({
      status: summary?.status ?? null,
      amountVnd: summary?.amountVnd ?? null,
      currency: summary?.currency ?? null,
      expiresAt: summary?.expiresAt ?? null,
      resultAt: summary?.resultAt ?? null,
      serverTime: new Date(nowMs).toISOString(),
    });
  }));

  // OTA-054 (#55): fake-gateway IPN — see docs/payment-ipn.md.
  // Server-to-server: no session/CSRF (exempted above), the HMAC
  // signature is the authentication. Disabled by default: the same
  // plain 404 as an unknown route. Every verification failure —
  // malformed/missing fields, wrong merchant, bad signature, unknown
  // transaction, amount/currency mismatch, expired — answers ONE
  // generic 400 and writes nothing, so probing learns nothing about
  // which transactions exist or what they hold; a conflicting result
  // on a terminal transaction (only reachable with a valid signature)
  // answers a generic 409 and never flips the recorded result. The
  // signature and secret are never logged. A verified result is
  // recorded on the transaction + one order event only: no ticketing
  // (OTA-056), order status untouched. OTA-055: a verified PAID that
  // arrives after the transaction expired is recorded as LATE_PAID
  // and opens an unassigned support case (still acknowledged PAID so
  // the gateway stops retrying); a late FAILED there is rejected.
  app.post("/api/v1/payment-gateway/ipn", wrap(async (req, res) => {
    if (paymentGatewayMode !== "fake" || !paymentGatewayIpn) {
      return fail(res, 404, "NOT_FOUND", "Đường dẫn không tồn tại.");
    }
    const rejected = () => fail(
      res, 400, "PAYMENT_IPN_REJECTED",
      "Thông báo thanh toán không hợp lệ.",
    );
    // Shape first, all under the same generic rejection.
    const parsed = parseSignedPaymentResult(req.body as unknown);
    if (!parsed) return rejected();
    const { signed, signature } = parsed;
    const { merchantId, paymentTransactionId } = signed;
    // Signature before merchant/store checks: an unsigned or forged
    // callback learns nothing, not even whether the merchant matches.
    // OTA-064: current OR previous secret verifies (rotation window);
    // acceptance of new payments is irrelevant here — a callback for
    // an existing transaction always settles.
    if (!verifyGatewaySignature(signed, signature) ||
        merchantId !== paymentGatewayIpn.merchantId) {
      return rejected();
    }
    const { outcome } = await store.applyPaymentIpn({
      ...signed,
      nowIso: new Date().toISOString(),
      source: "IPN",
    });
    if (outcome === "REJECTED") return rejected();
    if (outcome === "CONFLICT") {
      return fail(
        res, 409, "PAYMENT_IPN_CONFLICT",
        "Kết quả thanh toán đã được ghi nhận trước đó.",
      );
    }
    // APPLIED (first time) or DUPLICATE (exact repeat): acknowledge
    // either way so the gateway stops retrying; only APPLIED wrote.
    res.status(200).json({
      received: true,
      paymentTransactionId,
      status: signed.status,
      duplicate: outcome === "DUPLICATE",
    });
  }));


  // OTA-040 (TC-26/TC-27): cross-device lookup. Anti-enumeration: the
  // challenge response is identical for match / no match / ambiguous
  // shared code / wrong contact / send-limit, and only an exact single
  // match queues an OTP. A decoy challenge row is stored for non-matches
  // so verify fails the same generic way as a wrong OTP.
  app.post("/api/v1/order-lookup/challenges", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const body = req.body as unknown;
    if (!isRecord(body) || typeof body.code !== "string" || typeof body.contact !== "string" ||
        !body.code.trim() || !body.contact.trim()) {
      return badRequest(res, "Thiếu mã đơn/PNR hoặc thông tin liên hệ.");
    }
    const now = Date.now();
    const expiresAt = new Date(now + LOOKUP_OTP_TTL_MS).toISOString();
    const generic = (challengeId: string): void => {
      res.status(202).json({ challengeId, expiresAt, message: LOOKUP_GENERIC_MESSAGE });
    };

    const code = normalizeLookupCode(body.code);
    const contact = normalizeLookupContact(body.contact);
    if (!isPlausibleLookupCode(code) || !contact) {
      // Malformed input gets the same generic answer — format probing
      // learns nothing about which codes exist.
      return generic(randomUUID());
    }
    const requestKeyHash = lookupRequestKeyHash(code, contact);
    const counts = await store.countRecentLookupChallenges(
      requestKeyHash, sessionId, new Date(now - LOOKUP_WINDOW_MS).toISOString(),
    );
    if (counts.byKey >= LOOKUP_MAX_CHALLENGES_PER_KEY ||
        counts.bySession >= LOOKUP_MAX_CHALLENGES_PER_SESSION ||
        // OTA-049: per-IP cap stops OTP bombing across many
        // orders/contacts with rotated sessions; same decoy answer.
        !lookupChallengeLimiter.hit(ipOf(req)).allowed) {
      return generic(randomUUID()); // send limit: same answer, nothing sent
    }
    const candidates = await store.findOrdersByLookupCode(code);
    const matches = candidates.filter((o) => contactMatches(o.contact, contact));
    // Shared code: the contact must single out exactly one order, else
    // no OTP and no hint that several orders share the code.
    const matched = matches.length === 1 ? matches[0] : null;
    const challengeId = randomUUID();
    const otp = generateOtp();
    const delivery = matched
      ? { channel: contact.channel, destination: contact.value, otp }
      : null;
    await store.createLookupChallenge(
      {
        challengeId,
        orderId: matched ? matched.orderId : null,
        sessionId,
        requestKeyHash,
        contactHash: lookupContactHash(contact),
        otpHash: hashLookupOtp(challengeId, otp),
        attempts: 0,
        expiresAt,
        consumedAt: null,
        createdAt: new Date(now).toISOString(),
      },
      // Default sender: delivery rides with the challenge into the
      // encrypted outbox. An injected sender (tests / real provider)
      // receives it directly instead, so it is not also queued.
      otpSenderIsDefault ? delivery : null,
    );
    if (matched && !otpSenderIsDefault) {
      try {
        await otpSender.send({
          challengeId, channel: contact.channel, destination: contact.value, otp, expiresAt,
        });
      } catch {
        // A delivery failure must not change the response (that would
        // reveal the match); the customer can request a new OTP, which
        // supersedes this challenge. Never log the OTP/destination.
        console.error("[api] order-lookup OTP delivery failed", JSON.stringify({ challengeId }));
      }
    }
    return generic(challengeId);
  }));

  app.post("/api/v1/order-lookup/verify", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const body = req.body as unknown;
    if (!isRecord(body) || typeof body.challengeId !== "string" || typeof body.otp !== "string") {
      return badRequest(res, "Thiếu mã thử thách hoặc OTP.");
    }
    const now = Date.now();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.challengeId)) {
      return fail(
        res, 401, "LOOKUP_FAILED",
        "Mã OTP không đúng hoặc đã hết hạn. Vui lòng yêu cầu mã mới.",
        "REQUEST_NEW_OTP", false,
      );
    }
    // OTA-049: per-IP verify cap; the answer is the same generic 401
    // as a wrong OTP, so the limit itself reveals nothing.
    if (!lookupVerifyLimiter.hit(ipOf(req)).allowed) {
      return fail(
        res, 401, "LOOKUP_FAILED",
        "Mã OTP không đúng hoặc đã hết hạn. Vui lòng yêu cầu mã mới.",
        "REQUEST_NEW_OTP", false,
      );
    }
    const grant = generateGrantToken();
    const grantExpiresAt = new Date(now + LOOKUP_GRANT_TTL_MS).toISOString();
    const result = await store.verifyLookupChallenge({
      challengeId: body.challengeId,
      sessionId,
      otpHash: hashLookupOtp(body.challengeId, body.otp.trim()),
      nowIso: new Date(now).toISOString(),
      maxAttempts: LOOKUP_MAX_ATTEMPTS,
      grantHash: hashLookupGrant(grant),
      grantExpiresAt,
    });
    if (!result) {
      // One generic failure for wrong/expired/used/exhausted/decoy —
      // never which of those it was.
      return fail(
        res, 401, "LOOKUP_FAILED",
        "Mã OTP không đúng hoặc đã hết hạn. Vui lòng yêu cầu mã mới.",
        "REQUEST_NEW_OTP", false,
      );
    }
    const order = await store.getOrderByLookupGrant(
      hashLookupGrant(grant), sessionId, new Date(now).toISOString(),
    );
    res.json({
      grant, expiresAt: grantExpiresAt, scope: "ORDER_READ",
      orderCode: order?.orderCode ?? "",
    });
  }));

  app.get("/api/v1/order-lookup/order", wrap(async (req, res) => {
    const sessionId = sessionIdOf(req, res);
    const grant = req.header("x-lookup-grant");
    const order = grant
      ? await store.getOrderByLookupGrant(
          hashLookupGrant(grant), sessionId, new Date().toISOString(),
        )
      : null;
    if (!order) {
      return fail(
        res, 401, "LOOKUP_GRANT_INVALID",
        "Quyền tra cứu đã hết hạn hoặc không hợp lệ. Vui lòng tra cứu lại bằng OTP.",
        "REQUEST_NEW_OTP", false,
      );
    }
    // OTA-058/059: read-only payment + confirmation summary for
    // the granted order (stage derived server-side, no public link).
    res.json(lookupOrderView(order, await confirmationFor(store, order)));
  }));

  // OTA-057 (#58): itinerary behind the signed delivery link
  // (docs/itinerary-delivery.md). The token IS the authorisation —
  // no guest session, no OTP — so it is bound to one order + one
  // ticket version + an expiry and verified timing-safe. A bad
  // signature, a superseded version, a non-TICKETED order and an
  // unknown order all answer one generic 404 (nothing to
  // enumerate); only a correctly signed but expired link gets a
  // distinct 410, since its holder already proved possession.
  // no-store/no-referrer: the URL carries a bearer capability and
  // must not sit in caches or leak via Referer. The access log
  // records the route pattern, never the token (observability.ts
  // also collapses the segment defensively).
  app.get("/api/v1/itinerary/:token", wrap(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const claims = verifyItineraryToken(String(req.params.token));
    if (!claims) {
      return fail(
        res, 404, "NOT_FOUND",
        "Hành trình không tồn tại hoặc đường dẫn không hợp lệ.",
      );
    }
    if (new Date(claims.expiresAt).getTime() <= Date.now()) {
      return fail(
        res, 410, "ITINERARY_LINK_EXPIRED",
        "Đường dẫn hành trình đã hết hạn. Vui lòng tra cứu đơn bằng OTP hoặc liên hệ hỗ trợ để nhận đường dẫn mới.",
        "CONTACT_SUPPORT", false,
      );
    }
    const record = await store.getTicketedItinerary(
      claims.orderId, claims.attemptId,
    );
    if (!record) {
      return fail(
        res, 404, "NOT_FOUND",
        "Hành trình không tồn tại hoặc đường dẫn không hợp lệ.",
      );
    }
    const config = await store.getSystemConfig();
    // #351/#425: same recorded-refund derivation as the customer
    // confirmation (#349 agency notes, gateway `payment_refunds`)
    // — evidenceRef never enters this payload.
    const confirmation = await confirmationFor(store, record.order);
    const agencyRefundedTotalVnd = confirmation.agencyRefundedTotalVnd ?? 0;
    const gatewayRefundedTotalVnd = Math.max(
      0, confirmation.refundedTotalVnd - agencyRefundedTotalVnd);
    res.json(itineraryView(
      record, config, claims.expiresAt, agencyRefundedTotalVnd,
      gatewayRefundedTotalVnd, confirmation.stage === "refunded"));
  }));

  // OTA-042 (#43): support console backend (docs/support-console.md).
  // Bearer-token staff auth (support.ts), exempt from guest CSRF above.
  // Every read/write is audited; denied scope attempts (403) are audited
  // as DENIED. There is intentionally NO book route here — support can
  // never re-book an order; POST .../book falls through to the 404 below.
  async function requireSupport(req: Request, res: Response): Promise<SupportStaff | null> {
    const result = authenticateSupport(req.header("authorization"));
    if (result.kind === "ok") return result.staff;
    if (result.kind === "unconfigured") {
      fail(
        res, 503, "SUPPORT_NOT_CONFIGURED",
        "Kênh hỗ trợ nội bộ chưa được cấu hình (thiếu SUPPORT_STAFF).",
        "NONE", false,
      );
      return null;
    }
    // Config exists but the token is missing/wrong: audit the attempt
    // (actor unknown, no order identified). Best effort — an audit
    // failure must not turn a 401 into a 500.
    try {
      await store.supportAudit("unknown", "AUTH_DENIED", null, {
        method: req.method, path: req.path,
      });
    } catch {
      // best effort only
    }
    fail(
      res, 401, "SUPPORT_UNAUTHORIZED",
      "Thiếu hoặc sai mã xác thực nhân viên hỗ trợ.",
      "NONE", false,
    );
    return null;
  }
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  /** Run a scoped support write; a 403 is audited as DENIED first. */
  async function supportWrite<T>(
    staff: SupportStaff, attempted: SupportAuditAction, orderId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof StoreError && e.status === 403) {
        await store.supportAudit(staff.id, "DENIED", orderId, { attempted });
      }
      throw e;
    }
  }

  // OTA-055/056/060: fake-mode switches shared by the operations
  // actions in the view and the write endpoints below. Off = the
  // action is not offered and the endpoint is a plain 404.
  // OTA-064: deliberately NOT gated on acceptance of new payments —
  // reconciliation and refund recording settle transactions that
  // already exist, so they (and the derived operations actions)
  // keep working while new transactions are paused.
  const paymentGatewayEnabled = (): boolean =>
    paymentGatewayMode === "fake" && paymentGatewayIpn !== null;
  const supportModes = () => ({
    paymentGatewayEnabled: paymentGatewayEnabled(),
    ticketingEnabled: ticketingMode === "fake",
  });

  // OTA-070 (#71): anonymous first-party funnel analytics.
  // POST is unauthenticated by design (no cookie, no session, no
  // identifier in the payload) but fenced three ways: per-IP rate
  // limit, a tiny body cap, and the strict allowlist validator —
  // any extra field (id/PII/money/URL) rejects the event. The body
  // is never logged. The dashboard read is staff-only (same bearer
  // auth as the support console): aggregate counts are not public,
  // unlike the OTA-027 observability snapshot.
  app.post("/api/v1/analytics/events", wrap(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    const decision = analyticsLimiter.hit(ipOf(req));
    if (!decision.allowed) {
      res.setHeader("Retry-After", String(decision.retryAfterSeconds));
      return fail(
        res, 429, "RATE_LIMITED",
        "Quá nhiều sự kiện thống kê. Vui lòng chờ một lát rồi thử lại.",
        "RETRY_LATER", true,
      );
    }
    // Measure the body actually parsed (rawBodyLength from the JSON
    // parser's verify hook), not just the declared Content-Length:
    // a chunked body has no Content-Length and a gzipped one declares
    // the compressed size, so either would slip a >2 KB event past a
    // header-only check (QA #131).
    const contentLength = Number(req.header("content-length") ?? 0);
    const rawBodyLength = (req as unknown as { rawBodyLength?: number }).rawBodyLength ?? 0;
    if (Math.max(
      Number.isFinite(contentLength) ? contentLength : 0, rawBodyLength,
    ) > 2048) {
      return fail(res, 413, "PAYLOAD_TOO_LARGE", "Sự kiện thống kê quá lớn.", "NONE", false);
    }
    const event = validateAnalyticsEvent(req.body);
    if (!event) return badRequest(res, "Sự kiện thống kê không hợp lệ.");
    analyticsCounters.record(event);
    res.status(202).json({ accepted: true });
  }));

  app.get("/api/v1/analytics/funnel", wrap(async (req, res) => {
    const staff = await requireSupport(req, res);
    if (!staff) return;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
    res.json(analyticsCounters.snapshot());
  }));

  app.get("/api/v1/support/orders", wrap(async (req, res) => {
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const allowed = ["code", "status", "assignee", "createdFrom", "createdTo", "queue"];
    const present = Object.keys(req.query);
    // Only the allowed criteria: anything else (email, phone, name...)
    // is rejected so support search can never become a PII lookup.
    if (present.some((k) => !allowed.includes(k))) {
      return badRequest(res, "Tiêu chí tìm kiếm không được phép. Chỉ dùng code/status/assignee/createdFrom/createdTo/queue.");
    }
    const criteria: Record<string, string> = {};
    for (const key of allowed) {
      const value = req.query[key];
      if (value === undefined) continue;
      if (typeof value !== "string") return badRequest(res, `Tiêu chí ${key} không hợp lệ.`);
      if (value.trim()) criteria[key] = value.trim();
    }
    if (Object.keys(criteria).length === 0) {
      return badRequest(res, "Cần ít nhất một tiêu chí tìm kiếm (code/status/assignee/createdFrom/createdTo/queue).");
    }
    const code = criteria.code?.toUpperCase();
    if (code !== undefined && code.length > 64) return badRequest(res, "Mã đơn/PNR quá dài.");
    const status = criteria.status as OrderStatus | undefined;
    if (status !== undefined && !ORDER_STATUSES.includes(status)) {
      return badRequest(res, "Trạng thái đơn không hợp lệ.");
    }
    let assignee: string | undefined;
    if (criteria.assignee !== undefined) {
      if (criteria.assignee === "me") assignee = staff.id;
      else if (criteria.assignee === "unassigned") assignee = "unassigned";
      else return badRequest(res, "assignee chỉ nhận me hoặc unassigned.");
    }
    const parseBound = (value: string, endOfDay: boolean): string | null => {
      if (validDateString(value)) {
        return `${value}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`;
      }
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    };
    const createdFrom = criteria.createdFrom ? parseBound(criteria.createdFrom, false) : undefined;
    const createdTo = criteria.createdTo ? parseBound(criteria.createdTo, true) : undefined;
    if (createdFrom === null || createdTo === null) {
      return badRequest(res, "createdFrom/createdTo phải là ngày YYYY-MM-DD hoặc thời điểm ISO hợp lệ.");
    }
    if (createdFrom && createdTo && createdFrom > createdTo) {
      return badRequest(res, "createdFrom không được sau createdTo.");
    }
    // OTA-060: operations queue — fixed enum only, combinable with
    // every other criterion; classification runs in the store/query
    // before the limit. Audit below records the criterion TYPE only.
    const queue = criteria.queue as SupportQueue | undefined;
    if (queue !== undefined &&
        queue !== "paid-not-ticketed" && queue !== "discrepancy") {
      return badRequest(res, "queue chỉ nhận paid-not-ticketed hoặc discrepancy.");
    }
    const results = await store.supportSearchOrders({
      code, status, assignee, createdFrom, createdTo, queue,
      nowIso: new Date().toISOString(),
      limit: SUPPORT_SEARCH_LIMIT,
    });
    // Audit criteria TYPES + code hash + count — never the raw code.
    await store.supportAudit(staff.id, "SEARCH", null, {
      criteria: Object.keys(criteria),
      ...(code ? { codeHash: hashSupportCode(code) } : {}),
      resultCount: results.length,
    });
    res.json({
      orders: results.map((r) =>
        supportOrderView(r.order, r.assignee, r.operations, supportModes())),
      count: results.length,
    });
  }));

  app.get("/api/v1/support/orders/:orderId", wrap(async (req, res) => {
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    const supportCase = UUID_RE.test(orderId) ? await store.getSupportCase(orderId) : null;
    if (!supportCase) throw errNotFound("Đơn hàng");
    await store.supportAudit(staff.id, "VIEW", orderId, {});
    res.json({
      ...supportOrderView(
        supportCase.order, supportCase.assignee,
        supportCase.operations, supportModes(), supportCase.notes,
      ),
      notes: supportCase.notes.map((n) => ({
        id: n.id, author: n.author, body: n.body, createdAt: n.createdAt,
      })),
    });
  }));

  app.post("/api/v1/support/orders/:orderId/claim", wrap(async (req, res) => {
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    if (!UUID_RE.test(orderId)) throw errNotFound("Đơn hàng");
    const result = await store.supportClaim(orderId, staff.id, staff.role);
    const reassigned =
      result.previousAssignee !== null && result.previousAssignee !== staff.id;
    await store.supportAudit(staff.id, reassigned ? "REASSIGN" : "CLAIM", orderId, {
      previousAssignee: result.previousAssignee,
    });
    res.json({ orderId, assignee: result.assignee, previousAssignee: result.previousAssignee });
  }));

  app.post("/api/v1/support/orders/:orderId/release", wrap(async (req, res) => {
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    if (!UUID_RE.test(orderId)) throw errNotFound("Đơn hàng");
    const result = await supportWrite(staff, "RELEASE", orderId, () =>
      store.supportRelease(orderId, staff.id, staff.role));
    await store.supportAudit(staff.id, "RELEASE", orderId, {
      previousAssignee: result.previousAssignee,
    });
    res.json({ orderId, assignee: result.assignee, previousAssignee: result.previousAssignee });
  }));

  app.post("/api/v1/support/orders/:orderId/notes", wrap(async (req, res) => {
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    if (!UUID_RE.test(orderId)) throw errNotFound("Đơn hàng");
    const body = req.body as unknown;
    const text = isRecord(body) && typeof body.body === "string" ? body.body.trim() : "";
    if (!text || text.length > SUPPORT_NOTE_MAX_CHARS) {
      return badRequest(res, `Ghi chú phải dài 1..${SUPPORT_NOTE_MAX_CHARS} ký tự.`);
    }
    const note = await supportWrite(staff, "NOTE", orderId, () =>
      store.supportAddNote(orderId, staff.id, staff.role, text));
    // Audit the note id + length, never its body.
    await store.supportAudit(staff.id, "NOTE", orderId, {
      noteId: note.id, length: text.length,
    });
    res.status(201).json({
      note: { id: note.id, author: note.author, body: note.body, createdAt: note.createdAt },
    });
  }));

  app.post("/api/v1/support/orders/:orderId/sync", wrap(async (req, res) => {
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    if (!UUID_RE.test(orderId)) throw errNotFound("Đơn hàng");
    const request = await supportWrite(staff, "SYNC", orderId, () =>
      store.supportSync(orderId, staff.id, staff.role));
    await store.supportAudit(staff.id, "SYNC", orderId, {
      retrieveId: request.retrieveId, status: request.status,
    });
    res.status(202).json({ retrieveId: request.retrieveId, orderId, status: request.status });
  }));


  // #171: record the outcome of the manual agency cancel/refund for
  // provider-collected (Airdata QR) orders. The partner has no
  // cancel/refund API, so this is evidence recording only: a
  // structured support note + audit entry. It never moves money,
  // never calls the provider, and never changes order status or the
  // gateway refund totals. Only offered while the agency holds the
  // money (providerPaidAmountVnd > 0); amount is capped at that sum.
  const AGENCY_REFUND_OUTCOMES: AgencyRefundOutcome[] = [
    "REQUESTED", "APPROVED", "REFUNDED", "REJECTED",
  ];
  app.post("/api/v1/support/orders/:orderId/agency-refunds", wrap(async (req, res) => {
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    if (!UUID_RE.test(orderId)) throw errNotFound("Đơn hàng");
    const body = req.body as unknown;
    if (!isRecord(body)) return badRequest(res, "Nội dung ghi nhận hoàn agency không hợp lệ.");
    const { outcome, amountVnd, evidenceRef } = body;
    if (typeof outcome !== "string" ||
        !AGENCY_REFUND_OUTCOMES.includes(outcome as AgencyRefundOutcome) ||
        typeof amountVnd !== "number" || !Number.isSafeInteger(amountVnd) ||
        amountVnd <= 0 ||
        typeof evidenceRef !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(evidenceRef)) {
      return badRequest(
        res,
        "Ghi nhận hoàn agency cần outcome (REQUESTED/APPROVED/REFUNDED/REJECTED), " +
        "amountVnd nguyên dương và evidenceRef (mã bằng chứng, tối đa 128 ký tự an toàn).",
      );
    }
    const supportCase = await store.getSupportCase(orderId);
    if (!supportCase) throw errNotFound("Đơn hàng");
    const agencyHeldVnd = supportCase.operations.providerPaidAmountVnd;
    if (agencyHeldVnd <= 0) {
      return fail(res, 409, "AGENCY_REFUND_NOT_APPLICABLE",
        "Đơn này không có tiền agency/provider giữ để ghi nhận hoàn thủ công.");
    }
    if (amountVnd > agencyHeldVnd) {
      return badRequest(res,
        "Số tiền ghi nhận vượt quá số tiền agency/provider đang giữ của đơn này.");
    }
    const prior = agencyRefundRecords(supportCase.notes);
    if (prior.some((r) => r.evidenceRef === evidenceRef)) {
      return fail(res, 409, "AGENCY_REFUND_DUPLICATE",
        "Mã bằng chứng này đã được ghi nhận cho đơn — không ghi trùng.");
    }
    const priorRefundedVnd = prior
      .filter((r) => r.outcome === "REFUNDED")
      .reduce((sum, r) => sum + r.amountVnd, 0);
    if (outcome === "REFUNDED" &&
        priorRefundedVnd + amountVnd > agencyHeldVnd) {
      return badRequest(res,
        "Tổng số tiền đã ghi nhận hoàn (REFUNDED) vượt quá số tiền " +
        "agency/provider đang giữ của đơn này.");
    }
    const text = `[agency-refund] outcome=${outcome} amountVnd=${amountVnd} ` +
      `evidenceRef=${evidenceRef}`;
    const note = await supportWrite(staff, "AGENCY_REFUND", orderId, () =>
      store.supportAddNote(orderId, staff.id, staff.role, text));
    // Audit outcome/amount/note id — never the evidenceRef itself.
    await store.supportAudit(staff.id, "AGENCY_REFUND", orderId, {
      noteId: note.id, outcome, amountVnd,
    });
    res.status(201).json({
      agencyRefund: {
        noteId: note.id, orderId, outcome, amountVnd,
        agencyHeldVnd,
        recordedRefundedVnd: priorRefundedVnd +
          (outcome === "REFUNDED" ? amountVnd : 0),
        remainingVnd: Math.max(0, agencyHeldVnd - priorRefundedVnd -
          (outcome === "REFUNDED" ? amountVnd : 0)),
        recordedBy: staff.id, createdAt: note.createdAt,
      },
      recordedOnly: true,
    });
  }));

  // OTA-055 (#56): payment reconciliation + refund recording — see
  // docs/payment-reconciliation.md. Both exist only with the fake
  // gateway enabled; disabled they are the same plain 404 as an
  // unknown route (checked before staff auth, like the IPN). Staff
  // bearer + assignee-or-lead scope via supportWrite, audited. There
  // is deliberately NO payment-gateway return route: the browser
  // return URL never changes state, only a signature-verified result
  // (IPN or this signed query result) records an outcome.
  app.post("/api/v1/support/orders/:orderId/payment-reconciliation", wrap(async (req, res) => {
    if (!paymentGatewayEnabled() || !paymentGatewayIpn) {
      return fail(res, 404, "NOT_FOUND", "Đường dẫn không tồn tại.");
    }
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    if (!UUID_RE.test(orderId)) throw errNotFound("Đơn hàng");
    const rejected = () => fail(
      res, 400, "PAYMENT_RECONCILIATION_REJECTED",
      "Kết quả truy vấn thanh toán không hợp lệ.",
    );
    // Shape -> signature -> merchant, all one generic rejection that
    // writes nothing (same scheme as the IPN, canonical v1).
    // OTA-064: current OR previous secret verifies, and this stays
    // available while new payments are not being accepted — it only
    // ever settles a transaction that already exists.
    const parsed = parseSignedPaymentResult(req.body as unknown);
    if (!parsed) return rejected();
    const { signed, signature } = parsed;
    if (!verifyGatewaySignature(signed, signature) ||
        signed.merchantId !== paymentGatewayIpn.merchantId) {
      return rejected();
    }
    const { outcome, transaction } = await supportWrite(
      staff, "PAYMENT_RECONCILIATION", orderId, () =>
        store.reconcilePaymentTransaction({
          ...signed,
          orderId,
          staffId: staff.id,
          role: staff.role,
          source: "QUERY",
          nowIso: new Date().toISOString(),
        }),
    );
    if (outcome === "REJECTED" || !transaction) return rejected();
    if (outcome === "CONFLICT") {
      return fail(
        res, 409, "PAYMENT_RECONCILIATION_CONFLICT",
        "Kết quả thanh toán đã được ghi nhận trước đó.",
      );
    }
    await store.supportAudit(staff.id, "PAYMENT_RECONCILIATION", orderId, {
      paymentTransactionId: transaction.paymentTransactionId,
      outcome,
      status: transaction.status,
      duplicate: outcome === "DUPLICATE",
    });
    res.status(200).json({
      received: true,
      orderId,
      paymentTransactionId: transaction.paymentTransactionId,
      status: transaction.status,
      duplicate: outcome === "DUPLICATE",
    });
  }));

  const PAYMENT_REFUND_REASONS: PaymentRefundReason[] = [
    "LATE_PAYMENT", "CUSTOMER_REQUEST", "DUPLICATE_PAYMENT",
    "SERVICE_FAILURE", "OTHER",
  ];
  app.post("/api/v1/support/orders/:orderId/payment-refunds", wrap(async (req, res) => {
    if (!paymentGatewayEnabled()) {
      return fail(res, 404, "NOT_FOUND", "Đường dẫn không tồn tại.");
    }
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    if (!UUID_RE.test(orderId)) throw errNotFound("Đơn hàng");
    const idempotencyKey = req.header("Idempotency-Key")?.trim() ?? "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(idempotencyKey)) {
      return badRequest(res, "Thiếu hoặc sai header Idempotency-Key.");
    }
    const body = req.body as unknown;
    if (!isRecord(body)) return badRequest(res, "Nội dung ghi nhận hoàn không hợp lệ.");
    const { paymentTransactionId, amountVnd, reason, evidenceRef } = body;
    // evidenceRef is an opaque evidence code: safe charset, bounded
    // length, no spaces/@ — it can never carry contact PII.
    if (typeof paymentTransactionId !== "string" ||
        !UUID_RE.test(paymentTransactionId) ||
        typeof amountVnd !== "number" || !Number.isSafeInteger(amountVnd) ||
        amountVnd <= 0 ||
        typeof reason !== "string" ||
        !PAYMENT_REFUND_REASONS.includes(reason as PaymentRefundReason) ||
        typeof evidenceRef !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(evidenceRef)) {
      return badRequest(
        res,
        "Ghi nhận hoàn cần paymentTransactionId, amountVnd nguyên dương, " +
        "reason hợp lệ và evidenceRef (mã bằng chứng, tối đa 128 ký tự an toàn).",
      );
    }
    const result = await supportWrite(staff, "PAYMENT_REFUND", orderId, () =>
      store.recordPaymentRefund({
        orderId,
        staffId: staff.id,
        role: staff.role,
        paymentTransactionId,
        amountVnd,
        reason: reason as PaymentRefundReason,
        evidenceRef,
        idempotencyKey,
        nowIso: new Date().toISOString(),
      }));
    // Audit ids + amount + reason, never the evidence reference.
    await store.supportAudit(staff.id, "PAYMENT_REFUND", orderId, {
      refundId: result.refund.refundId,
      paymentTransactionId,
      amountVnd,
      reason,
      duplicate: result.duplicate,
      transactionStatus: result.transactionStatus,
    });
    // Recording only: no money moves through this API (OTA-051).
    res.status(result.duplicate ? 200 : 201).json({
      refund: result.refund,
      duplicate: result.duplicate,
      transactionStatus: result.transactionStatus,
      refundedTotalVnd: result.refundedTotalVnd,
      recordedOnly: true,
    });
  }));

  // OTA-056 (#57): staff-assisted ticket issuance + reconcile — see
  // docs/ticketing.md. Both exist only with TICKETING_MODE=fake
  // (never production); disabled they are the same plain 404 as an
  // unknown route, checked before staff auth. Assignee-or-lead
  // scope via supportWrite, audited. The store claim is the single
  // initiator: only the caller that claimed the ISSUING attempt may
  // call provider.issue(); idempotent replays and second initiators
  // never reach the provider. A provider timeout/error marks the
  // attempt UNKNOWN (202, nextAction RECONCILE) — re-initiation is
  // blocked until reconcile proves the outcome. Documents verify
  // in the store for every passenger x leg before TICKETED.
  const ticketingView = (
    attempt: TicketingAttemptRecord, duplicate: boolean,
  ) => ({
    attemptId: attempt.attemptId,
    orderId: attempt.orderId,
    paymentTransactionId: attempt.paymentTransactionId,
    status: attempt.status,
    provider: attempt.provider,
    documents: attempt.documents,
    duplicate,
    nextAction: attempt.status === "TICKETED"
      ? "NONE"
      : attempt.status === "FAILED"
        ? "RETRY_WITH_NEW_KEY"
        : "RECONCILE",
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt,
  });
  const ticketingStatusCode = (
    attempt: TicketingAttemptRecord, duplicate: boolean,
  ): number => duplicate
    ? 200
    : attempt.status === "UNKNOWN" || attempt.status === "ISSUING"
      ? 202
      : 201;

  app.post("/api/v1/support/orders/:orderId/ticketing", wrap(async (req, res) => {
    if (ticketingMode !== "fake") {
      return fail(res, 404, "NOT_FOUND", "Đường dẫn không tồn tại.");
    }
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    if (!UUID_RE.test(orderId)) throw errNotFound("Đơn hàng");
    const idempotencyKey = req.header("Idempotency-Key")?.trim() ?? "";
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(idempotencyKey)) {
      return badRequest(res, "Thiếu hoặc sai header Idempotency-Key.");
    }
    const body = req.body as unknown;
    const paymentTransactionId = isRecord(body)
      ? body.paymentTransactionId : undefined;
    if (typeof paymentTransactionId !== "string" ||
        !UUID_RE.test(paymentTransactionId)) {
      return badRequest(res, "Xuất vé cần paymentTransactionId hợp lệ.");
    }
    const claim = await supportWrite(staff, "TICKETING", orderId, () =>
      store.claimTicketing({
        orderId,
        staffId: staff.id,
        role: staff.role,
        paymentTransactionId,
        idempotencyKey,
        nowIso: new Date().toISOString(),
      }));
    if (!claim.claimed) {
      // Idempotent replay: return the earlier attempt as-is. The
      // provider is NOT called again — if it is UNKNOWN, reconcile
      // is the only way forward.
      await store.supportAudit(staff.id, "TICKETING", orderId, {
        attemptId: claim.attempt.attemptId,
        paymentTransactionId,
        status: claim.attempt.status,
        duplicate: true,
      });
      res.status(200).json(ticketingView(claim.attempt, true));
      return;
    }
    const attempt = claim.attempt;
    await store.supportAudit(staff.id, "TICKETING", orderId, {
      attemptId: attempt.attemptId,
      paymentTransactionId,
      status: attempt.status,
      duplicate: false,
    });
    const providerInput = {
      attemptId: attempt.attemptId,
      orderId,
      paymentTransactionId,
      passengerCount: attempt.expectedPassengerCount,
      directions: attempt.expectedDirections,
    };
    let result: TicketingAttemptRecord;
    try {
      const issued = await ticketingProvider.issue(providerInput);
      result = issued.outcome === "ISSUED"
        ? await store.completeTicketing({
            orderId, staffId: staff.id, role: staff.role,
            attemptId: attempt.attemptId,
            documents: issued.documents,
            source: "ISSUE",
            nowIso: new Date().toISOString(),
          })
        : await store.markTicketingFailed({
            orderId, staffId: staff.id, role: staff.role,
            attemptId: attempt.attemptId,
            reason: issued.reason,
            nowIso: new Date().toISOString(),
          });
    } catch {
      // Timeout / provider error: outcome unproven. Never guess,
      // never retry issue — UNKNOWN blocks re-initiation until
      // reconcile queries the provider by attempt reference. The
      // error itself is not logged with any provider payload.
      result = await store.markTicketingUnknown({
        orderId, staffId: staff.id, role: staff.role,
        attemptId: attempt.attemptId,
        reason: "PROVIDER_TIMEOUT",
        nowIso: new Date().toISOString(),
      });
    }
    await store.supportAudit(staff.id, "TICKETING", orderId, {
      attemptId: result.attemptId,
      paymentTransactionId,
      status: result.status,
      documentCount: result.documents.length,
      duplicate: false,
    });
    res.status(ticketingStatusCode(result, false))
      .json(ticketingView(result, false));
  }));

  app.post("/api/v1/support/orders/:orderId/ticketing/reconcile", wrap(async (req, res) => {
    if (ticketingMode !== "fake") {
      return fail(res, 404, "NOT_FOUND", "Đường dẫn không tồn tại.");
    }
    const staff = await requireSupport(req, res);
    if (!staff) return;
    const orderId = String(req.params.orderId);
    if (!UUID_RE.test(orderId)) throw errNotFound("Đơn hàng");
    const body = req.body as unknown;
    const attemptId = isRecord(body) ? body.attemptId : undefined;
    if (attemptId !== undefined &&
        (typeof attemptId !== "string" || !UUID_RE.test(attemptId))) {
      return badRequest(res, "attemptId không hợp lệ.");
    }
    const attempt = await supportWrite(
      staff, "TICKETING_RECONCILE", orderId, () =>
        store.getTicketingAttempt(orderId, staff.id, staff.role, attemptId),
    );
    if (!attempt) throw errNotFound("Lượt xuất vé");
    if (attempt.status === "TICKETED" || attempt.status === "FAILED") {
      // Already proven either way: no provider call, no re-issue.
      await store.supportAudit(staff.id, "TICKETING_RECONCILE", orderId, {
        attemptId: attempt.attemptId,
        status: attempt.status,
        duplicate: true,
      });
      res.status(200).json(ticketingView(attempt, true));
      return;
    }
    // Timeout rule: query the provider by attempt reference FIRST.
    // Reconcile never calls issue(); only a definitive NOT_ISSUED
    // frees a fresh initiation, and only a verified full document
    // set tickets the order.
    let result: TicketingAttemptRecord;
    try {
      const reconciled = await ticketingProvider.reconcile({
        attemptId: attempt.attemptId,
        orderId,
        paymentTransactionId: attempt.paymentTransactionId,
        passengerCount: attempt.expectedPassengerCount,
        directions: attempt.expectedDirections,
      });
      if (reconciled.outcome === "ISSUED") {
        result = await store.completeTicketing({
          orderId, staffId: staff.id, role: staff.role,
          attemptId: attempt.attemptId,
          documents: reconciled.documents,
          source: "RECONCILE",
          nowIso: new Date().toISOString(),
        });
      } else if (reconciled.outcome === "NOT_ISSUED") {
        result = await store.markTicketingFailed({
          orderId, staffId: staff.id, role: staff.role,
          attemptId: attempt.attemptId,
          reason: "RECONCILE_NOT_ISSUED",
          nowIso: new Date().toISOString(),
        });
      } else {
        result = await store.markTicketingUnknown({
          orderId, staffId: staff.id, role: staff.role,
          attemptId: attempt.attemptId,
          reason: "RECONCILE_UNKNOWN",
          nowIso: new Date().toISOString(),
        });
      }
    } catch {
      result = await store.markTicketingUnknown({
        orderId, staffId: staff.id, role: staff.role,
        attemptId: attempt.attemptId,
        reason: "RECONCILE_UNKNOWN",
        nowIso: new Date().toISOString(),
      });
    }
    await store.supportAudit(staff.id, "TICKETING_RECONCILE", orderId, {
      attemptId: result.attemptId,
      status: result.status,
      documentCount: result.documents.length,
      duplicate: false,
    });
    res.status(result.status === "UNKNOWN" ? 202 : 200)
      .json(ticketingView(result, false));
  }));

  app.use((_req, res) => fail(res, 404, "NOT_FOUND", "Đường dẫn không tồn tại."));
  // Every error leaves as JSON {code,message,traceId,action,retryable} —
  // never Express' default HTML/stack (FE error parsing depends on it).
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as { type?: string; status?: number; statusCode?: number };
    if (e.type === "entity.too.large" || e.status === 413 || e.statusCode === 413) {
      return fail(res, 413, "PAYLOAD_TOO_LARGE", "Nội dung gửi lên quá lớn.");
    }
    if (e.type === "entity.parse.failed" || err instanceof SyntaxError || e.status === 400) {
      return fail(res, 400, "VALIDATION_ERROR", "Nội dung gửi lên không phải JSON hợp lệ.");
    }
    // OTA-027: log the traceId (not the customer) and mask emails / long
    // digit runs in case the message ever carries one.
    console.error(
      "[api] unhandled error",
      JSON.stringify({ traceId: traceIdOf(res), message: redactText(err instanceof Error ? err.message : String(err)) }),
    );
    return fail(res, 500, "INTERNAL_ERROR", "Hệ thống gặp sự cố, vui lòng thử lại.", "RETRY", true);
  });

  return app;
}
