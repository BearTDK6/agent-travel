/**
 * Hold outbox consumer (demo S0, FakeFlightProvider semantics).
 *
 * Durable state lives in PostgreSQL tables created by the api migrations:
 *   hold_commands(id, order_id, client_ref UNIQUE, scenario, status,
 *                 attempts, created_at, updated_at)
 *   orders(id, order_code, session_id, status, hold_code, hold_until,
 *          scenario, total_price_vnd, created_at, updated_at)
 *   order_events(seq, order_id, type, payload, created_at) — OTA-029:
 *   every hold outcome writes its event (BOOK_HELD / BOOK_UNKNOWN /
 *   BOOK_RECONCILED) in the same transaction as the status change.
 *
 * State machine for a hold command:
 *   PENDING --claim--> DISPATCHING --success------> DONE   (order HELD)
 *                                  --lost-response-> UNKNOWN (order UNKNOWN)
 *                                  --rejected------> DONE   (order REJECTED)
 *   UNKNOWN --reconcile after ~5s by client_ref---> DONE   (order HELD)
 *   DISPATCHING stale >30s (worker died mid-flight) is reconciled exactly
 *   like UNKNOWN: never re-dispatch, look the hold up by client_ref.
 *   DONE is terminal and is never processed again, so a restart cannot
 *   double-book.
 *
 * OTA-032 (#33): the reconcile lookup itself is bounded. An inconclusive
 * lookup (provider cannot confirm or deny the reference yet) counts
 * reconcile_attempts and reschedules with backoff; at
 * MAX_RECONCILE_ATTEMPTS the command is ESCALATED and the order moves to
 * SUPPORT_REVIEW for a human — the worker never re-sends Book and never
 * loops forever. Dispatching a hold also takes a payment lock
 * (orders.payment_lock_expires_at = hold deadline); HELD/UNKNOWN orders
 * past it are expired (EXPIRED) so payment/re-booking is not locked
 * forever. See docs/lost-response.md.
 *
 * OTA-030 (#31): the provider confirmation is modelled by confirmHold()
 * (the seam a real Airdata adapter replaces): it returns the provider
 * booking reference (PNR), the confirmed total and the price delta, or a
 * rejection. Every outcome is stored on the order (pnr,
 * booked_total_price_vnd, price_delta_vnd) and written to the
 * reconciliation_log in the SAME transaction as the status change —
 * the log stores only sha256 of the reference, never the PNR / hold
 * code itself (see docs/booking-reconciliation.md).
 *
 * Two-phase outbox (#125): the claim transaction commits DISPATCHING
 * + attempts + payment lock BEFORE the provider call, the call runs
 * outside any transaction (client_ref is the idempotency key), and
 * the outcome is recorded in a second transaction. A crash after
 * claim-commit — before, during or after the provider call — leaves
 * a durable DISPATCHING row that the stale-DISPATCHING reconcile
 * above resolves by client_ref; it can never roll back to PENDING
 * and re-send Book.
 */
import { createHash, randomUUID } from "node:crypto";
import { aggregateLegStatus, paymentBlockedFor, type ProviderLeg } from "./legs.js";
import {
  decryptField, enqueueAwaitingPaymentNotification,
  enqueueHeldNotifications, enqueueNotification, isProviderPaidStatus,
} from "./notify.js";
import {
  AirdataDevBookProvider, type AirdataBookInput,
  type ProviderPaymentInstructions,
} from "./airdata.js";
import { resolveAirdataConfig, resolveProviderMode } from "./provider-mode.js";

export type { LegDirection, LegStatus, ProviderLeg } from "./legs.js";
export type { ProviderPaymentInstructions } from "./airdata.js";

export const HOLD_DURATION_MS = 2 * 60 * 60 * 1000; // hold_until = now + 2h

/** #333: gateway money already recorded for an order (same set as
 *  #331 notify) — reconciliation notes must gate on it exactly like
 *  provider QR money, or staff read "chưa thanh toán" for an order
 *  our own gateway already collected and may collect again.
 *  `alias` is the orders table alias in the enclosing query. */
const recordedPaymentSql = (alias: string) =>
  `EXISTS (SELECT 1 FROM payment_transactions pt
           WHERE pt.order_id = ${alias}.id
             AND pt.status IN ('PAID', 'LATE_PAID', 'REFUNDED'))
     AS recorded_payment`;

/** #171: resolve the hold deadline a provider reported.
 *  - string: the provider deadline (Airdata `timeHold`) — use as-is.
 *  - null: the provider explicitly has no deadline (PNR issued after
 *    QR payment but `timeHold` missing/unparseable) — keep null,
 *    never invent one; a null payment lock never expires the order.
 *  - undefined: the fake provider, which reports no deadline field —
 *    the fixed demo window applies. */
