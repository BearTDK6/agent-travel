/**
 * OTA-043 (#44): multi-PNR leg aggregation — pure functions, no DB.
 * See docs/multi-pnr.md.
 *
 * A round-trip / multi-PNR booking holds one provider record per
 * direction, so the order status is an aggregate of its legs, never a
 * guess from a single PNR. The rules that matter for money:
 *  - some legs HELD + some REJECTED = PARTIAL: the customer must not
 *    pay for a half trip, support resolves it (re-book the missing
 *    direction, refund, or cancel the held leg).
 *  - a schedule change on any leg blocks payment until the customer
 *    accepts the new departure, even when every leg is HELD.
 */

import type { OrderLegStatus, TripDirection } from "@ota/contracts";

/**
 * OTA-004 (#5): direction/status come from @ota/contracts, the module
 * shared by API, worker and web — one definition, so the worker can
 * never aggregate a status the API does not know. The Leg* names stay
 * as aliases for existing callers/tests. Type-only import: no runtime
 * dependency is added to the worker bundle.
 */
export type LegDirection = TripDirection;
export type LegStatus = OrderLegStatus;

/** One direction as the provider reported it (fake provider today; a
 *  real adapter fills the same shape per PNR). departureOffsetMinutes
 *  is how far a schedule change moved the departure from the booked
 *  time (0/absent = unchanged). */
export interface ProviderLeg {
  direction: LegDirection;
  status: LegStatus;
  pnr: string | null;
  reason: string | null;
  scheduleChanged: boolean;
  departureOffsetMinutes?: number;
}

export type AggregateLegStatus = "HELD" | "PARTIAL" | "REJECTED" | "UNKNOWN" | "PENDING";

/**
 * Aggregate leg statuses into the order-level outcome:
 *   any HELD + any REJECTED -> PARTIAL (checked first: a half-held
 *     trip is partial even if another leg is still unknown)
 *   all HELD -> HELD; all REJECTED -> REJECTED
 *   any UNKNOWN -> UNKNOWN (never guess the missing leg)
 *   otherwise (some PENDING, none conclusive) -> PENDING
 * No legs at all is PENDING — nothing has been sent to the provider.
 */
export function aggregateLegStatus(
  legs: readonly { status: LegStatus }[],
): AggregateLegStatus {
  if (legs.length === 0) return "PENDING";
  const has = (status: LegStatus) => legs.some((l) => l.status === status);
  if (has("HELD") && has("REJECTED")) return "PARTIAL";
  if (legs.every((l) => l.status === "HELD")) return "HELD";
  if (legs.every((l) => l.status === "REJECTED")) return "REJECTED";
  if (has("UNKNOWN")) return "UNKNOWN";
  return "PENDING";
}

/**
 * Payment must stop when the trip is only partially held, or when the
 * provider moved a departure the customer has not accepted yet.
 * `status` is the order status (or aggregate); legs carry the
 * schedule-change flags.
 */
export function paymentBlockedFor(
  status: string,
  legs: readonly { scheduleChanged: boolean }[],
): boolean {
  return status === "PARTIAL" || legs.some((l) => l.scheduleChanged);
}
