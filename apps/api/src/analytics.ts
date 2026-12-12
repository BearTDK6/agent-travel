/**
 * OTA-070 (#71): anonymous first-party funnel analytics — server
 * side. See docs/analytics-seo.md.
 *
 * The validator is the PII firewall: a strict allowlist of event
 * names, per-event outcomes, and three coarse dimension enums
 * (cabin, passenger band, lead-days band). Any extra field — an
 * order/search/session/offer id, a name, email, phone, PNR, an
 * exact amount, a URL — rejects the whole event with 400, so a
 * buggy or malicious client cannot smuggle personal data into the
 * counters. Event bodies are never logged (the OTA-027 access log
 * carries route/status only).
 *
 * Storage is in-memory aggregate counters, following the OTA-027
 * observability precedent: no per-event rows exist to leak, join,
 * or retain. The trade-off is explicit — counters reset when the
 * API process restarts and are per-instance; durable funnel history
 * needs a deliberate follow-up (aggregated table, no raw events)
 * before anyone treats these numbers as a ledger.
 */

export const FUNNEL_EVENTS = [
  "search_completed",
  "offer_selected",
  "quote_created",
  "hold_created",
  "payment_completed",
  "ticket_issued",
] as const;
export type FunnelEventName = (typeof FUNNEL_EVENTS)[number];

/** Outcomes allowed per event — mirrored by apps/web/src/analytics.ts. */
export const FUNNEL_OUTCOMES: Record<FunnelEventName, readonly string[]> = {
  search_completed: ["results", "no_results"],
  offer_selected: ["selected"],
  quote_created: ["active", "price_changed"],
  hold_created: ["held"],
  payment_completed: ["paid"],
  ticket_issued: ["ticketed"],
};

export const ANALYTICS_CABINS = ["ECONOMY", "PREMIUM_ECONOMY", "BUSINESS", "FIRST"] as const;
export const PASSENGER_BANDS = ["1", "2", "3-4", "5+"] as const;
export const LEAD_DAYS_BANDS = ["0-1", "2-7", "8-30", "31+"] as const;

const ALLOWED_KEYS = new Set(["event", "outcome", "cabin", "passengerBand", "leadDaysBand"]);

export interface AnalyticsEvent {
  event: FunnelEventName;
  outcome: string;
  cabin?: string;
  passengerBand?: string;
  leadDaysBand?: string;
}

/**
 * Strict validation: plain object, allowlisted keys only, event and
 * outcome from the tables above, optional dimensions from their
 * enums. Returns null for anything else — the caller answers a
 * generic 400 that echoes nothing from the body.
 */
export function validateAnalyticsEvent(body: unknown): AnalyticsEvent | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const raw = body as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) return null;
  }
  const event = FUNNEL_EVENTS.find((e) => e === raw.event);
  if (!event) return null;
  if (typeof raw.outcome !== "string" || !FUNNEL_OUTCOMES[event].includes(raw.outcome)) {
    return null;
  }
  const out: AnalyticsEvent = { event, outcome: raw.outcome };
  if (raw.cabin !== undefined) {
    if (!(ANALYTICS_CABINS as readonly unknown[]).includes(raw.cabin)) return null;
    out.cabin = raw.cabin as string;
  }
  if (raw.passengerBand !== undefined) {
    if (!(PASSENGER_BANDS as readonly unknown[]).includes(raw.passengerBand)) return null;
    out.passengerBand = raw.passengerBand as string;
  }
  if (raw.leadDaysBand !== undefined) {
    if (!(LEAD_DAYS_BANDS as readonly unknown[]).includes(raw.leadDaysBand)) return null;
    out.leadDaysBand = raw.leadDaysBand as string;
  }
  return out;
}

export interface FunnelStage {
  event: FunnelEventName;
  count: number;
  byOutcome: Record<string, number>;
  /** count / previous stage count; null when previous is 0. Can
   *  exceed 1 (e.g. a stage observed after a restart reset the
   *  earlier stages, or terminal events undercounted by design) —
   *  reported raw, never clamped into a prettier lie. */
  conversionFromPrevious: number | null;
  /** count / search_completed count; null when no searches yet. */
  conversionFromSearch: number | null;
}

export interface FunnelSnapshot {
  /** When this process started counting (restart resets counters). */
  countingSince: string;
  totalEvents: number;
  stages: FunnelStage[];
  dimensions: {
    cabin: Record<string, number>;
    passengerBand: Record<string, number>;
    leadDaysBand: Record<string, number>;
  };
}

const ratio = (numerator: number, denominator: number): number | null =>
  denominator > 0 ? Math.round((numerator / denominator) * 10_000) / 10_000 : null;

/** In-memory aggregate counters. One instance per API process. */
export class AnalyticsCounters {
  private readonly startedAt = new Date();
  private total = 0;
  private readonly byEventOutcome = new Map<string, number>();
  private readonly cabin = new Map<string, number>();
  private readonly passengerBand = new Map<string, number>();
  private readonly leadDaysBand = new Map<string, number>();

  record(event: AnalyticsEvent): void {
    this.total += 1;
    const key = `${event.event}|${event.outcome}`;
    this.byEventOutcome.set(key, (this.byEventOutcome.get(key) ?? 0) + 1);
    if (event.cabin) this.cabin.set(event.cabin, (this.cabin.get(event.cabin) ?? 0) + 1);
    if (event.passengerBand) {
      this.passengerBand.set(
        event.passengerBand, (this.passengerBand.get(event.passengerBand) ?? 0) + 1,
      );
    }
    if (event.leadDaysBand) {
      this.leadDaysBand.set(
        event.leadDaysBand, (this.leadDaysBand.get(event.leadDaysBand) ?? 0) + 1,
      );
    }
  }

  snapshot(): FunnelSnapshot {
    const counts = FUNNEL_EVENTS.map((event) => {
      const byOutcome: Record<string, number> = {};
      let count = 0;
      for (const outcome of FUNNEL_OUTCOMES[event]) {
        const n = this.byEventOutcome.get(`${event}|${outcome}`) ?? 0;
        byOutcome[outcome] = n;
        count += n;
      }
      return { event, count, byOutcome };
    });
    const searchCount = counts[0].count;
    return {
      countingSince: this.startedAt.toISOString(),
      totalEvents: this.total,
      stages: counts.map((stage, i) => ({
        ...stage,
        conversionFromPrevious: i === 0 ? null : ratio(stage.count, counts[i - 1].count),
        conversionFromSearch: i === 0 ? null : ratio(stage.count, searchCount),
      })),
      dimensions: {
        cabin: Object.fromEntries(this.cabin),
        passengerBand: Object.fromEntries(this.passengerBand),
        leadDaysBand: Object.fromEntries(this.leadDaysBand),
      },
    };
  }
}

/**
 * Per-IP event cap (OTA-049 FixedWindowRateLimiter pattern). A full
 * funnel is ~6 events, so 60/min/IP is generous for a traveller and
 * still bounds counter-inflation spam. 0 disables (local load test
 * only), garbage falls back to the default.
 */
export const DEFAULT_ANALYTICS_RATE_LIMIT_PER_MIN = 60;

export function analyticsRateLimitFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  if (env.ANALYTICS_RATE_LIMIT_PER_MIN === undefined) {
    return DEFAULT_ANALYTICS_RATE_LIMIT_PER_MIN;
  }
  const raw = Number(env.ANALYTICS_RATE_LIMIT_PER_MIN);
  return Number.isInteger(raw) && raw >= 0 ? raw : DEFAULT_ANALYTICS_RATE_LIMIT_PER_MIN;
}