export function providerHoldDeadline(
  holdUntil: string | null | undefined,
  now: Date,
): Date | null {
  if (holdUntil === undefined) return new Date(now.getTime() + HOLD_DURATION_MS);
  if (holdUntil === null) return null;
  const parsed = new Date(holdUntil);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** #171: pay-by deadline for an unpaid provider draft. Only an
 *  explicit, parseable provider `timeHold` counts — unlike a held
 *  order there is no fake fixed window to fall back to, so
 *  null/undefined/invalid all stay null (never invent a deadline
 *  the QR panel/notify would enforce against the customer). */
export function awaitingPaymentDeadline(
  holdUntil: string | null | undefined,
): Date | null {
  if (!holdUntil) return null;
  const parsed = new Date(holdUntil);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
export const RECONCILE_AFTER_MS = 5_000; // UNKNOWN -> reconcile after ~5s
export const STALE_DISPATCHING_MS = 30_000; // DISPATCHING older than this is stale
/** OTA-032: inconclusive reconcile lookups allowed before support. */
export const MAX_RECONCILE_ATTEMPTS = 5;
/** OTA-032: first inconclusive-lookup backoff; doubles per attempt. */
export const RECONCILE_BACKOFF_BASE_MS = 5_000;

/** OTA-032: delay before reconcile lookup number `attempt` (1-based). */
export function reconcileBackoffMs(attempt: number): number {
  return RECONCILE_BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1);
}

/** #171: how often the worker re-reads an AWAITING_PAYMENT order from
 *  the provider on its own. The customer may scan the QR and close the
 *  page — without this, nobody queues a retrieve and the order can sit
 *  AWAITING_PAYMENT after the airline already took the money and
 *  issued a PNR. Bounded: only orders created within 48h, and only
 *  until 2h past the provider deadline (late payments right after the
 *  deadline are still caught; older expired orders belong to the
 *  support discrepancy queue, not an endless provider poll). */
export const AWAITING_PAYMENT_AUTO_RETRIEVE_INTERVAL_MS = 60_000;
export const AWAITING_PAYMENT_AUTO_RETRIEVE_MAX_AGE_MS = 48 * 60 * 60 * 1000;
export const AWAITING_PAYMENT_AUTO_RETRIEVE_DEADLINE_GRACE_MS = 2 * 60 * 60 * 1000;

export interface AwaitingPaymentAutoRetrieveCandidate {
  status: string;
  providerBookingCode: string | null;
  createdAt: Date | string | null;
  lastRetrievedAt: Date | string | null;
  payBy: Date | string | null;
  holdUntil: Date | string | null;
}

function parseTimeMs(value: Date | string | null): number | null {
  if (value === null) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** #171: is this order due an automatic provider re-read? A missing or
 *  unparseable provider deadline never invents one — the order is
 *  still re-read on the interval inside the 48h window. */
export function awaitingPaymentAutoRetrieveDue(
  candidate: AwaitingPaymentAutoRetrieveCandidate,
  now: Date,
): boolean {
  if (candidate.status !== "AWAITING_PAYMENT") return false;
  if (!candidate.providerBookingCode?.trim()) return false;
  const createdMs = parseTimeMs(candidate.createdAt);
  if (createdMs === null) return false;
  if (now.getTime() - createdMs > AWAITING_PAYMENT_AUTO_RETRIEVE_MAX_AGE_MS) {
    return false;
  }
  const deadlineMs = parseTimeMs(candidate.payBy) ?? parseTimeMs(candidate.holdUntil);
  if (
    deadlineMs !== null &&
    now.getTime() - deadlineMs > AWAITING_PAYMENT_AUTO_RETRIEVE_DEADLINE_GRACE_MS
  ) {
    return false;
  }
  // Never retrieved: the book response itself is the last provider
  // read, so the interval runs from order creation.
  const lastMs =
    candidate.lastRetrievedAt === null
      ? createdMs
      : parseTimeMs(candidate.lastRetrievedAt);
  if (
    lastMs === null ||
    now.getTime() - lastMs < AWAITING_PAYMENT_AUTO_RETRIEVE_INTERVAL_MS
  ) {
    return false;
  }
  return true;
}

export type HoldScenario = "success" | "lost-response" | (string & {});

export interface HoldCommandRow {
  id: string;
  order_id: string;
  client_ref: string;
  scenario: string | null;
  status: string;
  attempts: number;
  /** OTA-032: inconclusive reconcile lookups so far (not Book sends). */
  reconcile_attempts?: number;
}

export interface QueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

/** Minimal structural subset of pg's Pool/PoolClient, so tests can mock it. */
export interface DbClient {
  query<Row = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<Row>>;
  release(): void;
}

export interface Db {
  connect(): Promise<DbClient>;
}

export type ProcessOutcome =
  | { action: "idle" }
  | {
      action:
        | "held"
        /** #162: Airdata draft order created, awaiting payment. */
        | "awaiting-payment"
        /** OTA-043: some legs held, some refused — payment blocked. */
        | "partial"
        | "unknown"
        | "reconciled"
        | "rejected"
        /** OTA-032: lookup inconclusive, next one scheduled (backoff). */
        | "reconcile-pending"
        /** OTA-032: lookup attempts exhausted — support owns the order. */
        | "escalated"
        /** OTA-032: payment lock / hold deadline passed unpaid. */
        | "expired";
      commandId: string;
      orderId: string;
      scenario: string | null;
      attempts: number;
      reconcileAttempts?: number;
    }
  /** OTA-031 (TC-25): a retrieve request was resolved. "retrieved" =
   *  a newer provider state was applied; "retrieve-stale" = already
   *  current / older than stored / late rejection for a HELD order
   *  (nothing overwritten); "retrieve-skipped" = no provider outcome
   *  to read yet (or the order is gone). */
  | {
      action: "retrieved" | "retrieve-stale" | "retrieve-skipped";
      retrieveId: string;
      orderId: string;
      scenario: string | null;
    };

// Unambiguous charset: no I/L/O/0/1, so a hold code read over the phone or
// off a TV screen cannot be mistyped.
const HOLD_CODE_CHARSET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const HOLD_CODE_PREFIX = "MUSE";
export const HOLD_CODE_SUFFIX_LENGTH = 6;

/**
 * Deterministic hold code for a client_ref: 'MUSE' + 6 chars derived from
 * sha256(client_ref). Reconciling (or re-running after a restart) therefore
 * always reproduces the same code instead of minting a second hold.
 */
export function holdCodeFor(clientRef: string): string {
  const digest = createHash("sha256").update(clientRef, "utf8").digest();
  let suffix = "";
  for (let i = 0; i < HOLD_CODE_SUFFIX_LENGTH; i += 1) {
    suffix += HOLD_CODE_CHARSET[digest[i] % HOLD_CODE_CHARSET.length];
  }
  return HOLD_CODE_PREFIX + suffix;
}

/**
 * OTA-030: deterministic fake PNR for a client_ref — 6 chars from
 * sha256("pnr:" + client_ref), so it never collides with the hold code
 * (different domain separator) and a reconcile reproduces the same PNR
 * instead of minting a second booking. A real provider returns its own
 * PNR here; this function is the fake stand-in (see confirmHold).
 */
export function pnrFor(clientRef: string): string {
  const digest = createHash("sha256").update(`pnr:${clientRef}`, "utf8").digest();
  let pnr = "";
  for (let i = 0; i < 6; i += 1) {
    pnr += HOLD_CODE_CHARSET[digest[i] % HOLD_CODE_CHARSET.length];
  }
  return pnr;
}

/**
 * OTA-030: sha256 of a booking reference for the reconciliation log.
 * The log stores only this hash — matching a provider record means
 * hashing the provider-side reference, never reading a usable PNR
 * out of the log.
 */
export function referenceHash(reference: string): string {
  return createHash("sha256").update(reference, "utf8").digest("hex");
}

/** Mirror of the api's roundToThousand — the worker owns no api code. */
function roundToThousand(vnd: number): number {
  return Math.round(vnd / 1000) * 1000;
}

/** OTA-030: fare ×1.08 on a book-time price move — same factor as the
 *  quote-time move (docs/pricing-rules.md); the service fee never moves. */
export const PRICE_CHANGE_FACTOR = 1.08;

export interface ConfirmHoldResult {
  outcome: "held" | "rejected" | "unknown" | "partial" | "awaiting-payment";
  /** #162: provider draft booking code (awaiting-payment). */
  providerBookingCode?: string | null;
  /** #171: provider paymentStatus (Airdata QR); fake omits it. */
  providerPaymentStatus?: string | null;
  /** #171: provider QR payment instructions; fake omits it. */
  providerPaymentInstructions?: ProviderPaymentInstructions | null;
  /** #162: provider hold deadline when actually held by Airdata. */
  holdUntil?: string | null;
  /** Provider booking reference (PNR). Only for held outcomes. */
  pnr: string | null;
  /** Total the provider confirmed. Only for held outcomes. */
  confirmedTotalVnd: number | null;
  /** confirmedTotalVnd − order total. Only for held outcomes. */
  priceDeltaVnd: number | null;
  /** Machine-readable reason for a rejection (null otherwise). */
  reason: string | null;
  /** OTA-043: per-direction provider state. One outbound leg for
   *  one-way outcomes; outbound+return for a partial. */
  legs: ProviderLeg[];
}

/** OTA-043: how far the fake schedule-change moves the departure. */
export const SCHEDULE_CHANGE_OFFSET_MINUTES = 90;

/**
 * OTA-RT-01 (#160): what the worker needs to know about the order's
 * trip shape, read from orders.offer JSON (offer.tripType +
 * offer.legs + selectedPackage.directionPrices). Optional everywhere:
 * omitted = legacy one-way order, exactly the pre-RT behaviour.
 */
export interface HoldTripContext {
  tripType?: "OW" | "RT";
  legs?: { direction: "outbound" | "return"; departureAt?: string | null }[];
  directionPrices?: { direction: "outbound" | "return"; totalPriceVnd: number }[];
}

/** Parse a HoldTripContext out of a stored offer snapshot (defensive:
 *  legacy offers have no legs/directionPrices and read as OW). */
export function tripContextFromOffer(offer: unknown): HoldTripContext {
  if (!offer || typeof offer !== "object") return {};
  const o = offer as Record<string, unknown>;
  const legs = Array.isArray(o.legs)
    ? o.legs.flatMap((l) => {
        if (!l || typeof l !== "object") return [];
        const leg = l as Record<string, unknown>;
        if (leg.direction !== "outbound" && leg.direction !== "return") return [];
        return [{
          direction: leg.direction as "outbound" | "return",
          departureAt: typeof leg.departureAt === "string" ? leg.departureAt : null,
        }];
      })
    : undefined;
  const selected = o.selectedPackage && typeof o.selectedPackage === "object"
    ? (o.selectedPackage as Record<string, unknown>)
    : null;
  const directionPrices = selected && Array.isArray(selected.directionPrices)
    ? selected.directionPrices.flatMap((d) => {
        if (!d || typeof d !== "object") return [];
        const dp = d as Record<string, unknown>;
        if ((dp.direction !== "outbound" && dp.direction !== "return") ||
            typeof dp.totalPriceVnd !== "number") return [];
        return [{
          direction: dp.direction as "outbound" | "return",
          totalPriceVnd: dp.totalPriceVnd,
        }];
      })
    : undefined;
  return {
    tripType: o.tripType === "RT" ? "RT" : "OW",
    ...(legs && legs.length > 0 ? { legs } : {}),
    ...(directionPrices && directionPrices.length > 0 ? { directionPrices } : {}),
  };
}

type Direction = "outbound" | "return";

function isRoundTrip(trip?: HoldTripContext): boolean {
  return trip?.tripType === "RT" ||
    (trip?.legs?.some((l) => l.direction === "return") ?? false);
}

/** Pure fare of one direction: directionPrices when known, else the
 *  whole fare on outbound (OW / legacy) and unknown on return. */
function directionTotalVnd(
  direction: Direction,
  orderTotalVnd: number,
  serviceFeeVnd: number,
  trip?: HoldTripContext,
): number | null {
  const known = trip?.directionPrices?.find((d) => d.direction === direction);
  if (known) return known.totalPriceVnd;
  return direction === "outbound" ? orderTotalVnd - serviceFeeVnd : null;
}

interface LegSpec {
  direction: Direction;
  status: ProviderLeg["status"];
  reason?: string | null;
  scheduleChanged?: boolean;
  /** Price-change: scale this leg's pure fare by PRICE_CHANGE_FACTOR. */
  scaleFare?: boolean;
}

/**
 * Build provider legs with deterministic per-direction PNR/hold code.
 * RT: pnrFor/holdCodeFor(clientRef + ":outbound" | ":return"), the
 * order-level pnr/hold_code mirror outbound. OW keeps the pre-RT
 * pnrFor/holdCodeFor(clientRef) — except the partial scenarios, whose
 * outbound PNR has always been pnrFor(clientRef + ":outbound").
 * Only HELD legs carry pnr/holdCode; totalPriceVnd is recorded
 * whenever the direction fare is known.
 */
function buildLegs(
  clientRef: string,
  specs: LegSpec[],
  orderTotalVnd: number,
  serviceFeeVnd: number,
  trip?: HoldTripContext,
): ProviderLeg[] {
  const rt = isRoundTrip(trip);
  const partial = specs.length > 1 && specs.some((l) => l.status !== "HELD");
  return specs.map((spec) => {
    const held = spec.status === "HELD";
    const pnrRef = rt || partial ? `${clientRef}:${spec.direction}` : clientRef;
    const holdRef = rt ? `${clientRef}:${spec.direction}` : clientRef;
    const fare = directionTotalVnd(spec.direction, orderTotalVnd, serviceFeeVnd, trip);
    return {
      direction: spec.direction,
      status: spec.status,
      pnr: held ? pnrFor(pnrRef) : null,
      holdCode: held ? holdCodeFor(holdRef) : null,
      totalPriceVnd: fare === null
        ? null
        : spec.scaleFare
          ? roundToThousand(fare * PRICE_CHANGE_FACTOR)
          : fare,
      departureAt:
        trip?.legs?.find((l) => l.direction === spec.direction)?.departureAt ?? null,
      reason: spec.reason ?? null,
      scheduleChanged: spec.scheduleChanged ?? false,
      ...(spec.scheduleChanged
        ? { departureOffsetMinutes: SCHEDULE_CHANGE_OFFSET_MINUTES }
        : {}),
    };
  });
}

function directionsFor(scenario: string | null, trip?: HoldTripContext): Direction[] {
  if (scenario === "partial-return-failed" || scenario === "partial-return-unknown" ||
      isRoundTrip(trip)) {
    return ["outbound", "return"];
  }
  return ["outbound"];
}

function heldLegs(
  clientRef: string,
  orderTotalVnd: number,
  serviceFeeVnd: number,
  trip?: HoldTripContext,
): ProviderLeg[] {
  return buildLegs(
    clientRef,
    directionsFor(null, trip).map((direction) => ({ direction, status: "HELD" as const })),
    orderTotalVnd, serviceFeeVnd, trip,
  );
}

/**
 * OTA-030: the provider book-confirmation seam. A real Airdata adapter
 * replaces this function (POST /flights/book → PNR / expiry / confirmed
 * total, or a rejection) — the worker's state machine, events and
 * reconciliation log stay the same. Fake semantics by scenario:
 *   success        → held at the accepted total (delta 0)
 *   price-change   → held, fare ×1.08 (fee unchanged), delta recorded
 *   lost-response  → unknown; the hold may exist, never guess, reconcile
 *   lost-response-unresolved → unknown, and the reconcile lookup stays
 *                    inconclusive too (OTA-032 escalation path)
 *   sold-out       → rejected (seat gone between quote and book)
 *   rejected       → rejected (provider refuses the hold)
 *   partial-return-failed → partial (OTA-043: outbound held on its own
 *                    PNR, return refused — payment blocked, support)
 *   partial-return-unknown → partial (OTA-RT-01: outbound held, return
 *                    outcome unknown — payment blocked, support)
 *   schedule-changed → held, but the departure moved +90m (OTA-043:
 *                    payment blocked until the customer accepts)
 * Any other scenario behaves like success (defensive default).
 * OTA-RT-01: with an RT trip context every outcome carries both legs
 * (success: 2 HELD with distinct PNR/hold code; lost-response: both
 * UNKNOWN; rejected/sold-out: both REJECTED).
 */
export function confirmHold(
  clientRef: string,
  scenario: string | null,
  orderTotalVnd: number,
  serviceFeeVnd: number,
  trip?: HoldTripContext,
): ConfirmHoldResult {
  const directions = directionsFor(scenario, trip);
  const legsFor = (specs: LegSpec[]) =>
    buildLegs(clientRef, specs, orderTotalVnd, serviceFeeVnd, trip);
  if (scenario === "sold-out" || scenario === "rejected") {
    const reason = scenario === "sold-out" ? "SOLD_OUT" : "PROVIDER_REJECTED";
    return {
      outcome: "rejected", pnr: null, confirmedTotalVnd: null,
      priceDeltaVnd: null, reason,
      legs: legsFor(directions.map((direction) => ({
        direction, status: "REJECTED" as const, reason,
      }))),
    };
  }
  if (scenario === "lost-response" || scenario === "lost-response-unresolved") {
    return {
      outcome: "unknown", pnr: null, confirmedTotalVnd: null,
      priceDeltaVnd: null, reason: null,
      legs: legsFor(directions.map((direction) => ({
        direction, status: "UNKNOWN" as const,
      }))),
    };
  }
  if (scenario === "partial-return-failed" || scenario === "partial-return-unknown") {
    // OTA-043 / OTA-RT-01: multi-PNR — outbound held on its own PNR,
    // return refused (or unknown). No confirmed total: the price of a
    // half trip is not a price the customer may pay.
    const returnStatus = scenario === "partial-return-failed" ? "REJECTED" : "UNKNOWN";
    const reason = scenario === "partial-return-failed"
      ? "RETURN_SOLD_OUT" : "RETURN_UNKNOWN";
    const legs = legsFor([
      { direction: "outbound", status: "HELD" },
      { direction: "return", status: returnStatus, reason },
    ]);
    return {
      outcome: "partial",
      pnr: legs[0].pnr,
      confirmedTotalVnd: null,
      priceDeltaVnd: null,
      reason,
      legs,
    };
  }
  if (scenario === "schedule-changed") {
    const legs = legsFor(directions.map((direction) => ({
      direction,
      status: "HELD" as const,
      scheduleChanged: direction === "outbound",
    })));
    return {
      outcome: "held",
      pnr: legs[0].pnr,
      confirmedTotalVnd: orderTotalVnd,
      priceDeltaVnd: 0,
      reason: null,
      legs,
    };
  }
  if (scenario === "price-change") {
    // OTA-RT-01: scale each direction's pure fare; fee charged once,
    // unchanged. OW reduces to the pre-RT formula.
    const legs = legsFor(directions.map((direction) => ({
      direction, status: "HELD" as const, scaleFare: true,
    })));
    const confirmedTotalVnd =
      legs.reduce((sum, l) => sum + (l.totalPriceVnd ?? 0), 0) + serviceFeeVnd;
    return {
      outcome: "held",
      pnr: legs[0].pnr,
      confirmedTotalVnd,
      priceDeltaVnd: confirmedTotalVnd - orderTotalVnd,
      reason: null,
      legs,
    };
  }
  const legs = legsFor(directions.map((direction) => ({
    direction, status: "HELD" as const,
  })));
  return {
    outcome: "held",
    pnr: legs[0].pnr,
    confirmedTotalVnd: orderTotalVnd,
    priceDeltaVnd: 0,
    reason: null,
    legs,
  };
}

export interface RetrieveBookingResult {
  /** The provider has a record for this booking reference. */
  found: boolean;
  /** Provider-side status of the booking right now. "UNKNOWN" only
   *  with found=false (OTA-032: reference not conclusive yet). */
  status: "HELD" | "REJECTED" | "UNKNOWN" | "PARTIAL" | "AWAITING_PAYMENT";
  providerBookingCode?: string | null;
  /** #171: provider paymentStatus (Airdata QR); fake omits it. */
  providerPaymentStatus?: string | null;
  /** #171: provider QR payment instructions; fake omits it. */
  providerPaymentInstructions?: ProviderPaymentInstructions | null;
  holdUntil?: string | null;
  /** Provider booking reference (PNR). Only for held outcomes. */
  pnr: string | null;
  /** Total the provider confirms. Only for held outcomes. */
  confirmedTotalVnd: number | null;
  /** confirmedTotalVnd − order total. Only for held outcomes. */
  priceDeltaVnd: number | null;
  /** Machine-readable reason for a rejection (null otherwise). */
  reason: string | null;
  /**
   * Provider-side last-update of the booking, epoch ms — the version
   * the apply guard compares against the stored retrieve_version.
   * In fake mode the caller passes the hold command's updated_at (the
   * last time the provider state changed); a real Airdata adapter
   * returns the booking's updatedAt instead. It must NOT move when a
   * retrieve is applied — otherwise every later retrieve would look
   * "newer" and the stale guard could never fire.
   */
  sourceVersion: number;
  /** OTA-043: per-direction provider state (see confirmHold). */
  legs: ProviderLeg[];
}

/**
 * OTA-031 (TC-25): the provider retrieve seam — the fake stand-in for
 * Airdata `GET /flights/booking/{bookingCode}?source=` /
 * `POST /flights/booking/bookingCode` (FindPNRRequest { bookingCode,
 * contact }). A real adapter replaces this function; the worker's
 * version guard, events and reconciliation log stay the same. Fake
 * semantics by scenario (same provider truth as confirmHold):
 *   success / price-change → the hold exists (HELD, deterministic PNR)
 *   lost-response          → the hold exists too — the RESPONSE was
 *                             lost, not the booking; retrieve is how a
 *                             lost response is found again (HELD)
 *   sold-out / rejected    → the provider refused the hold (REJECTED)
 * The caller supplies sourceVersion (provider-side last-update); this
 * function never invents one.
 */
export function retrieveBooking(
  clientRef: string,
  scenario: string | null,
  orderTotalVnd: number,
  serviceFeeVnd: number,
  sourceVersion: number,
  trip?: HoldTripContext,
): RetrieveBookingResult {
  if (scenario === "lost-response-unresolved") {
    // OTA-032: the provider cannot confirm or deny this reference yet.
    // found=false — a retrieve must not guess HELD/REJECTED from it.
    return {
      found: false, status: "UNKNOWN", pnr: null, confirmedTotalVnd: null,
      priceDeltaVnd: null, reason: "REFERENCE_INCONCLUSIVE", sourceVersion,
      legs: buildLegs(clientRef,
        directionsFor(scenario, trip).map((direction) => ({
          direction, status: "UNKNOWN" as const,
        })),
        orderTotalVnd, serviceFeeVnd, trip),
    };
  }
  if (scenario === "sold-out" || scenario === "rejected") {
    const reason = scenario === "sold-out" ? "SOLD_OUT" : "PROVIDER_REJECTED";
    return {
      found: true, status: "REJECTED", pnr: null, confirmedTotalVnd: null,
      priceDeltaVnd: null, reason, sourceVersion,
      legs: buildLegs(clientRef,
        directionsFor(scenario, trip).map((direction) => ({
          direction, status: "REJECTED" as const, reason,
        })),
        orderTotalVnd, serviceFeeVnd, trip),
    };
  }
  // Held at the provider — including lost-response, where confirmHold
  // says "unknown" only because the response never arrived. Retrieve
  // resolves that uncertainty from the provider's own record.
  const confirm = confirmHold(clientRef, scenario, orderTotalVnd, serviceFeeVnd, trip);
  if (confirm.outcome === "partial") {
    // OTA-043: provider truth is a half-held trip.
    return {
      found: true,
      status: "PARTIAL",
      pnr: confirm.pnr,
      confirmedTotalVnd: null,
      priceDeltaVnd: null,
      reason: confirm.reason,
      sourceVersion,
      legs: confirm.legs,
    };
  }
  const legs = confirm.outcome === "held"
    ? confirm.legs
    : heldLegs(clientRef, orderTotalVnd, serviceFeeVnd, trip);
  return {
    found: true,
    status: "HELD",
    pnr: legs[0]?.pnr ?? pnrFor(clientRef),
    confirmedTotalVnd: confirm.confirmedTotalVnd ?? orderTotalVnd,
    priceDeltaVnd: confirm.priceDeltaVnd ?? 0,
    reason: null,
    sourceVersion,
    // lost-response confirm says UNKNOWN legs; the provider record
    // found here is HELD, so mirror that, not the lost response.
    legs,
  };
}

export interface ReferenceLookupResult {
  /**
   * held = provider has the hold; rejected = provider refused it;
   * inconclusive = provider cannot confirm or deny the reference yet
   * (OTA-032) — retry the LOOKUP with backoff, never re-send Book.
   */
  outcome: "held" | "rejected" | "inconclusive" | "partial" | "awaiting-payment";
  providerBookingCode?: string | null;
  /** #171: provider paymentStatus (Airdata QR); fake omits it. */
  providerPaymentStatus?: string | null;
  /** #171: provider QR payment instructions; fake omits it. */
  providerPaymentInstructions?: ProviderPaymentInstructions | null;
  /** #171: provider hold deadline (Airdata timeHold) when known. */
  holdUntil?: string | null;
  pnr: string | null;
  confirmedTotalVnd: number | null;
  priceDeltaVnd: number | null;
  reason: string | null;
  /** OTA-043: per-direction provider state (see confirmHold). */
  legs: ProviderLeg[];
}

/**
 * OTA-032 (#33): the reconcile lookup seam — look a possibly-sent hold
 * up by its client reference. This is the ONLY thing the worker does
 * for UNKNOWN / stale-DISPATCHING commands: a process that died after
 * sending must never lead to a second Book. A real Airdata adapter
 * replaces this with GET /flights/booking/{bookingCode} by reference;
 * fake semantics:
 *   lost-response            → held (response lost, hold exists)
 *   lost-response-unresolved → inconclusive every time, so the bounded
 *                              retry + support escalation path runs
 *   sold-out / rejected      → rejected
 *   anything else            → held at the confirmed total
 */
export function lookupByReference(
  clientRef: string,
  scenario: string | null,
  orderTotalVnd: number,
  serviceFeeVnd: number,
  trip?: HoldTripContext,
): ReferenceLookupResult {
  if (scenario === "lost-response-unresolved") {
    return {
      outcome: "inconclusive", pnr: null, confirmedTotalVnd: null,
      priceDeltaVnd: null, reason: "REFERENCE_INCONCLUSIVE",
      legs: buildLegs(clientRef,
        directionsFor(scenario, trip).map((direction) => ({
          direction, status: "UNKNOWN" as const,
        })),
        orderTotalVnd, serviceFeeVnd, trip),
    };
  }
  const confirm = confirmHold(clientRef, scenario, orderTotalVnd, serviceFeeVnd, trip);
  if (confirm.outcome === "rejected") {
    return { outcome: "rejected", pnr: null, confirmedTotalVnd: null, priceDeltaVnd: null, reason: confirm.reason, legs: confirm.legs };
  }
  if (confirm.outcome === "partial") {
    return { outcome: "partial", pnr: confirm.pnr, confirmedTotalVnd: null, priceDeltaVnd: null, reason: confirm.reason, legs: confirm.legs };
  }
  // Held on lookup — including "lost-response": the response was lost,
  // not the hold. confirmHold's unknown has no PNR/total, so fall back
  // to the deterministic PNR and the accepted total.
  const legs = confirm.outcome === "held"
    ? confirm.legs
    : heldLegs(clientRef, orderTotalVnd, serviceFeeVnd, trip);
  return {
    outcome: "held",
    pnr: legs[0]?.pnr ?? pnrFor(clientRef),
    confirmedTotalVnd: confirm.confirmedTotalVnd ?? orderTotalVnd,
    priceDeltaVnd: confirm.priceDeltaVnd ?? 0,
    reason: null,
    legs,
  };
}


/* ------------------------------------------------------------------ */
/* #162: provider seam. The hold state machine below talks to a        */
/* HoldProvider; fake wraps the scenario functions above (unchanged    */
/* behaviour), airdata-dev calls the real Airdata dev API. Book is     */
/* sent once per order either way — UNKNOWN never re-sends.            */
/* ------------------------------------------------------------------ */

export interface ProviderCallContext {
  clientRef: string;
  scenario: string | null;
  orderTotalVnd: number;
  serviceFeeVnd: number;
  trip: HoldTripContext;
  /** Airdata only: server snapshot + stored passengers/contact. */
  booking: AirdataBookInput | null;
  /** Airdata only: draft booking code once known (retrieve key). */
  providerBookingCode: string | null;
}

export interface HoldProvider {
  /** True when the worker must load snapshot/passengers/contact. */
  needsBookingInput: boolean;
  book(ctx: ProviderCallContext): Promise<ConfirmHoldResult>;
  lookup(ctx: ProviderCallContext): Promise<ReferenceLookupResult>;
  retrieve(
    ctx: ProviderCallContext & { sourceVersion: number },
  ): Promise<RetrieveBookingResult>;
}

export const fakeHoldProvider: HoldProvider = {
  needsBookingInput: false,
  async book(ctx) {
    return confirmHold(ctx.clientRef, ctx.scenario, ctx.orderTotalVnd, ctx.serviceFeeVnd, ctx.trip);
  },
  async lookup(ctx) {
    return lookupByReference(ctx.clientRef, ctx.scenario, ctx.orderTotalVnd, ctx.serviceFeeVnd, ctx.trip);
  },
  async retrieve(ctx) {
    return retrieveBooking(
      ctx.clientRef, ctx.scenario, ctx.orderTotalVnd, ctx.serviceFeeVnd,
      ctx.sourceVersion, ctx.trip,
    );
  },
};

function airdataLegs(
  ctx: ProviderCallContext,
  status: ProviderLeg["status"],
  reason: string | null = null,
): ProviderLeg[] {
  return directionsFor(null, ctx.trip).map((direction) => ({
    direction,
    status,
    pnr: null,
    holdCode: null,
    totalPriceVnd: directionTotalVnd(direction, ctx.orderTotalVnd, ctx.serviceFeeVnd, ctx.trip),
    departureAt: ctx.trip.legs?.find((l) => l.direction === direction)?.departureAt ?? null,
    reason,
    scheduleChanged: false,
  }));
}

function expectedFlightNumbers(booking: AirdataBookInput | null): string[] {
  const snap = booking?.snapshot as { itineraries?: unknown } | null;
  if (!snap || !Array.isArray(snap.itineraries)) return [];
  const numbers: string[] = [];
  for (const it of snap.itineraries as Record<string, unknown>[]) {
    const segments = Array.isArray(it.segments) ? it.segments : [];
    for (const seg of segments as Record<string, unknown>[]) {
      if (typeof seg.flightNumber === "string") numbers.push(seg.flightNumber);
    }
  }
  return numbers;
}

/** Airdata dev provider (#162): book creates a draft awaiting
 *  payment; lookup/retrieve read it back by bookingCode. Without a
 *  known bookingCode a lookup is inconclusive — Airdata takes no
 *  client reference of ours, so a lost book response can only be
 *  resolved by support/partner, never by re-sending Book. */
export function airdataHoldProvider(
  client: AirdataDevBookProvider,
): HoldProvider {
  const retrieveCtx = (ctx: ProviderCallContext) => ({
    orderTotalVnd: ctx.orderTotalVnd,
    serviceFeeVnd: ctx.serviceFeeVnd,
    expectedPassengerCount: ctx.booking?.passengers.length,
    expectedFlightNumbers: expectedFlightNumbers(ctx.booking),
  });
  return {
    needsBookingInput: true,
    async book(ctx) {
      if (!ctx.booking) {
        return {
          outcome: "unknown", pnr: null, confirmedTotalVnd: null,
          priceDeltaVnd: null, reason: "MISSING_PROVIDER_SNAPSHOT",
          legs: airdataLegs(ctx, "UNKNOWN", "MISSING_PROVIDER_SNAPSHOT"),
        };
      }
      const result = await client.book(ctx.booking);
      if (result.kind === "rejected") {
        return {
          outcome: "rejected", pnr: null, confirmedTotalVnd: null,
          priceDeltaVnd: null, reason: result.reason,
          // #171: PAID-then-cancelled keeps its payment evidence.
          providerBookingCode: result.bookingCode ?? null,
          providerPaymentStatus: result.paymentStatus,
          legs: airdataLegs(ctx, "REJECTED", result.reason),
        };
      }
      if (result.kind === "unknown") {
        return {
          outcome: "unknown", pnr: null, confirmedTotalVnd: null,
          priceDeltaVnd: null, reason: result.reason,
          legs: airdataLegs(ctx, "UNKNOWN", result.reason),
        };
      }
      const held = result.kind === "held";
      const legs = airdataLegs(ctx, held ? "HELD" : "AWAITING_PAYMENT");
      if (held) {
        for (const leg of legs) {
          leg.pnr = result.pnr;
          leg.holdCode = result.bookingCode;
        }
      }
      return {
        outcome: held ? "held" : "awaiting-payment",
        pnr: result.pnr,
        providerBookingCode: result.bookingCode,
        providerPaymentStatus: result.paymentStatus,
        providerPaymentInstructions: result.paymentInstructions,
        holdUntil: result.holdUntil,
        confirmedTotalVnd: result.bookedTotalVnd,
        priceDeltaVnd: result.priceDeltaVnd,
        reason: null,
        legs,
      };
    },
    async lookup(ctx) {
      if (!ctx.providerBookingCode) {
        return {
          outcome: "inconclusive", pnr: null, confirmedTotalVnd: null,
          priceDeltaVnd: null, reason: "REFERENCE_INCONCLUSIVE",
          legs: airdataLegs(ctx, "UNKNOWN", "REFERENCE_INCONCLUSIVE"),
        };
      }
      const result = await client.retrieve(ctx.providerBookingCode, retrieveCtx(ctx));
      if (!result.found || result.kind === "inconclusive") {
        return {
          outcome: "inconclusive", pnr: null, confirmedTotalVnd: null,
          priceDeltaVnd: null, reason: result.reason ?? "REFERENCE_INCONCLUSIVE",
          legs: airdataLegs(ctx, "UNKNOWN", result.reason),
        };
      }
      if (result.kind === "rejected") {
        return {
          outcome: "rejected", pnr: null, confirmedTotalVnd: null,
          priceDeltaVnd: null, reason: result.reason,
          providerBookingCode: result.bookingCode,
          providerPaymentStatus: result.paymentStatus,
          legs: airdataLegs(ctx, "REJECTED", result.reason),
        };
      }
      const held = result.kind === "held";
      const legs = airdataLegs(ctx, held ? "HELD" : "AWAITING_PAYMENT");
      if (held) {
        for (const leg of legs) {
          leg.pnr = result.pnr;
          leg.holdCode = result.bookingCode;
        }
      }
      return {
        outcome: held ? "held" : "awaiting-payment",
        pnr: result.pnr,
        providerBookingCode: result.bookingCode,
        providerPaymentStatus: result.paymentStatus,
        providerPaymentInstructions: result.paymentInstructions,
        holdUntil: result.holdUntil,
        confirmedTotalVnd: result.bookedTotalVnd,
        priceDeltaVnd: result.priceDeltaVnd,
        reason: null,
        legs,
      };
    },
    async retrieve(ctx) {
      if (!ctx.providerBookingCode) {
        return {
          found: false, status: "UNKNOWN", pnr: null,
          confirmedTotalVnd: null, priceDeltaVnd: null,
          reason: "REFERENCE_INCONCLUSIVE", sourceVersion: ctx.sourceVersion,
          legs: airdataLegs(ctx, "UNKNOWN", "REFERENCE_INCONCLUSIVE"),
        };
      }
      const result = await client.retrieve(ctx.providerBookingCode, retrieveCtx(ctx));
      if (!result.found || result.kind === "inconclusive") {
        return {
          found: false, status: "UNKNOWN", pnr: null,
          confirmedTotalVnd: null, priceDeltaVnd: null,
          reason: result.reason ?? "REFERENCE_INCONCLUSIVE",
          // Live read failed: keep the caller's version so the
          // stale guard semantics stay with the stored state.
          sourceVersion: ctx.sourceVersion,
          legs: airdataLegs(ctx, "UNKNOWN", result.reason),
        };
      }
      if (result.kind === "rejected") {
        return {
          found: true, status: "REJECTED", pnr: null,
          confirmedTotalVnd: null, priceDeltaVnd: null,
          reason: result.reason, sourceVersion: result.sourceVersion,
          providerBookingCode: result.bookingCode,
          providerPaymentStatus: result.paymentStatus,
          legs: airdataLegs(ctx, "REJECTED", result.reason),
        };
      }
      const held = result.kind === "held";
      const legs = airdataLegs(ctx, held ? "HELD" : "AWAITING_PAYMENT");
      if (held) {
        for (const leg of legs) {
          leg.pnr = result.pnr;
          leg.holdCode = result.bookingCode;
        }
      }
      return {
        found: true,
        status: held ? "HELD" : "AWAITING_PAYMENT",
        pnr: result.pnr,
        providerBookingCode: result.bookingCode,
        providerPaymentStatus: result.paymentStatus,
        providerPaymentInstructions: result.paymentInstructions,
        holdUntil: result.holdUntil,
        confirmedTotalVnd: result.bookedTotalVnd,
        priceDeltaVnd: result.priceDeltaVnd,
        reason: null,
        sourceVersion: result.sourceVersion,
        legs,
      };
    },
  };
}

/** Provider for the current environment (fail-fast on bad config). */
export function holdProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): HoldProvider {
  return resolveProviderMode(env) === "airdata-dev"
    ? airdataHoldProvider(new AirdataDevBookProvider(resolveAirdataConfig(env)))
    : fakeHoldProvider;
}

const RECONCILE_CANDIDATE_SQL = `
  SELECT id, order_id, client_ref, scenario, status, attempts, reconcile_attempts
  FROM hold_commands
  WHERE ((status = 'UNKNOWN' AND updated_at <= $1::timestamptz - ($2::bigint * interval '1 millisecond'))
     OR (status = 'DISPATCHING' AND updated_at <= $1::timestamptz - ($3::bigint * interval '1 millisecond')))
    AND escalated_at IS NULL
    AND (next_reconcile_at IS NULL OR next_reconcile_at <= $1::timestamptz)
  ORDER BY updated_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED`;

/**
 * OTA-032: payment-lock expiry sweep. HELD/UNKNOWN orders whose lock
 * deadline passed unpaid expire instead of locking payment/re-booking
 * forever. SUPPORT_REVIEW is excluded on purpose: support owns those
 * orders and a human decides, the sweep must not pull the rug out.
 */
const EXPIRED_LOCK_CANDIDATE_SQL = `
  SELECT o.id AS order_id, o.status AS order_status, h.id AS command_id,
         h.client_ref, h.scenario, h.attempts, o.provider_payment_status,
         ${recordedPaymentSql("o")}
  FROM orders o
  JOIN hold_commands h ON h.order_id = o.id
  WHERE o.status IN ('HELD', 'UNKNOWN')
    -- OTA-056: never expire a hold while a ticketing attempt is
    -- ISSUING/UNKNOWN — the provider may already hold tickets.
    AND NOT EXISTS (
      SELECT 1 FROM ticketing_attempts t
      WHERE t.order_id = o.id AND t.status IN ('ISSUING', 'UNKNOWN')
    )
    AND o.payment_lock_expires_at IS NOT NULL
    AND o.payment_lock_expires_at <= $1::timestamptz
  ORDER BY o.payment_lock_expires_at ASC
  LIMIT 1
  FOR UPDATE OF o, h SKIP LOCKED`;

const MARK_ORDER_EXPIRED_SQL = `
  UPDATE orders
  SET status = 'EXPIRED', updated_at = $1::timestamptz
  WHERE id = $2 AND status IN ('HELD', 'UNKNOWN')`;

/** OTA-032: inconclusive lookup — count it, schedule the next one. */
const MARK_RECONCILE_INCONCLUSIVE_SQL = `
  UPDATE hold_commands
  SET status = 'UNKNOWN', reconcile_attempts = $2,
      next_reconcile_at = $3::timestamptz, updated_at = $1::timestamptz
  WHERE id = $4`;

/** OTA-032: attempts exhausted — hand the command to support. */
const MARK_COMMAND_ESCALATED_SQL = `
  UPDATE hold_commands
  SET status = 'ESCALATED', reconcile_attempts = $2,
      next_reconcile_at = NULL, escalated_at = $1::timestamptz,
      updated_at = $1::timestamptz
  WHERE id = $3 AND status <> 'TICKETED'`;

/**
 * OTA-032: escalate the order to support and release the payment lock
 * at hand-off (payment_lock_expires_at = now): the customer is not
 * locked forever while a human works the case, and SUPPORT_REVIEW is
 * excluded from the expiry sweep above.
 */
const MARK_ORDER_SUPPORT_REVIEW_SQL = `
  UPDATE orders
  SET status = 'SUPPORT_REVIEW', support_escalated_at = $1::timestamptz,
      payment_lock_expires_at = $1::timestamptz, updated_at = $1::timestamptz
  WHERE id = $2 AND status NOT IN ('HELD', 'TICKETED')`;

/** OTA-032: take the payment lock when the hold is dispatched. */
const TAKE_PAYMENT_LOCK_SQL = `
  UPDATE orders
  SET payment_lock_expires_at = COALESCE(payment_lock_expires_at, $2::timestamptz),
      pay_by = COALESCE(pay_by, $2::timestamptz),
      updated_at = $1::timestamptz
  WHERE id = $3`;

/** #171: the provider issued a PNR but gave no hold deadline
 *  (holdUntil === null). Dispatch already took a fixed-window
 *  payment lock — clear it so no invented deadline can expire the
 *  order or be shown to the customer. */
async function clearInventedDeadline(
  client: DbClient,
  orderId: string,
  now: Date,
): Promise<void> {
  await client.query(
    "UPDATE orders SET pay_by = NULL, payment_lock_expires_at = NULL, updated_at = $1::timestamptz WHERE id = $2",
    [now, orderId],
  );
}

const CLAIM_PENDING_SQL = `
  SELECT id, order_id, client_ref, scenario, status, attempts, reconcile_attempts
  FROM hold_commands
  WHERE status = 'PENDING'
  ORDER BY created_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED`;

const SELECT_ORDER_PRICING_SQL = `
  SELECT total_price_vnd, service_fee_vnd,
         (SELECT count(*) FROM order_passengers WHERE order_id = orders.id) AS passenger_count,
         offer->>'departureAt' AS departure_at,
         offer, hold_until, pay_by
  FROM orders
  WHERE id = $1`;

interface OrderPricing {
  totalPriceVnd: number;
  serviceFeeVnd: number;
  /** OTA-043: passengers per leg (same party on every direction). */
  passengerCount: number;
  /** OTA-043: booked outbound departure from the offer snapshot. */
  departureAt: string | null;
  /** OTA-RT-01: trip shape from orders.offer JSON. */
  trip: HoldTripContext;
  /** OTA-RT-01: already-recorded order deadlines (COALESCE targets),
   *  so leg deadlines mirror the order's, never a fresh guess. */
  holdUntil: Date | null;
  payBy: Date | null;
}

function toDateOrNull(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === "string") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** OTA-RT-01: order-level hold code mirrors the outbound leg. */
function outboundHoldCode(legs: ProviderLeg[], clientRef: string): string {
  return legs.find((l) => l.direction === "outbound")?.holdCode ??
    holdCodeFor(clientRef);
}

async function readOrderPricing(
  client: DbClient,
  orderId: string,
): Promise<OrderPricing> {
  const { rows } = await client.query<{
    total_price_vnd: unknown;
    service_fee_vnd: unknown;
    passenger_count: unknown;
    departure_at: unknown;
    offer?: unknown;
    hold_until?: unknown;
    pay_by?: unknown;
  }>(SELECT_ORDER_PRICING_SQL, [orderId]);
  if (rows.length === 0) throw new Error(`no order ${orderId}`);
  return {
    totalPriceVnd: Number(rows[0].total_price_vnd),
    serviceFeeVnd: Number(rows[0].service_fee_vnd),
    passengerCount: Number(rows[0].passenger_count ?? 0),
    departureAt: typeof rows[0].departure_at === "string" ? rows[0].departure_at : null,
    trip: tripContextFromOffer(rows[0].offer),
    holdUntil: toDateOrNull(rows[0].hold_until),
    payBy: toDateOrNull(rows[0].pay_by),
  };
}

/**
 * OTA-043: upsert the per-direction PNR rows (order_pnrs) in the same
 * transaction as the order status change. departure_at is the current
 * departure (booked + schedule-change offset); previous_departure_at
 * keeps the booked time when the provider moved it.
 */
const UPSERT_ORDER_PNR_SQL = `
  INSERT INTO order_pnrs
    (order_id, direction, status, pnr, passenger_count, departure_at,
     previous_departure_at, schedule_changed, reason, updated_at,
     hold_code, total_price_vnd, hold_until, pay_by)
  VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8, $9,
          $10::timestamptz, $11, $12, $13::timestamptz, $14::timestamptz)
  ON CONFLICT (order_id, direction) DO UPDATE SET
    status = EXCLUDED.status, pnr = EXCLUDED.pnr,
    passenger_count = EXCLUDED.passenger_count,
    departure_at = EXCLUDED.departure_at,
    previous_departure_at = EXCLUDED.previous_departure_at,
    schedule_changed = EXCLUDED.schedule_changed,
    reason = EXCLUDED.reason, updated_at = EXCLUDED.updated_at,
    hold_code = EXCLUDED.hold_code,
    total_price_vnd = EXCLUDED.total_price_vnd,
    hold_until = EXCLUDED.hold_until, pay_by = EXCLUDED.pay_by`;

async function upsertLegs(
  client: DbClient,
  orderId: string,
  legs: ProviderLeg[],
  pricing: Pick<OrderPricing, "passengerCount" | "departureAt"> &
    Partial<Pick<OrderPricing, "holdUntil" | "payBy">>,
  now: Date,
  opts: { holdUntil?: Date | null; payBy?: Date | null } = {},
): Promise<void> {
  const aggregate = aggregateLegStatus(legs);
  // OTA-RT-01 leg deadlines: HELD legs mirror the order deadline;
  // PARTIAL keeps holdUntil on the held leg with payBy null (payment
  // blocked); REJECTED/UNKNOWN legs carry no code/deadline at all.
  // #171: an explicit opts.holdUntil (including null — provider has
  // a PNR but no deadline) wins; only an absent opt falls back to the
  // stored/fixed window.
  const deadline = "holdUntil" in opts
    ? opts.holdUntil ?? null
    : pricing.holdUntil ?? new Date(now.getTime() + HOLD_DURATION_MS);
  const anyScheduleChanged = legs.some((l) => l.scheduleChanged);
  for (const leg of legs) {
    // OTA-RT-01: each direction departs at its own booked time (the
    // return leg no longer inherits the outbound departure).
    const bookedRaw = leg.departureAt ??
      (leg.direction === "outbound" ? pricing.departureAt : null);
    const booked = bookedRaw ? new Date(bookedRaw) : null;
    const bookedValid = booked && !Number.isNaN(booked.getTime()) ? booked : null;
    const offsetMs = (leg.departureOffsetMinutes ?? 0) * 60_000;
    const held = leg.status === "HELD";
    const holdUntil = held && (aggregate === "HELD" || aggregate === "PARTIAL")
      ? deadline : null;
    const payBy = !held || aggregate !== "HELD" || anyScheduleChanged
      ? null
      : "payBy" in opts
        ? opts.payBy ?? null
        : pricing.payBy ?? deadline;
    await client.query(UPSERT_ORDER_PNR_SQL, [
      orderId,
      leg.direction,
      leg.status,
      held ? leg.pnr : null,
      pricing.passengerCount,
      bookedValid ? new Date(bookedValid.getTime() + offsetMs) : null,
      leg.scheduleChanged ? bookedValid : null,
      leg.scheduleChanged,
      leg.reason,
      now,
      held ? leg.holdCode : null,
      leg.totalPriceVnd,
      holdUntil,
      payBy,
    ]);
  }
}


/** #162: load the Airdata book input (server snapshot + decrypted
 *  passengers/contact) — only called when the provider needs it, so
 *  the fake path issues exactly the SQL it always did. */
async function loadBookingInput(
  client: DbClient,
  orderId: string,
  pricing: OrderPricing,
): Promise<{ booking: AirdataBookInput; providerBookingCode: string | null }> {
  const { rows } = await client.query<{
    provider_snapshot: unknown;
    provider_booking_code: string | null;
    contact: { name: string; email: string; phone: string };
  }>(
    "SELECT provider_snapshot, provider_booking_code, contact FROM orders WHERE id = $1",
    [orderId],
  );
  const pax = await client.query<{
    type: string; first_name: string; last_name: string;
    date_of_birth: string; associated_adult_index: number | null;
  }>(
    `SELECT type, first_name, last_name, date_of_birth, associated_adult_index
     FROM order_passengers WHERE order_id = $1 ORDER BY id`,
    [orderId],
  );
  const dec = (v: string): string =>
    typeof v === "string" && v.startsWith("enc:v1:") ? decryptField(v) : v;
  const contact = rows[0]?.contact ?? { name: "", email: "", phone: "" };
  return {
    providerBookingCode: rows[0]?.provider_booking_code ?? null,
    booking: {
      snapshot: rows[0]?.provider_snapshot ?? null,
      passengers: pax.rows.map((r) => ({
        type: r.type as "ADT" | "CHD" | "INF",
        firstName: dec(r.first_name),
        lastName: dec(r.last_name),
        dateOfBirth: dec(r.date_of_birth),
        associatedAdultIndex: r.associated_adult_index ?? null,
      })),
      contact: {
        name: dec(contact.name), email: dec(contact.email), phone: dec(contact.phone),
      },
      orderTotalVnd: pricing.totalPriceVnd,
      serviceFeeVnd: pricing.serviceFeeVnd,
    },
  };
}

/** #171: record the provider paymentStatus in the same transaction
 * as the state it came with. Undefined (fake) writes nothing; a
 * known status overwrites (PENDING_PAYMENT -> PAID after QR).
 * QA #290: a stored PAID-like status is never downgraded — a later
 * FAILED/UNPAID/null read (PAID-then-cancelled) must not erase the
 * payment evidence support and the rejection email rely on, nor
 * re-invite a QR payment. PAID-like set mirrors isProviderPaidStatus
 * in notify.ts (keep the two in step). */
async function recordProviderPaymentStatus(
  client: DbClient, orderId: string,
  status: string | null | undefined,
): Promise<void> {
  if (status === undefined) return;
  await client.query(
    `UPDATE orders SET provider_payment_status = CASE
       WHEN regexp_replace(upper(trim(COALESCE(provider_payment_status, ''))), '[\\s_-]+', '_', 'g')
              IN ('PAID', 'PAID_FULL', 'PAID_IN_FULL', 'FULLY_PAID', 'PAYMENT_IN_FULL', 'SUCCESS', 'SUCCESSFUL', 'PAYMENT_SUCCESS', 'PAYMENT_SUCCESSFUL', 'PAYMENT_PAID', 'PAYMENT_COMPLETED', 'PAYMENT_COMPLETE', 'PAYMENT_DONE', 'COMPLETED', 'COMPLETE', 'DONE', 'SETTLED', 'FULLY_SETTLED', 'PAYMENT_SETTLED')
            AND regexp_replace(upper(trim(COALESCE($2, ''))), '[\\s_-]+', '_', 'g')
              NOT IN ('PAID', 'PAID_FULL', 'PAID_IN_FULL', 'FULLY_PAID', 'PAYMENT_IN_FULL', 'SUCCESS', 'SUCCESSFUL', 'PAYMENT_SUCCESS', 'PAYMENT_SUCCESSFUL', 'PAYMENT_PAID', 'PAYMENT_COMPLETED', 'PAYMENT_COMPLETE', 'PAYMENT_DONE', 'COMPLETED', 'COMPLETE', 'DONE', 'SETTLED', 'FULLY_SETTLED', 'PAYMENT_SETTLED')
         THEN provider_payment_status
       ELSE $2
     END
     WHERE id = $1`,
    [orderId, status],
  );
}

/** #171: record the provider QR payment instructions in the same
 * transaction as the state they came with. Only a non-null value is
 * written — a later read without QR fields (or a failed /order
 * fetch) must never erase the stored QR the traveller still needs. */
async function recordProviderPaymentInstructions(
  client: DbClient, orderId: string,
  instructions: ProviderPaymentInstructions | null | undefined,
): Promise<void> {
  if (!instructions) return;
  await client.query(
    "UPDATE orders SET provider_payment_instructions = $2::jsonb WHERE id = $1",
    [orderId, JSON.stringify(instructions)],
  );
}

/** #162/#171: Airdata draft order awaiting payment. No PNR, no hold
 *  code, payment lock released — the order is explicitly NOT held
 *  and NOT payable through our flow. A provider `timeHold` on the
 *  draft lands in pay_by ($6, explicit only, replace not COALESCE
 *  so the invented dispatch lock never survives as a fake provider
 *  deadline); hold_until stays NULL. Caller commits. */
const MARK_ORDER_AWAITING_PAYMENT_SQL = `
  UPDATE orders
  SET status = 'AWAITING_PAYMENT',
      provider_booking_code = COALESCE(provider_booking_code, $2),
      booked_total_price_vnd = COALESCE(booked_total_price_vnd, $3),
      price_delta_vnd = COALESCE(price_delta_vnd, $4),
      hold_code = NULL,
      hold_until = NULL,
      pay_by = $6::timestamptz,
      payment_lock_expires_at = NULL,
      updated_at = $1::timestamptz
  WHERE id = $5 AND status NOT IN ('HELD', 'TICKETED')`;

async function applyAwaitingPayment(
  client: DbClient,
  input: {
    now: Date; orderId: string; commandId: string;
    scenario: string | null; legs: ProviderLeg[];
    providerBookingCode: string | null;
    providerPaymentStatus?: string | null;
    providerPaymentInstructions?: ProviderPaymentInstructions | null;
    /** #171: provider timeHold on the unpaid draft, if reported. */
    holdUntil?: string | null;
    bookedTotalVnd: number | null; priceDeltaVnd: number | null;
    pricing: OrderPricing;
  },
): Promise<void> {
  await client.query(MARK_ORDER_AWAITING_PAYMENT_SQL, [
    input.now, input.providerBookingCode, input.bookedTotalVnd,
    input.priceDeltaVnd, input.orderId,
    awaitingPaymentDeadline(input.holdUntil),
  ]);
  await recordProviderPaymentStatus(
    client, input.orderId, input.providerPaymentStatus);
  await recordProviderPaymentInstructions(
    client, input.orderId, input.providerPaymentInstructions);
  // #171: read back the recorded paymentStatus — a stored PAID-like
  // value survives a later unpaid response (recordProviderPaymentStatus
  // guard), and the reconciliation note must never claim the draft is
  // still waiting for payment once the provider took the QR money.
  const { rows: paymentRows } = await client.query<{
    provider_payment_status: string | null;
    recorded_payment?: boolean | null;
  }>(
    `SELECT provider_payment_status, pnr, price_mismatch_at,
            schedule_changed_at,
            ${recordedPaymentSql("orders")}
       FROM orders WHERE id = $1`,
    [input.orderId],
  );
  const providerPaid = isProviderPaidStatus(
    paymentRows[0]?.provider_payment_status ?? input.providerPaymentStatus);
  // #333: gateway-collected money gates the note the same way.
  const recordedPayment = paymentRows[0]?.recorded_payment === true;
  await client.query(
    "UPDATE hold_commands SET status = 'DONE', updated_at = $1::timestamptz WHERE id = $2",
    [input.now, input.commandId],
  );
  await upsertLegs(client, input.orderId, input.legs, input.pricing, input.now);
  await client.query(INSERT_EVENT_SQL, [
    input.orderId,
    "BOOK_AWAITING_PAYMENT",
    JSON.stringify({ commandId: input.commandId, scenario: input.scenario }),
  ]);
  await client.query(INSERT_RECONCILIATION_SQL, [
    input.orderId,
    input.commandId,
    "AWAITING_PAYMENT",
    referenceHash(input.providerBookingCode ?? input.commandId),
    input.priceDeltaVnd,
    providerPaid
      ? "Airdata dev đã ghi nhận thanh toán qua QR — chưa xác nhận giữ chỗ/PNR, không thu lại."
      : recordedPayment
        ? "Airdata dev đã tạo đơn nháp — thanh toán đã được ghi nhận qua cổng, chưa xác nhận giữ chỗ/PNR, không thu lại."
        : "Airdata dev đã tạo đơn nháp chờ thanh toán — chưa có PNR/hạn giữ chỗ.",
  ]);
  if (isPriceMismatch(input.priceDeltaVnd)) {
    await applyPriceMismatch(client, {
      now: input.now, orderId: input.orderId, commandId: input.commandId,
      scenario: input.scenario, priceDeltaVnd: input.priceDeltaVnd as number,
    });
  }
  // #171: tell the customer the QR is waiting (dispatch + reconcile
  // both land here) — dedupe keeps re-applies to one notice, and a
  // price mismatch / provider-paid order is never invited to pay.
  await enqueueAwaitingPaymentNotification(client, input.orderId, input.now, {
    paymentBlocked: isPriceMismatch(input.priceDeltaVnd),
  });
}

/**
 * OTA-043: partial hold — outbound PNR kept on the order, payment
 * stopped (pay_by + lock cleared), support owns it from now. The
 * <> 'HELD' guard mirrors the rejection path: a fully held order is
 * never downgraded to partial by a late outcome.
 */
const MARK_ORDER_PARTIAL_SQL = `
  UPDATE orders
  SET status = 'PARTIAL',
      hold_code = COALESCE(hold_code, $2),
      hold_until = COALESCE(hold_until, $3::timestamptz),
      pnr = COALESCE(pnr, $4),
      pay_by = NULL,
      payment_lock_expires_at = NULL,
      support_escalated_at = $1::timestamptz,
      updated_at = $1::timestamptz
  WHERE id = $5 AND status <> 'HELD'`;

/**
 * OTA-043: record a provider schedule change and stop payment until
 * the customer accepts the new departure (support resolves it).
 */
const MARK_SCHEDULE_CHANGED_SQL = `
  UPDATE orders
  SET schedule_changed_at = COALESCE(schedule_changed_at, $1::timestamptz),
      pay_by = NULL,
      payment_lock_expires_at = NULL,
      updated_at = $1::timestamptz
  WHERE id = $2`;

/** OTA-043: shared partial outcome for dispatch + reconcile. Writes
 *  order/command/legs/event/reconciliation/notification — the caller
 *  commits. No ORDER_HELD / reminder: payment is stopped. */
async function applyPartialOutcome(
  client: DbClient,
  input: {
    now: Date;
    orderId: string;
    commandId: string;
    clientRef: string;
    scenario: string | null;
    legs: ProviderLeg[];
    pnr: string | null;
    reason: string | null;
    pricing: OrderPricing;
  },
): Promise<void> {
  const { now } = input;
  await client.query(MARK_ORDER_PARTIAL_SQL, [
    now,
    outboundHoldCode(input.legs, input.clientRef),
    new Date(now.getTime() + HOLD_DURATION_MS),
    input.pnr,
    input.orderId,
  ]);
  await client.query(
    "UPDATE hold_commands SET status = 'DONE', updated_at = $1::timestamptz WHERE id = $2",
    [now, input.commandId],
  );
  await upsertLegs(client, input.orderId, input.legs, input.pricing, now);
  await client.query(INSERT_EVENT_SQL, [
    input.orderId,
    "BOOK_PARTIAL",
    JSON.stringify({ commandId: input.commandId, scenario: input.scenario, reason: input.reason }),
  ]);
  await client.query(INSERT_RECONCILIATION_SQL, [
    input.orderId,
    input.commandId,
    "PARTIAL",
    referenceHash(input.pnr ?? input.clientRef),
    null,
    "Chỉ một chiều được giữ chỗ, chiều còn lại bị từ chối — dừng thanh toán, chuyển hỗ trợ.",
  ]);
  await enqueueNotification(client, input.orderId, "ORDER_PARTIAL", now);
}

/** OTA-043: schedule-change side effects after a HELD write: stop
 *  payment, record the event, notify SCHEDULE_CHANGED (never the
 *  held/reminder pair). Caller commits. */
async function applyScheduleChanged(
  client: DbClient,
  input: { now: Date; orderId: string; commandId: string; scenario: string | null },
): Promise<void> {
  await client.query(MARK_SCHEDULE_CHANGED_SQL, [input.now, input.orderId]);
  await client.query(INSERT_EVENT_SQL, [
    input.orderId,
    "SCHEDULE_CHANGED",
    JSON.stringify({ commandId: input.commandId, scenario: input.scenario }),
  ]);
  await enqueueNotification(client, input.orderId, "SCHEDULE_CHANGED", input.now);
}

/**
 * OTA-044 (#45): record a post-hold price mismatch and stop payment.
 * The `price_mismatch_at IS NULL` guard IS the idempotency: rowCount 1
 * means this call first flagged the order, so only then are the event
 * and notification written — re-applies (reconcile/retrieve/restart)
 * change nothing and never duplicate them. Support is escalated in
 * the same UPDATE (COALESCE keeps an earlier escalation time); the
 * order stays HELD (the hold exists) but pay_by / payment lock are
 * cleared so nothing can be charged at either total until staff
 * resolve the difference with the customer. Returns true when this
 * call flagged the mismatch.
 */
const MARK_PRICE_MISMATCH_SQL = `
  UPDATE orders
  SET price_mismatch_at = COALESCE(price_mismatch_at, $1::timestamptz),
      support_escalated_at = COALESCE(support_escalated_at, $1::timestamptz),
      pay_by = NULL,
      payment_lock_expires_at = NULL,
      updated_at = $1::timestamptz
  WHERE id = $2 AND price_mismatch_at IS NULL`;

/** OTA-044: a confirmed total that differs from the accepted total —
 *  either direction. Null (no confirmed price) and 0 are not a mismatch. */
export function isPriceMismatch(priceDeltaVnd: number | null | undefined): boolean {
  return priceDeltaVnd != null && priceDeltaVnd !== 0;
}

export async function applyPriceMismatch(
  client: DbClient,
  input: {
    now: Date; orderId: string; commandId: string;
    scenario: string | null; priceDeltaVnd: number;
  },
): Promise<boolean> {
  const marked = await client.query(MARK_PRICE_MISMATCH_SQL, [input.now, input.orderId]);
  if (marked.rowCount !== 1) {
    // Already flagged: no duplicate event/notification, but a re-apply
    // path (dispatch/reconcile COALESCE, retrieve) may have written
    // pay_by / payment lock back in — clear them again so the DB
    // invariant "flagged => no payment deadline" always holds.
    await client.query(
      "UPDATE orders SET pay_by = NULL, payment_lock_expires_at = NULL, updated_at = $1::timestamptz WHERE id = $2 AND price_mismatch_at IS NOT NULL",
      [input.now, input.orderId],
    );
    return false;
  }
  await client.query(INSERT_EVENT_SQL, [
    input.orderId,
    "PRICE_MISMATCH_AFTER_HOLD",
    JSON.stringify({
      commandId: input.commandId,
      scenario: input.scenario,
      priceDeltaVnd: input.priceDeltaVnd,
    }),
  ]);
  await enqueueNotification(client, input.orderId, "PRICE_MISMATCH", input.now);
  return true;
}

// COALESCE keeps an already-issued hold_code/hold_until/pnr stable when a
// reconcile re-runs over an order that was in fact held before the crash.
const MARK_ORDER_BOOKED_SQL = `
  UPDATE orders
  SET status = 'HELD',
      hold_code = COALESCE(hold_code, $2),
      hold_until = COALESCE(hold_until, $3::timestamptz),
      pnr = COALESCE(pnr, $4),
      booked_total_price_vnd = COALESCE(booked_total_price_vnd, $5),
      price_delta_vnd = COALESCE(price_delta_vnd, $6),
      payment_lock_expires_at = COALESCE(payment_lock_expires_at, $3::timestamptz),
      pay_by = COALESCE(pay_by, $3::timestamptz),
      updated_at = $1::timestamptz
  WHERE id = $7 AND status <> 'TICKETED'`;

// The <> 'HELD' guard: a hold that was already recorded must never be
// overwritten by a late rejection for the same order.
const MARK_ORDER_REJECTED_SQL = `
  UPDATE orders
  SET status = 'REJECTED', updated_at = $1::timestamptz
  WHERE id = $2 AND status NOT IN ('HELD', 'TICKETED')`;

/**
 * OTA-030: one row of the safe reconciliation log, written in the same
 * transaction as the status change. $4 is sha256 of the reference
 * (referenceHash) — never the PNR / hold code itself.
 */
const INSERT_RECONCILIATION_SQL = `
  INSERT INTO reconciliation_log (order_id, command_id, outcome, reference_hash, price_delta_vnd, note)
  VALUES ($1, $2, $3, $4, $5, $6)`;

/**
 * OTA-029 (#30, TC-18): record a domain event in the same transaction as
 * the state change it describes. Payload carries only the command
 * reference — no hold code, no passenger data.
 */
const INSERT_EVENT_SQL = `
  INSERT INTO order_events (order_id, type, payload)
  VALUES ($1, $2, $3::jsonb)`;

const MARK_ORDER_UNKNOWN_SQL = `
  UPDATE orders
  SET status = 'UNKNOWN', updated_at = $1::timestamptz
  WHERE id = $2 AND status NOT IN ('HELD', 'TICKETED')`;

/** OTA-031 (TC-25): retrieve-request outbox (see docs/retrieve.md). */
/** #171: candidates for an automatic provider re-read. The bounds are
 *  filtered in SQL, mirroring awaitingPaymentAutoRetrieveDue exactly
 *  ($1 = oldest created_at still inside the 48h window, $2 = latest
 *  last-sync still due the 60s interval, $3 = oldest provider deadline
 *  still inside the 2h grace; a missing deadline invents none), so the
 *  LIMIT 20 oldest-first scan can never be starved by stale orders
 *  that are no longer due. The JS predicate re-checks every row and
 *  stays the authority. */
const AWAITING_PAYMENT_AUTO_RETRIEVE_CANDIDATES_SQL = `
  SELECT id, session_id, status, provider_booking_code, created_at,
         last_retrieved_at, pay_by, hold_until
  FROM orders
  WHERE status = 'AWAITING_PAYMENT'
    AND provider_booking_code IS NOT NULL
    AND btrim(provider_booking_code) <> ''
    AND created_at >= $1::timestamptz
    AND COALESCE(last_retrieved_at, created_at) <= $2::timestamptz
    AND (COALESCE(pay_by, hold_until) IS NULL
         OR COALESCE(pay_by, hold_until) >= $3::timestamptz)
  ORDER BY COALESCE(last_retrieved_at, created_at) ASC
  LIMIT 20`;

const ENQUEUE_AUTO_RETRIEVE_SQL = `
  INSERT INTO retrieve_requests (id, order_id, session_id, status, note)
  VALUES ($1, $2, $3, 'PENDING', 'auto:awaiting-payment')
  ON CONFLICT (order_id) WHERE status = 'PENDING' DO NOTHING`;

/** #171: queue an automatic retrieve for due AWAITING_PAYMENT orders.
 *  The partial unique index keeps one PENDING request per order, so
 *  this never duplicates the customer's manual re-check. Runs inside
 *  processOnce's transaction; the claim below then resolves the
 *  oldest pending request (manual or automatic) in the same pass. */
async function enqueueDueAwaitingPaymentRetrieves(
  client: DbClient,
  now: Date,
): Promise<void> {
  const candidates = await client.query<{
    id: string;
    session_id: string;
    status: string;
    provider_booking_code: string | null;
    created_at: Date | string | null;
    last_retrieved_at: Date | string | null;
    pay_by: Date | string | null;
    hold_until: Date | string | null;
  }>(AWAITING_PAYMENT_AUTO_RETRIEVE_CANDIDATES_SQL, [
    new Date(now.getTime() - AWAITING_PAYMENT_AUTO_RETRIEVE_MAX_AGE_MS),
    new Date(now.getTime() - AWAITING_PAYMENT_AUTO_RETRIEVE_INTERVAL_MS),
    new Date(now.getTime() - AWAITING_PAYMENT_AUTO_RETRIEVE_DEADLINE_GRACE_MS),
  ]);
  for (const row of candidates.rows) {
    const due = awaitingPaymentAutoRetrieveDue(
      {
        status: row.status,
        providerBookingCode: row.provider_booking_code,
        createdAt: row.created_at,
        lastRetrievedAt: row.last_retrieved_at,
        payBy: row.pay_by,
        holdUntil: row.hold_until,
      },
      now,
    );
    if (!due) continue;
    await client.query(ENQUEUE_AUTO_RETRIEVE_SQL, [
      randomUUID(),
      row.id,
      row.session_id,
    ]);
  }
}

const CLAIM_RETRIEVE_SQL = `
  SELECT id, order_id, session_id, status, outcome, source_version, note, created_at, updated_at
  FROM retrieve_requests
  WHERE status = 'PENDING'
  ORDER BY created_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED`;

const SELECT_RETRIEVE_ORDER_SQL = `
  SELECT o.id, o.status, o.scenario, o.total_price_vnd, o.service_fee_vnd,
         o.retrieve_version, o.schedule_changed_at, o.price_delta_vnd, o.price_mismatch_at,
         (SELECT count(*) FROM order_passengers WHERE order_id = o.id) AS passenger_count,
         o.offer->>'departureAt' AS departure_at,
         o.offer, o.hold_until, o.pay_by,
         o.provider_booking_code, o.provider_snapshot, o.contact,
         o.provider_payment_status,
         ${recordedPaymentSql("o")},
         h.id AS command_id, h.client_ref,
         h.status AS command_status, h.updated_at AS command_updated_at
  FROM orders o
  LEFT JOIN hold_commands h ON h.order_id = o.id
  WHERE o.id = $1`;

const MARK_RETRIEVE_DONE_SQL = `
  UPDATE retrieve_requests
  SET status = 'DONE', outcome = $2, source_version = $3, note = $4, updated_at = $5::timestamptz
  WHERE id = $1`;

/**
 * OTA-031: version-guarded retrieve apply. The `retrieve_version < $8`
 * clause IS the guard — it makes the update atomic: rowCount 0 means a
 * newer sync already landed between the read and this update (a
 * concurrent retrieve), or the payment-lock expiry sweep committed
 * EXPIRED in between (#124: EXPIRED is terminal, a late retrieve must
 * never resurrect it with a fresh hold deadline), so the caller treats
 * it as stale instead of
 * overwriting. COALESCE keeps an already-recorded hold code / PNR /
 * confirmed total stable when a retrieve only confirms the current state.
 */
const APPLY_RETRIEVED_SQL = `
  UPDATE orders
  SET status = $2,
      hold_code = COALESCE(hold_code, $3),
      hold_until = COALESCE(hold_until, $4::timestamptz),
      pnr = COALESCE(pnr, $5),
      booked_total_price_vnd = COALESCE(booked_total_price_vnd, $6),
      price_delta_vnd = COALESCE(price_delta_vnd, $7),
      retrieve_version = $8,
      payment_lock_expires_at = COALESCE(payment_lock_expires_at, $4::timestamptz),
      pay_by = COALESCE(pay_by, $4::timestamptz),
      last_retrieved_at = $9::timestamptz,
      updated_at = $9::timestamptz
  WHERE id = $1 AND status NOT IN ('TICKETED', 'EXPIRED') AND retrieve_version < $8`;

/** OTA-031: rejection apply — same version guard, plus never downgrade
 *  an order that is already HELD (a hold that exists must not be erased
 *  by a late rejection) and never overwrite EXPIRED (#124). */
const APPLY_RETRIEVED_REJECTED_SQL = `
  UPDATE orders
  SET status = 'REJECTED',
      retrieve_version = $2,
      last_retrieved_at = $3::timestamptz,
      updated_at = $3::timestamptz
  WHERE id = $1 AND status NOT IN ('HELD', 'TICKETED', 'EXPIRED') AND retrieve_version < $2`;

/**
 * OTA-031: mark the hold command DONE once retrieve has confirmed its
 * outcome, so the reconcile branch never re-processes it. updated_at is
 * deliberately NOT touched here: the command's updated_at is the
 * provider-side version clock for this booking (see retrieveBooking) —
 * moving it would make every later retrieve look "newer" and the stale
 * guard could never fire.
 */
/** OTA-043: partial apply — same version guard, never downgrade a
 *  HELD order, never overwrite EXPIRED (#124), payment stopped,
 *  support owns it. */
const APPLY_RETRIEVED_PARTIAL_SQL = `
  UPDATE orders
  SET status = 'PARTIAL',
      hold_code = COALESCE(hold_code, $2),
      hold_until = COALESCE(hold_until, $3::timestamptz),
      pnr = COALESCE(pnr, $4),
      pay_by = NULL,
      payment_lock_expires_at = NULL,
      support_escalated_at = $5::timestamptz,
      retrieve_version = $6,
      last_retrieved_at = $5::timestamptz,
      updated_at = $5::timestamptz
  WHERE id = $1 AND status NOT IN ('HELD', 'TICKETED', 'EXPIRED') AND retrieve_version < $6`;

/** #162/#171: retrieve confirms the Airdata draft still awaits
 *  payment — same version guard; no PNR/deadline is invented. A
 *  reported timeHold ($7) refreshes pay_by; a retrieve that omits
 *  it must not erase the book-time deadline (COALESCE). */
const APPLY_RETRIEVED_AWAITING_SQL = `
  UPDATE orders
  SET status = 'AWAITING_PAYMENT',
      provider_booking_code = COALESCE(provider_booking_code, $2),
      booked_total_price_vnd = COALESCE(booked_total_price_vnd, $3),
      price_delta_vnd = COALESCE(price_delta_vnd, $4),
      hold_code = NULL,
      hold_until = NULL,
      pay_by = COALESCE($7::timestamptz, pay_by),
      payment_lock_expires_at = NULL,
      retrieve_version = $5,
      last_retrieved_at = $6::timestamptz,
      updated_at = $6::timestamptz
  WHERE id = $1 AND status NOT IN ('HELD', 'TICKETED', 'EXPIRED') AND retrieve_version < $5`;

const MARK_COMMAND_DONE_KEEP_VERSION_SQL = `
  UPDATE hold_commands SET status = 'DONE' WHERE id = $1`;

interface RetrieveRequestRow {
  id: string;
  order_id: string;
  session_id: string;
  status: string;
  outcome: string | null;
  source_version: number | null;
  note: string;
  created_at: Date;
  updated_at: Date;
}

interface RetrieveOrderRow {
  id: string;
  status: string;
  scenario: string | null;
  /**
   * pg returns BIGINT columns as strings — the caller coerces these
   * with Number() before any comparison or arithmetic (a string
   * retrieve_version would make `sourceVersion === storedVersion`
   * false even when equal, mislabelling an already-current sync).
   */
  total_price_vnd: number | string;
  service_fee_vnd: number | string;
  retrieve_version: number | string;
  command_id: string | null;
  client_ref: string | null;
  command_status: string | null;
  command_updated_at: Date | string | null;
  /** OTA-043: leg upsert inputs + already-recorded schedule change. */
  passenger_count?: number | string;
  departure_at?: string | null;
  schedule_changed_at?: Date | string | null;
  /** OTA-044: stored delta + mismatch flag, so a retrieve can flag a
   *  legacy HELD order whose delta was recorded before OTA-044. */
  price_delta_vnd?: number | string | null;
  price_mismatch_at?: Date | string | null;
  /** OTA-RT-01: offer snapshot (trip shape) + recorded deadlines. */
  offer?: unknown;
  hold_until?: Date | string | null;
  pay_by?: Date | string | null;
  provider_booking_code?: string | null;
  provider_snapshot?: unknown;
  /** #171: stored provider paymentStatus — a PAID-like value survives
   *  a later unpaid retrieve response, so notes must gate on it too. */
  provider_payment_status?: string | null;
  /** #333: gateway money recorded — notes gate on it like QR money. */
  recorded_payment?: boolean | null;
  contact?: { name: string; email: string; phone: string };
}

/**
 * OTA-031 (TC-25): resolve at most one pending retrieve request. Runs
 * inside processOnce's transaction — it never commits; the caller does.
 * Returns null when there is no pending request.
 *
 * Order of checks (each writes its outcome to the request row):
 *   no order / no hold command / DRAFT|PENDING → NOT_READY, no change
 *   sourceVersion <= stored retrieve_version → STALE + RETRIEVE_STALE
 *   provider REJECTED + stored HELD → STALE (CONFLICT_HELD), no change
 *   otherwise → apply the provider state (guarded UPDATE), event
 *     RETRIEVE_APPLIED, reconciliation row only when the status actually
 *     changed, hold command DONE (version clock untouched).
 */
async function processRetrieve(client: DbClient, now: Date, provider: HoldProvider): Promise<ProcessOutcome | null> {
  const claimed = await client.query<RetrieveRequestRow>(CLAIM_RETRIEVE_SQL);
  if (claimed.rows.length === 0) return null;
  const req = claimed.rows[0];
  const done = async (
    outcome: "APPLIED" | "STALE" | "NOT_READY",
    sourceVersion: number | null,
    note: string,
  ): Promise<void> => {
    await client.query(MARK_RETRIEVE_DONE_SQL, [req.id, outcome, sourceVersion, note, now]);
  };
  const stale = async (
    sourceVersion: number,
    storedVersion: number,
    reason: string,
    note: string,
  ): Promise<{ action: "retrieve-stale"; retrieveId: string; orderId: string; scenario: string | null }> => {
    await client.query(INSERT_EVENT_SQL, [
      req.order_id,
      "RETRIEVE_STALE",
      JSON.stringify({ retrieveId: req.id, sourceVersion, storedVersion, reason }),
    ]);
    await done("STALE", sourceVersion, note);
    return { action: "retrieve-stale", retrieveId: req.id, orderId: req.order_id, scenario: null };
  };

  const loaded = await client.query<RetrieveOrderRow>(SELECT_RETRIEVE_ORDER_SQL, [req.order_id]);
  const order = loaded.rows[0];
  if (!order) {
    await done("NOT_READY", null, "Đơn không còn tồn tại.");
    return { action: "retrieve-skipped", retrieveId: req.id, orderId: req.order_id, scenario: null };
  }
  // No provider outcome to read yet: the hold command has not produced
  // one (DRAFT / PENDING, or book never reached the worker). Close the
  // request instead of queueing forever — the customer retries after
  // the hold resolves.
  if (order.status === "TICKETED") {
    // OTA-056: issued tickets are terminal for hold retrieve — a
    // provider re-read must never downgrade a ticketed order.
    await done("NOT_READY", null, "Đơn đã xuất vé, không đồng bộ lại giữ chỗ.");
    return { action: "retrieve-skipped", retrieveId: req.id, orderId: req.order_id, scenario: order.scenario };
  }
  if (order.status === "EXPIRED") {
    // OTA-032: an expired payment lock is terminal — a late retrieve
    // must not resurrect the order.
    await done("NOT_READY", null, "Đơn đã hết hạn giữ chỗ / khóa thanh toán.");
    return { action: "retrieve-skipped", retrieveId: req.id, orderId: req.order_id, scenario: order.scenario };
  }
  if (!order.command_id || !order.client_ref || order.status === "DRAFT" || order.status === "PENDING") {
    await done("NOT_READY", null, "Chưa có kết quả giữ chỗ để đọc lại.");
    return { action: "retrieve-skipped", retrieveId: req.id, orderId: req.order_id, scenario: order.scenario };
  }
  // OTA-044: an order already HELD with a recorded non-zero delta but
  // no mismatch flag (held before OTA-044 shipped) is flagged here,
  // independent of the retrieve version guard below — the version may
  // already be current, and payment must still stop. Idempotent: once
  // price_mismatch_at is set the helper only re-clears pay_by / lock.
  const storedPriceDeltaVnd = order.price_delta_vnd === null || order.price_delta_vnd === undefined
    ? null
    : Number(order.price_delta_vnd);
  if (order.status === "HELD" && isPriceMismatch(storedPriceDeltaVnd)) {
    await applyPriceMismatch(client, {
      now, orderId: order.id, commandId: order.command_id,
      scenario: order.scenario, priceDeltaVnd: storedPriceDeltaVnd as number,
    });
  }
  // Provider-side version of this booking: the hold command's updated_at
  // is the last time the provider state changed (claim/outcome). A real
  // adapter returns the booking's updatedAt instead. Coerce the BIGINT
  // columns: pg returns them as strings, and a string storedVersion
  // would break the === comparison below (see RetrieveOrderRow).
  const storedVersion = Number(order.retrieve_version);
  const totalPriceVnd = Number(order.total_price_vnd);
  const serviceFeeVnd = Number(order.service_fee_vnd);
  const candidateVersion = order.command_updated_at
    ? new Date(order.command_updated_at).getTime()
    : 0;
  const trip = tripContextFromOffer(order.offer);
  // #162: the provider seam decides the effective version — fake
  // echoes the command clock (stale guard below unchanged), Airdata
  // live retrieve versions by read time so each re-read applies a
  // fresh comparison. The HTTP call runs inside this transaction
  // (row locks held, bounded by AIRDATA_TIMEOUT_MS) — accepted v1
  // trade-off, see docs/airdata-adapter.md §10.
  const pricingForBooking: OrderPricing = {
    totalPriceVnd, serviceFeeVnd,
    passengerCount: Number(order.passenger_count ?? 0),
    departureAt: order.departure_at ?? null,
    trip,
    holdUntil: toDateOrNull(order.hold_until),
    payBy: toDateOrNull(order.pay_by),
  };
  const bookingInput = provider.needsBookingInput
    ? await loadBookingInput(client, order.id, pricingForBooking)
    : null;
  const providerResult = await provider.retrieve({
    clientRef: order.client_ref,
    scenario: order.scenario,
    orderTotalVnd: totalPriceVnd,
    serviceFeeVnd,
    trip,
    booking: bookingInput?.booking ?? null,
    providerBookingCode:
      bookingInput?.providerBookingCode ?? order.provider_booking_code ?? null,
    sourceVersion: candidateVersion,
  });
  const sourceVersion = providerResult.sourceVersion;
  if (sourceVersion <= storedVersion) {
    const reason = sourceVersion === storedVersion ? "ALREADY_CURRENT" : "STALE";
    const outcome = await stale(
      sourceVersion,
      storedVersion,
      reason,
      reason === "ALREADY_CURRENT"
        ? "Đã đồng bộ ở phiên bản này."
        : "Sự kiện cũ hơn phiên bản đã lưu — bỏ qua.",
    );
    return { ...outcome, scenario: order.scenario };
  }
  const providerState = providerResult;
  if (!providerState.found) {
    // OTA-032: reference inconclusive — never guess HELD/REJECTED.
    // The bounded reconcile worker / support escalation owns this
    // order; a manual retrieve just reports not-ready.
    await done("NOT_READY", sourceVersion, "Hãng chưa xác nhận được mã tham chiếu — đang đối soát / chờ hỗ trợ.");
    return { action: "retrieve-skipped", retrieveId: req.id, orderId: req.order_id, scenario: order.scenario };
  }
  const legPricing: OrderPricing = {
    totalPriceVnd,
    serviceFeeVnd,
    passengerCount: Number(order.passenger_count ?? 0),
    departureAt: order.departure_at ?? null,
    trip,
    holdUntil: toDateOrNull(order.hold_until),
    payBy: toDateOrNull(order.pay_by),
  };
  if ((providerState.status === "REJECTED" || providerState.status === "PARTIAL" || providerState.status === "AWAITING_PAYMENT") && order.status === "HELD") {
    // A hold that exists must never be erased by a late rejection —
    // same guard as the worker's own rejection path (OTA-030).
    const outcome = await stale(
      sourceVersion,
      storedVersion,
      "CONFLICT_HELD",
      "Hãng trả từ chối/một phần sau khi đơn đã giữ — giữ nguyên HELD.",
    );
    return { ...outcome, scenario: order.scenario };
  }
  const statusChanged = providerState.status !== order.status;
  if (providerState.status === "HELD") {
    const applied = await client.query(APPLY_RETRIEVED_SQL, [
      order.id,
      "HELD",
      outboundHoldCode(providerState.legs, order.client_ref),
      // #171: PNR after QR payment with no timeHold stays null —
      // never invent a hold deadline the provider did not give.
      providerHoldDeadline(providerState.holdUntil, now),
      providerState.pnr,
      providerState.confirmedTotalVnd,
      providerState.priceDeltaVnd,
      sourceVersion,
      now,
    ]);
    if (applied.rowCount !== 1) {
      // Lost the race: a newer sync landed between the read and the
      // guarded update — treat exactly like a stale event.
      const outcome = await stale(
        sourceVersion,
        storedVersion,
        "RACE",
        "Đã có đồng bộ mới hơn ghi trước — bỏ qua.",
      );
      return { ...outcome, scenario: order.scenario };
    }
    await client.query(MARK_COMMAND_DONE_KEEP_VERSION_SQL, [order.command_id]);
    await recordProviderPaymentStatus(
      client, order.id, providerState.providerPaymentStatus);
    await recordProviderPaymentInstructions(
      client, order.id, providerState.providerPaymentInstructions);
    if (providerState.holdUntil === null) {
      await clearInventedDeadline(client, order.id, now);
    }
    await client.query(INSERT_EVENT_SQL, [
      order.id,
      "RETRIEVE_APPLIED",
      JSON.stringify({
        retrieveId: req.id,
        sourceVersion,
        previousStatus: order.status,
        status: "HELD",
      }),
    ]);
    if (statusChanged) {
      await client.query(INSERT_RECONCILIATION_SQL, [
        order.id,
        order.command_id,
        "RECONCILED",
        referenceHash(providerState.pnr ?? order.client_ref),
        providerState.priceDeltaVnd,
        "Đọc lại từ hãng: hãng đã giữ chỗ.",
      ]);
    }
    await upsertLegs(client, order.id, providerState.legs, legPricing, now, {
      // #171: mirror the provider deadline on the legs too (null
      // when the provider gave none); fake keeps the stored window.
      ...(providerState.holdUntil !== undefined
        ? { holdUntil: providerHoldDeadline(providerState.holdUntil, now) }
        : {}),
      // OTA-RT-01: no leg payment deadline while payment is blocked.
      payBy: isPriceMismatch(providerState.priceDeltaVnd) ||
          isPriceMismatch(storedPriceDeltaVnd)
        ? null
        : providerState.holdUntil !== undefined
          ? providerHoldDeadline(providerState.holdUntil, now)
          : legPricing.payBy ?? legPricing.holdUntil ??
            new Date(now.getTime() + HOLD_DURATION_MS),
    });
    if (paymentBlockedFor("HELD", providerState.legs) && !order.schedule_changed_at) {
      // OTA-043: departure moved — stop payment, tell the customer.
      await applyScheduleChanged(client, {
        now, orderId: order.id, commandId: order.command_id, scenario: order.scenario,
      });
    }
    if (isPriceMismatch(providerState.priceDeltaVnd)) {
      // OTA-044: confirmed total differs from the accepted total —
      // stop payment, escalate to support (idempotent on re-apply).
      await applyPriceMismatch(client, {
        now, orderId: order.id, commandId: order.command_id,
        scenario: order.scenario, priceDeltaVnd: providerState.priceDeltaVnd as number,
      });
    }
    if (paymentBlockedFor("HELD", providerState.legs) ||
        isPriceMismatch(providerState.priceDeltaVnd) ||
        isPriceMismatch(storedPriceDeltaVnd)) {
      // OTA-044: APPLY_RETRIEVED_SQL COALESCEs pay_by / payment lock
      // back in; when payment is blocked (schedule change or price
      // mismatch, including a legacy flag set above before the apply)
      // clear them again so a re-retrieve never resurrects a deadline.
      await client.query(
        "UPDATE orders SET pay_by = NULL, payment_lock_expires_at = NULL, updated_at = $1::timestamptz WHERE id = $2",
        [now, order.id],
      );
    }
    // #171: tell the customer — a QR-paid order landing HELD here
    // (auto-retrieve after the page closed) previously queued no
    // notice at all; provider-paid gets the do-not-pay-again
    // confirmation, unpaid a real transition gets held + reminder.
    await enqueueHeldNotifications(client, order.id, now, {
      paymentBlocked:
        paymentBlockedFor("HELD", providerState.legs) ||
        isPriceMismatch(providerState.priceDeltaVnd) ||
        isPriceMismatch(storedPriceDeltaVnd),
      statusChanged,
    });
    await done(
      "APPLIED",
      sourceVersion,
      statusChanged ? "Đọc lại từ hãng: đơn đã giữ chỗ." : "Đã đồng bộ, trạng thái không đổi.",
    );
    return { action: "retrieved", retrieveId: req.id, orderId: req.order_id, scenario: order.scenario };
  }
  if (providerState.status === "PARTIAL") {
    // OTA-043: half-held trip found on re-read — payment blocked.
    const applied = await client.query(APPLY_RETRIEVED_PARTIAL_SQL, [
      order.id,
      outboundHoldCode(providerState.legs, order.client_ref),
      new Date(now.getTime() + HOLD_DURATION_MS),
      providerState.pnr,
      now,
      sourceVersion,
    ]);
    if (applied.rowCount !== 1) {
      const outcome = await stale(
        sourceVersion,
        storedVersion,
        "RACE",
        "Đã có đồng bộ mới hơn ghi trước — bỏ qua.",
      );
      return { ...outcome, scenario: order.scenario };
    }
    await client.query(MARK_COMMAND_DONE_KEEP_VERSION_SQL, [order.command_id]);
    await upsertLegs(client, order.id, providerState.legs, legPricing, now);
    await client.query(INSERT_EVENT_SQL, [
      order.id,
      "RETRIEVE_APPLIED",
      JSON.stringify({
        retrieveId: req.id,
        sourceVersion,
        previousStatus: order.status,
        status: "PARTIAL",
      }),
    ]);
    if (statusChanged) {
      await client.query(INSERT_RECONCILIATION_SQL, [
        order.id,
        order.command_id,
        "PARTIAL",
        referenceHash(providerState.pnr ?? order.client_ref),
        null,
        "Đọc lại từ hãng: chỉ một chiều được giữ chỗ — dừng thanh toán, chuyển hỗ trợ.",
      ]);
      await enqueueNotification(client, order.id, "ORDER_PARTIAL", now);
    }
    await done(
      "APPLIED",
      sourceVersion,
      statusChanged
        ? "Đọc lại từ hãng: đơn chỉ giữ được một chiều."
        : "Đã đồng bộ, trạng thái không đổi.",
    );
    return { action: "retrieved", retrieveId: req.id, orderId: req.order_id, scenario: order.scenario };
  }
  if (providerState.status === "AWAITING_PAYMENT") {
    // #162: Airdata draft confirmed by retrieve — comparison facts
    // (booked total, legs, lastRetrievedAt) refresh; still no PNR
    // and not held — a reported timeHold only refreshes pay_by.
    const applied = await client.query(APPLY_RETRIEVED_AWAITING_SQL, [
      order.id,
      providerState.providerBookingCode ?? null,
      providerState.confirmedTotalVnd,
      providerState.priceDeltaVnd,
      sourceVersion,
      now,
      awaitingPaymentDeadline(providerState.holdUntil),
    ]);
    if (applied.rowCount !== 1) {
      const outcome = await stale(
        sourceVersion,
        storedVersion,
        "RACE",
        "Đã có đồng bộ mới hơn ghi trước — bỏ qua.",
      );
      return { ...outcome, scenario: order.scenario };
    }
    await client.query(MARK_COMMAND_DONE_KEEP_VERSION_SQL, [order.command_id]);
    await recordProviderPaymentStatus(
      client, order.id, providerState.providerPaymentStatus);
    await recordProviderPaymentInstructions(
      client, order.id, providerState.providerPaymentInstructions);
    await upsertLegs(client, order.id, providerState.legs, legPricing, now);
    await client.query(INSERT_EVENT_SQL, [
      order.id,
      "RETRIEVE_APPLIED",
      JSON.stringify({
        retrieveId: req.id,
        sourceVersion,
        previousStatus: order.status,
        status: "AWAITING_PAYMENT",
      }),
    ]);
    // #171: the QR money may already be recorded (this response or
    // an earlier sync whose PAID-like status the guard preserved) —
    // the notes must not claim the draft still waits for payment.
    const providerPaid = isProviderPaidStatus(
      providerState.providerPaymentStatus) ||
      isProviderPaidStatus(order.provider_payment_status);
    // #333: gateway-collected money gates the notes the same way.
    const recordedPayment = order.recorded_payment === true;
    if (statusChanged) {
      await client.query(INSERT_RECONCILIATION_SQL, [
        order.id,
        order.command_id,
        "AWAITING_PAYMENT",
        referenceHash(providerState.providerBookingCode ?? order.client_ref),
        providerState.priceDeltaVnd,
        providerPaid
          ? "Đọc lại từ Airdata dev: đã ghi nhận thanh toán qua QR, chưa xác nhận giữ chỗ/PNR — không thu lại."
          : recordedPayment
            ? "Đọc lại từ Airdata dev: thanh toán đã được ghi nhận qua cổng, chưa xác nhận giữ chỗ/PNR — không thu lại."
            : "Đọc lại từ Airdata dev: đơn nháp đang chờ thanh toán, chưa có PNR/hạn giữ.",
      ]);
    }
    if (isPriceMismatch(providerState.priceDeltaVnd)) {
      await applyPriceMismatch(client, {
        now, orderId: order.id, commandId: order.command_id,
        scenario: order.scenario,
        priceDeltaVnd: providerState.priceDeltaVnd as number,
      });
    }
    // #171: same awaiting-QR notice as the dispatch/reconcile path —
    // queued even when the status did not change (dedupe owns
    // re-sends), never when provider-paid or payment-blocked.
    await enqueueAwaitingPaymentNotification(client, order.id, now, {
      paymentBlocked:
        isPriceMismatch(providerState.priceDeltaVnd) ||
        isPriceMismatch(storedPriceDeltaVnd),
    });
    await done(
      "APPLIED",
      sourceVersion,
      statusChanged
        ? providerPaid
          ? "Đọc lại từ Airdata dev: đã ghi nhận thanh toán qua QR, chưa xác nhận giữ chỗ."
          : recordedPayment
            ? "Đọc lại từ Airdata dev: thanh toán đã được ghi nhận qua cổng, chưa xác nhận giữ chỗ."
            : "Đọc lại từ Airdata dev: đơn đang chờ thanh toán."
        : "Đã đồng bộ, trạng thái không đổi.",
    );
    return { action: "retrieved", retrieveId: req.id, orderId: req.order_id, scenario: order.scenario };
  }
  // Provider REJECTED and the stored order is not HELD.
  const applied = await client.query(APPLY_RETRIEVED_REJECTED_SQL, [order.id, sourceVersion, now]);
  if (applied.rowCount !== 1) {
    const outcome = await stale(
      sourceVersion,
      storedVersion,
      "RACE",
      "Đã có đồng bộ mới hơn ghi trước — bỏ qua.",
    );
    return { ...outcome, scenario: order.scenario };
  }
  await client.query(MARK_COMMAND_DONE_KEEP_VERSION_SQL, [order.command_id]);
  // #171: PAID-then-cancelled keeps its payment evidence; a null
  // status never erases a stored PAID.
  if (providerState.providerPaymentStatus) {
    await recordProviderPaymentStatus(
      client, order.id, providerState.providerPaymentStatus);
  }
  await upsertLegs(client, order.id, providerState.legs, legPricing, now);
  await client.query(INSERT_EVENT_SQL, [
    order.id,
    "RETRIEVE_APPLIED",
    JSON.stringify({
      retrieveId: req.id,
      sourceVersion,
      previousStatus: order.status,
      status: "REJECTED",
    }),
  ]);
  if (statusChanged) {
    await client.query(INSERT_RECONCILIATION_SQL, [
      order.id,
      order.command_id,
      "REJECTED",
      referenceHash(order.client_ref),
      null,
      providerState.reason ?? "PROVIDER_REJECTED",
    ]);
  }
  await done(
    "APPLIED",
    sourceVersion,
    statusChanged ? "Đọc lại từ hãng: hãng đã từ chối giữ chỗ." : "Đã đồng bộ, trạng thái không đổi.",
  );
  return { action: "retrieved", retrieveId: req.id, orderId: req.order_id, scenario: order.scenario };
}

/**
 * Process at most one unit of work: first a due reconcile (UNKNOWN past the
 * reconcile delay, or stale DISPATCHING), otherwise the oldest PENDING
 * command. Returns "idle" when there is nothing to do. Throws on DB errors
 * so the caller can back off. Before the claim commit a failure rolls
 * back to the previous durable state; after it (#125) the command
 * stays DISPATCHING and stale-reconcile owns it — never re-dispatched.
 */
export async function processOnce(
  db: Db,
  now: Date = new Date(),
  provider: HoldProvider = holdProviderFromEnv(),
): Promise<ProcessOutcome> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    // OTA-032: expire a passed payment lock before anything else — an
    // order past its hold/payment deadline must not be reconciled into
    // HELD late or keep payment/re-booking locked forever.
    const expired = await client.query<{
      order_id: string;
      order_status: string;
      command_id: string;
      client_ref: string;
      scenario: string | null;
      attempts: number;
      provider_payment_status: string | null;
      recorded_payment?: boolean | null;
    }>(EXPIRED_LOCK_CANDIDATE_SQL, [now]);
    if (expired.rows.length > 0) {
      const row = expired.rows[0];
      // #171: the provider may already have collected the QR money
      // (HELD + PNR awaiting ticketing, or UNKNOWN with a recorded
      // PAID-like status) when the lock deadline passes. The expiry
      // itself stands — the hold is gone — but the event and the
      // reconciliation note staff read must never claim the order
      // was unpaid, or the case reads as safe to collect/close.
      const providerPaid = isProviderPaidStatus(row.provider_payment_status);
      // #333: our own gateway may already have collected — the note
      // and event must never claim the order was unpaid then either.
      const recordedPayment = row.recorded_payment === true;
      await client.query(MARK_ORDER_EXPIRED_SQL, [now, row.order_id]);
      await client.query(
        "UPDATE hold_commands SET status = 'DONE', next_reconcile_at = NULL, updated_at = $1::timestamptz WHERE id = $2 AND status <> 'ESCALATED'",
        [now, row.command_id],
      );
      await client.query(INSERT_EVENT_SQL, [
        row.order_id,
        "PAYMENT_LOCK_EXPIRED",
        JSON.stringify({
          commandId: row.command_id, previousStatus: row.order_status,
          providerPaid, recordedPayment,
        }),
      ]);
      await client.query(INSERT_RECONCILIATION_SQL, [
        row.order_id,
        row.command_id,
        "EXPIRED",
        referenceHash(row.client_ref),
        null,
        providerPaid
          ? "Hết hạn khóa thanh toán / hạn giữ chỗ sau khi hãng/agency đã ghi nhận thanh toán — không thu lại, chuyển hỗ trợ xử lý thủ công qua agency."
          : recordedPayment
            ? "Hết hạn khóa thanh toán / hạn giữ chỗ sau khi thanh toán đã được ghi nhận qua cổng — không thu lại, chuyển hỗ trợ đối soát/hoàn theo quy trình."
            : "Hết hạn khóa thanh toán / hạn giữ chỗ mà chưa thanh toán.",
      ]);
      // OTA-041: expiry notice queued in the same transaction.
      await enqueueNotification(client, row.order_id, "ORDER_EXPIRED", now);
      await client.query("COMMIT");
      return {
        action: "expired",
        commandId: row.command_id,
        orderId: row.order_id,
        scenario: row.scenario,
        attempts: row.attempts,
      };
    }

    const reconcile = await client.query<HoldCommandRow>(RECONCILE_CANDIDATE_SQL, [
      now,
      RECONCILE_AFTER_MS,
      STALE_DISPATCHING_MS,
    ]);
    if (reconcile.rows.length > 0) {
      const cmd = reconcile.rows[0];
      // Look the hold up by client_ref (fake provider: it always exists,
      // the response was merely lost). Never send a second hold command.
      // A stale DISPATCHING for a scenario the provider rejects is the
      // one case where the lookup comes back empty — then the order is
      // REJECTED, not guessed HELD.
      const pricing = await readOrderPricing(client, cmd.order_id);
      // OTA-032: look the reference up — never re-send Book. A worker
      // that died after sending lands here too (stale DISPATCHING),
      // with attempts (Book sends) untouched. #162: Airdata lookup
      // is retrieve-by-bookingCode (inconclusive without a code).
      const lookupInput = provider.needsBookingInput
        ? await loadBookingInput(client, cmd.order_id, pricing)
        : null;
      const lookup = await provider.lookup({
        clientRef: cmd.client_ref,
        scenario: cmd.scenario,
        orderTotalVnd: pricing.totalPriceVnd,
        serviceFeeVnd: pricing.serviceFeeVnd,
        trip: pricing.trip,
        booking: lookupInput?.booking ?? null,
        providerBookingCode: lookupInput?.providerBookingCode ?? null,
      });
      if (lookup.outcome === "inconclusive") {
        const reconcileAttempts = (cmd.reconcile_attempts ?? 0) + 1;
        if (reconcileAttempts >= MAX_RECONCILE_ATTEMPTS) {
          // Bounded: hand off to support instead of looping forever.
          await client.query(MARK_COMMAND_ESCALATED_SQL, [now, reconcileAttempts, cmd.id]);
          await client.query(MARK_ORDER_SUPPORT_REVIEW_SQL, [now, cmd.order_id]);
          await client.query(INSERT_EVENT_SQL, [
            cmd.order_id,
            "SUPPORT_ESCALATED",
            JSON.stringify({ commandId: cmd.id, scenario: cmd.scenario, reconcileAttempts }),
          ]);
          await client.query(INSERT_RECONCILIATION_SQL, [
            cmd.order_id,
            cmd.id,
            "ESCALATED",
            referenceHash(cmd.client_ref),
            null,
            `Đối soát theo mã tham chiếu chưa kết luận sau ${reconcileAttempts} lần — chuyển bộ phận hỗ trợ.`,
          ]);
          await client.query("COMMIT");
          return {
            action: "escalated",
            commandId: cmd.id,
            orderId: cmd.order_id,
            scenario: cmd.scenario,
            attempts: cmd.attempts,
            reconcileAttempts,
          };
        }
        const nextReconcileAt = new Date(now.getTime() + reconcileBackoffMs(reconcileAttempts));
        await client.query(MARK_RECONCILE_INCONCLUSIVE_SQL, [now, reconcileAttempts, nextReconcileAt, cmd.id]);
        await client.query(MARK_ORDER_UNKNOWN_SQL, [now, cmd.order_id]);
        await client.query(INSERT_EVENT_SQL, [
          cmd.order_id,
          "RECONCILE_INCONCLUSIVE",
          JSON.stringify({
            commandId: cmd.id,
            scenario: cmd.scenario,
            reconcileAttempts,
            nextReconcileAt: nextReconcileAt.toISOString(),
          }),
        ]);
        await client.query(INSERT_RECONCILIATION_SQL, [
          cmd.order_id,
          cmd.id,
          "UNKNOWN",
          referenceHash(cmd.client_ref),
          null,
          `Đối soát lần ${reconcileAttempts}/${MAX_RECONCILE_ATTEMPTS} chưa kết luận — hẹn kiểm tra lại.`,
        ]);
        await client.query("COMMIT");
        return {
          action: "reconcile-pending",
          commandId: cmd.id,
          orderId: cmd.order_id,
          scenario: cmd.scenario,
          attempts: cmd.attempts,
          reconcileAttempts,
        };
      }
      if (lookup.outcome === "rejected") {
        await client.query(MARK_ORDER_REJECTED_SQL, [now, cmd.order_id]);
        await client.query(
          "UPDATE hold_commands SET status = 'DONE', updated_at = $1::timestamptz WHERE id = $2",
          [now, cmd.id],
        );
        await client.query(INSERT_EVENT_SQL, [
          cmd.order_id,
          "BOOK_REJECTED",
          JSON.stringify({ commandId: cmd.id, scenario: cmd.scenario, reason: lookup.reason }),
        ]);
        // OTA-030: reconciliation row in the same transaction.
        await client.query(INSERT_RECONCILIATION_SQL, [
          cmd.order_id,
          cmd.id,
          "REJECTED",
          referenceHash(cmd.client_ref),
          null,
          lookup.reason ?? "PROVIDER_REJECTED",
        ]);
        await upsertLegs(client, cmd.order_id, lookup.legs, pricing, now);
        // #171: record PAID-then-cancelled evidence before the
        // notice is queued (wording/support queue see the payment).
        if (lookup.providerBookingCode) {
          await client.query(
            "UPDATE orders SET provider_booking_code = COALESCE(provider_booking_code, $2) WHERE id = $1",
            [cmd.order_id, lookup.providerBookingCode],
          );
        }
        if (lookup.providerPaymentStatus) {
          await recordProviderPaymentStatus(
            client, cmd.order_id, lookup.providerPaymentStatus);
        }
        // OTA-041: rejection notice queued in the same transaction.
        await enqueueNotification(client, cmd.order_id, "ORDER_REJECTED", now);
        await client.query("COMMIT");
        return {
          action: "rejected",
          commandId: cmd.id,
          orderId: cmd.order_id,
          scenario: cmd.scenario,
          attempts: cmd.attempts,
        };
      }
      if (lookup.outcome === "awaiting-payment") {
        // #162: reconcile found the Airdata draft — awaiting payment.
        await applyAwaitingPayment(client, {
          now, orderId: cmd.order_id, commandId: cmd.id,
          scenario: cmd.scenario, legs: lookup.legs,
          providerBookingCode: lookup.providerBookingCode ?? null,
          providerPaymentStatus: lookup.providerPaymentStatus,
          providerPaymentInstructions: lookup.providerPaymentInstructions,
          holdUntil: lookup.holdUntil,
          bookedTotalVnd: lookup.confirmedTotalVnd,
          priceDeltaVnd: lookup.priceDeltaVnd,
          pricing,
        });
        await client.query("COMMIT");
        return {
          action: "awaiting-payment",
          commandId: cmd.id,
          orderId: cmd.order_id,
          scenario: cmd.scenario,
          attempts: cmd.attempts,
        };
      }
      if (lookup.outcome === "partial") {
        // OTA-043: lookup found a half-held trip — payment blocked.
        await applyPartialOutcome(client, {
          now, orderId: cmd.order_id, commandId: cmd.id, clientRef: cmd.client_ref,
          scenario: cmd.scenario, legs: lookup.legs, pnr: lookup.pnr,
          reason: lookup.reason, pricing,
        });
        await client.query("COMMIT");
        return {
          action: "partial",
          commandId: cmd.id,
          orderId: cmd.order_id,
          scenario: cmd.scenario,
          attempts: cmd.attempts,
        };
      }
      // Held on lookup (OTA-032 seam already resolved PNR/total).
      const pnr = lookup.pnr ?? pnrFor(cmd.client_ref);
      const confirmedTotalVnd = lookup.confirmedTotalVnd ?? pricing.totalPriceVnd;
      const priceDeltaVnd = lookup.priceDeltaVnd ?? 0;
      await client.query(MARK_ORDER_BOOKED_SQL, [
        now,
        outboundHoldCode(lookup.legs, cmd.client_ref),
        // #171: prefer the provider deadline (Airdata timeHold);
        // null (PNR, no timeHold) stays null, the fixed window is
        // only the fake-provider fallback.
        providerHoldDeadline(lookup.holdUntil, now),
        pnr,
        confirmedTotalVnd,
        priceDeltaVnd,
        cmd.order_id,
      ]);
      await client.query(
        "UPDATE hold_commands SET status = 'DONE', updated_at = $1::timestamptz WHERE id = $2",
        [now, cmd.id],
      );
      await recordProviderPaymentStatus(
        client, cmd.order_id, lookup.providerPaymentStatus);
      await recordProviderPaymentInstructions(
        client, cmd.order_id, lookup.providerPaymentInstructions);
      if (lookup.holdUntil === null) {
        await clearInventedDeadline(client, cmd.order_id, now);
      }
      // OTA-029: reconcile outcome recorded in the same transaction.
      await client.query(INSERT_EVENT_SQL, [
        cmd.order_id,
        "BOOK_RECONCILED",
        JSON.stringify({ commandId: cmd.id, scenario: cmd.scenario }),
      ]);
      // OTA-030: reconciliation row in the same transaction.
      await client.query(INSERT_RECONCILIATION_SQL, [
        cmd.order_id,
        cmd.id,
        "RECONCILED",
        referenceHash(pnr),
        priceDeltaVnd,
        "Đối soát theo mã tham chiếu: hãng đã giữ chỗ.",
      ]);
      await upsertLegs(client, cmd.order_id, lookup.legs, pricing, now, {
        ...(lookup.holdUntil !== undefined
          ? { holdUntil: providerHoldDeadline(lookup.holdUntil, now) }
          : {}),
        payBy: isPriceMismatch(priceDeltaVnd)
          ? null
          : lookup.holdUntil !== undefined
            ? providerHoldDeadline(lookup.holdUntil, now)
            : pricing.payBy ?? pricing.holdUntil ??
              new Date(now.getTime() + HOLD_DURATION_MS),
      });
      const lookupScheduleChanged =
        paymentBlockedFor(aggregateLegStatus(lookup.legs), lookup.legs);
      if (lookupScheduleChanged) {
        // OTA-043: departure moved — stop payment, no held/reminder.
        await applyScheduleChanged(client, {
          now, orderId: cmd.order_id, commandId: cmd.id, scenario: cmd.scenario,
        });
      }
      if (isPriceMismatch(priceDeltaVnd)) {
        // OTA-044: post-hold price mismatch — stop payment, support
        // owns it, no held/reminder (both flags may apply together).
        await applyPriceMismatch(client, {
          now, orderId: cmd.order_id, commandId: cmd.id,
          scenario: cmd.scenario, priceDeltaVnd,
        });
      }
      // OTA-041/#171: held notice (+ reminder) same transaction;
      // provider-paid gets the do-not-pay-again confirmation instead.
      await enqueueHeldNotifications(client, cmd.order_id, now, {
        paymentBlocked: lookupScheduleChanged || isPriceMismatch(priceDeltaVnd),
      });
      await client.query("COMMIT");
      return {
        action: "reconciled",
        commandId: cmd.id,
        orderId: cmd.order_id,
        scenario: cmd.scenario,
        attempts: cmd.attempts,
      };
    }

    // OTA-031 (TC-25): a pending re-read request outranks new hold
    // work — the customer (or support) explicitly asked for the current
    // provider state. The reconcile branch above already ran first, so
    // a due UNKNOWN is reconciled by the normal path before retrieve.
    // #171: a customer who scanned the QR and closed the page never
    // queues a re-read — queue due AWAITING_PAYMENT orders ourselves
    // (bounded, see awaitingPaymentAutoRetrieveDue) before claiming.
    await enqueueDueAwaitingPaymentRetrieves(client, now);
    const retrieved = await processRetrieve(client, now, provider);
    if (retrieved) {
      await client.query("COMMIT");
      return retrieved;
    }

    const claimed = await client.query<HoldCommandRow>(CLAIM_PENDING_SQL);
    if (claimed.rows.length === 0) {
      await client.query("COMMIT");
      return { action: "idle" };
    }
    const cmd = claimed.rows[0];
    const attempts = cmd.attempts + 1;
    await client.query(
      `UPDATE hold_commands
       SET status = 'DISPATCHING', attempts = attempts + 1, updated_at = $1::timestamptz
       WHERE id = $2`,
      [now, cmd.id],
    );
    // OTA-032: dispatching takes the payment lock (= hold deadline).
    // If this process dies after sending, the stale-DISPATCHING lookup
    // above resolves the order and the lock expiry sweep bounds how
    // long payment/re-booking stays locked.
    await client.query(TAKE_PAYMENT_LOCK_SQL, [
      now,
      new Date(now.getTime() + HOLD_DURATION_MS),
      cmd.order_id,
    ]);

    const pricing = await readOrderPricing(client, cmd.order_id);
    // #162: Airdata book input is read inside phase 1 so the
    // provider call itself stays outside any transaction.
    const bookingInput = provider.needsBookingInput
      ? await loadBookingInput(client, cmd.order_id, pricing)
      : null;

    // #125 phase 1 ends: commit the DISPATCHING claim (+ attempts +
    // payment lock) BEFORE calling the provider. From here a crash
    // cannot roll the command back to PENDING.
    await client.query("COMMIT");

    // OTA-030/#162: the provider confirmation (fake scenario or
    // Airdata dev book), outside any transaction. Sent exactly once
    // for this order; a lost response parks in UNKNOWN below.
    const confirm = await provider.book({
      clientRef: cmd.client_ref,
      scenario: cmd.scenario,
      orderTotalVnd: pricing.totalPriceVnd,
      serviceFeeVnd: pricing.serviceFeeVnd,
      trip: pricing.trip,
      booking: bookingInput?.booking ?? null,
      providerBookingCode: bookingInput?.providerBookingCode ?? null,
    });

    // #125 phase 2: record the outcome in its own transaction. If
    // this fails, the command stays DISPATCHING and the
    // stale-DISPATCHING reconcile resolves it by client_ref.
    await client.query("BEGIN");

    if (confirm.outcome === "unknown") {
      // Provider may or may not have created the hold; we never guess and
      // never re-send. Park both rows in UNKNOWN for reconcile by client_ref.
      await client.query(MARK_ORDER_UNKNOWN_SQL, [now, cmd.order_id]);
      await client.query(
        "UPDATE hold_commands SET status = 'UNKNOWN', updated_at = $1::timestamptz WHERE id = $2",
        [now, cmd.id],
      );
      // OTA-029: UNKNOWN outcome recorded in the same transaction.
      await client.query(INSERT_EVENT_SQL, [
        cmd.order_id,
        "BOOK_UNKNOWN",
        JSON.stringify({ commandId: cmd.id, scenario: cmd.scenario }),
      ]);
      // OTA-030: reconciliation row in the same transaction. No PNR
      // exists yet, so the reference is the client_ref (hashed).
      await client.query(INSERT_RECONCILIATION_SQL, [
        cmd.order_id,
        cmd.id,
        "UNKNOWN",
        referenceHash(cmd.client_ref),
        null,
        "Mất phản hồi từ hãng — chờ đối soát theo mã tham chiếu.",
      ]);
      await upsertLegs(client, cmd.order_id, confirm.legs, pricing, now);
      await client.query("COMMIT");
      return {
        action: "unknown",
        commandId: cmd.id,
        orderId: cmd.order_id,
        scenario: cmd.scenario,
        attempts,
      };
    }

    if (confirm.outcome === "rejected") {
      // Provider refused the hold (seat gone / provider rejection).
      // No PNR, no hold code; the customer picks another flight.
      await client.query(MARK_ORDER_REJECTED_SQL, [now, cmd.order_id]);
      await client.query(
        "UPDATE hold_commands SET status = 'DONE', updated_at = $1::timestamptz WHERE id = $2",
        [now, cmd.id],
      );
      await client.query(INSERT_EVENT_SQL, [
        cmd.order_id,
        "BOOK_REJECTED",
        JSON.stringify({ commandId: cmd.id, scenario: cmd.scenario, reason: confirm.reason }),
      ]);
      // OTA-030: reconciliation row in the same transaction.
      await client.query(INSERT_RECONCILIATION_SQL, [
        cmd.order_id,
        cmd.id,
        "REJECTED",
        referenceHash(cmd.client_ref),
        null,
        confirm.reason ?? "PROVIDER_REJECTED",
      ]);
      await upsertLegs(client, cmd.order_id, confirm.legs, pricing, now);
      // #171: record PAID-then-cancelled evidence before the notice
      // is queued, so its wording/support queue see the payment.
      if (confirm.providerBookingCode) {
        await client.query(
          "UPDATE orders SET provider_booking_code = COALESCE(provider_booking_code, $2) WHERE id = $1",
          [cmd.order_id, confirm.providerBookingCode],
        );
      }
      if (confirm.providerPaymentStatus) {
        await recordProviderPaymentStatus(
          client, cmd.order_id, confirm.providerPaymentStatus);
      }
      // OTA-041: rejection notice queued in the same transaction.
      await enqueueNotification(client, cmd.order_id, "ORDER_REJECTED", now);
      await client.query("COMMIT");
      return {
        action: "rejected",
        commandId: cmd.id,
        orderId: cmd.order_id,
        scenario: cmd.scenario,
        attempts,
      };
    }

    if (confirm.outcome === "awaiting-payment") {
      // #162/#171: Airdata draft order created — awaiting payment,
      // no PNR/hold invented, payment lock released; a reported
      // timeHold becomes the pay-by deadline.
      await applyAwaitingPayment(client, {
        now, orderId: cmd.order_id, commandId: cmd.id,
        scenario: cmd.scenario, legs: confirm.legs,
        providerBookingCode: confirm.providerBookingCode ?? null,
        providerPaymentStatus: confirm.providerPaymentStatus,
        providerPaymentInstructions: confirm.providerPaymentInstructions,
        holdUntil: confirm.holdUntil,
        bookedTotalVnd: confirm.confirmedTotalVnd,
        priceDeltaVnd: confirm.priceDeltaVnd,
        pricing,
      });
      await client.query("COMMIT");
      return {
        action: "awaiting-payment",
        commandId: cmd.id,
        orderId: cmd.order_id,
        scenario: cmd.scenario,
        attempts,
      };
    }

    if (confirm.outcome === "partial") {
      // OTA-043: outbound held, return refused — payment blocked,
      // support owns the order, no held/reminder notification.
      await applyPartialOutcome(client, {
        now, orderId: cmd.order_id, commandId: cmd.id, clientRef: cmd.client_ref,
        scenario: cmd.scenario, legs: confirm.legs, pnr: confirm.pnr,
        reason: confirm.reason, pricing,
      });
      await client.query("COMMIT");
      return {
        action: "partial",
        commandId: cmd.id,
        orderId: cmd.order_id,
        scenario: cmd.scenario,
        attempts,
      };
    }

    // Held: provider confirms the hold (possibly at a changed price).
    await client.query(MARK_ORDER_BOOKED_SQL, [
      now,
      outboundHoldCode(confirm.legs, cmd.client_ref),
      // #171: PNR with no provider deadline stays null (see
      // providerHoldDeadline); fake keeps the fixed window.
      providerHoldDeadline(confirm.holdUntil, now),
      confirm.pnr,
      confirm.confirmedTotalVnd,
      confirm.priceDeltaVnd,
      cmd.order_id,
    ]);
    if (confirm.providerBookingCode) {
      await client.query(
        "UPDATE orders SET provider_booking_code = COALESCE(provider_booking_code, $2) WHERE id = $1",
        [cmd.order_id, confirm.providerBookingCode],
      );
    }
    await recordProviderPaymentStatus(
      client, cmd.order_id, confirm.providerPaymentStatus);
    await recordProviderPaymentInstructions(
      client, cmd.order_id, confirm.providerPaymentInstructions);
    if (confirm.holdUntil === null) {
      await clearInventedDeadline(client, cmd.order_id, now);
    }
    await client.query(
      "UPDATE hold_commands SET status = 'DONE', updated_at = $1::timestamptz WHERE id = $2",
      [now, cmd.id],
    );
    // OTA-029: held outcome recorded in the same transaction.
    await client.query(INSERT_EVENT_SQL, [
      cmd.order_id,
      "BOOK_HELD",
      JSON.stringify({ commandId: cmd.id, scenario: cmd.scenario }),
    ]);
    // OTA-030: reconciliation row in the same transaction.
    await client.query(INSERT_RECONCILIATION_SQL, [
      cmd.order_id,
      cmd.id,
      "HELD",
      referenceHash(confirm.pnr ?? cmd.client_ref),
      confirm.priceDeltaVnd,
      "Hãng xác nhận giữ chỗ.",
    ]);
    await upsertLegs(client, cmd.order_id, confirm.legs, pricing, now, {
      ...(confirm.holdUntil !== undefined
        ? { holdUntil: providerHoldDeadline(confirm.holdUntil, now) }
        : {}),
      payBy: isPriceMismatch(confirm.priceDeltaVnd)
        ? null
        : confirm.holdUntil !== undefined
          ? providerHoldDeadline(confirm.holdUntil, now)
          : pricing.payBy ?? pricing.holdUntil ??
            new Date(now.getTime() + HOLD_DURATION_MS),
    });
    const confirmScheduleChanged =
      paymentBlockedFor(aggregateLegStatus(confirm.legs), confirm.legs);
    if (confirmScheduleChanged) {
      // OTA-043: departure moved — stop payment, no held/reminder.
      await applyScheduleChanged(client, {
        now, orderId: cmd.order_id, commandId: cmd.id, scenario: cmd.scenario,
      });
    }
    if (isPriceMismatch(confirm.priceDeltaVnd)) {
      // OTA-044: post-hold price mismatch — stop payment, support
      // owns it, no held/reminder (both flags may apply together).
      await applyPriceMismatch(client, {
        now, orderId: cmd.order_id, commandId: cmd.id,
        scenario: cmd.scenario, priceDeltaVnd: confirm.priceDeltaVnd as number,
      });
    }
    // OTA-041/#171: held notice (+ reminder) same transaction;
    // provider-paid gets the do-not-pay-again confirmation instead.
    await enqueueHeldNotifications(client, cmd.order_id, now, {
      paymentBlocked:
        confirmScheduleChanged || isPriceMismatch(confirm.priceDeltaVnd),
    });
    await client.query("COMMIT");
    return {
      action: "held",
      commandId: cmd.id,
      orderId: cmd.order_id,
      scenario: cmd.scenario,
      attempts,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
