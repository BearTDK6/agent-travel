/**
 * OTA-070 (#71): anonymous first-party funnel analytics + dynamic
 * robots meta.
 *
 * Privacy contract (the whole point of this module):
 * - Allowlist only. An event is a name from FUNNEL_EVENTS, an outcome
 *   allowed for that event, and at most three coarse dimensions
 *   (cabin enum, passenger-count band, lead-days band). Anything
 *   else handed to track() — order/search/session/offer/package
 *   ids, names, email, phone, PNR, exact money, URL/hash/query,
 *   referrer, user-agent — is stripped here and rejected again by
 *   the API (apps/api/src/analytics.ts). No identifier of any kind
 *   is generated, stored, or sent; there is no cookie, no
 *   localStorage, and the POST goes out with credentials omitted so
 *   the guest session cookie is not attached either.
 * - Fire-and-forget: a failed send is swallowed. Analytics must
 *   never block, delay, or break the booking flow, and it is lossy
 *   by design (no retry queue — a retry could double-count).
 * - Terminal milestones (hold_created, payment_completed,
 *   ticket_issued) are deduped once per page load, and the
 *   payment/ticketed ones are emitted only on a state transition
 *   observed in this page session (see observePaymentStatus /
 *   observeOrderStatus). Reloading an already-TICKETED order page
 *   therefore does not count again; the trade-off is that a
 *   payment/ticket completed while no tab was watching is not
 *   counted at all. Counts are a funnel signal, not a ledger —
 *   see docs/analytics-seo.md.
 * - Support and order-lookup screens emit nothing: staff work and
 *   cross-device lookup are not traveller funnel steps.
 */
import type { CabinClass } from "./types.js";

export const FUNNEL_EVENTS = [
  "search_completed",
  "offer_selected",
  "quote_created",
  "hold_created",
  "payment_completed",
  "ticket_issued",
] as const;
export type FunnelEventName = (typeof FUNNEL_EVENTS)[number];

/** Outcomes allowed per event — mirrored by the API validator. */
export const FUNNEL_OUTCOMES: Record<FunnelEventName, readonly string[]> = {
  search_completed: ["results", "no_results"],
  offer_selected: ["selected"],
  // A price-changed quote is still a created quote; accepting the
  // new price does not emit a second quote_created (that would
  // inflate the quote stage). The outcome split shows how often
  // the price moved between search and quote.
  quote_created: ["active", "price_changed"],
  hold_created: ["held"],
  payment_completed: ["paid"],
  ticket_issued: ["ticketed"],
};

export const ANALYTICS_CABINS: readonly CabinClass[] = [
  "ECONOMY", "PREMIUM_ECONOMY", "BUSINESS", "FIRST",
];
export const PASSENGER_BANDS = ["1", "2", "3-4", "5+"] as const;
export type PassengerBand = (typeof PASSENGER_BANDS)[number];
export const LEAD_DAYS_BANDS = ["0-1", "2-7", "8-30", "31+"] as const;
export type LeadDaysBand = (typeof LEAD_DAYS_BANDS)[number];

export interface FunnelEventInput {
  event: FunnelEventName;
  outcome: string;
  cabin?: CabinClass;
  passengerBand?: PassengerBand;
  leadDaysBand?: LeadDaysBand;
}

/** Exactly what leaves the browser — nothing else, ever. */
export interface FunnelEventPayload {
  event: FunnelEventName;
  outcome: string;
  cabin?: CabinClass;
  passengerBand?: PassengerBand;
  leadDaysBand?: LeadDaysBand;
}

const TERMINAL_EVENTS: ReadonlySet<FunnelEventName> = new Set([
  "hold_created", "payment_completed", "ticket_issued",
]);

/** Coarse passenger band; the exact count never leaves the page. */
export function passengerBand(totalPassengers: number): PassengerBand | undefined {
  if (!Number.isFinite(totalPassengers) || totalPassengers < 1) return undefined;
  if (totalPassengers === 1) return "1";
  if (totalPassengers === 2) return "2";
  if (totalPassengers <= 4) return "3-4";
  return "5+";
}

/**
 * Coarse days-until-departure band from a YYYY-MM-DD date. The date
 * itself is not sent. `today` is injectable for tests; an invalid
 * or past date yields undefined (dimension omitted, event kept).
 */
export function leadDaysBand(
  departureDate: string,
  today: Date = new Date(),
): LeadDaysBand | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(departureDate);
  if (!match) return undefined;
  const depart = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const days = Math.round((depart - start) / 86_400_000);
  if (days < 0) return undefined;
  if (days <= 1) return "0-1";
  if (days <= 7) return "2-7";
  if (days <= 30) return "8-30";
  return "31+";
}

/**
 * Build the wire payload from untrusted input: allowlisted fields
 * with allowlisted values only. Unknown event, or an outcome not
 * allowed for that event, drops the event (null). Invalid optional
 * dimensions are omitted rather than sent. Extra fields (ids, PII,
 * money, URLs...) are stripped, never forwarded.
 */
export function buildFunnelPayload(input: unknown): FunnelEventPayload | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  const event = FUNNEL_EVENTS.find((e) => e === raw.event);
  if (!event) return null;
  if (typeof raw.outcome !== "string" || !FUNNEL_OUTCOMES[event].includes(raw.outcome)) {
    return null;
  }
  const payload: FunnelEventPayload = { event, outcome: raw.outcome };
  if (ANALYTICS_CABINS.includes(raw.cabin as CabinClass)) {
    payload.cabin = raw.cabin as CabinClass;
  }
  if (PASSENGER_BANDS.includes(raw.passengerBand as PassengerBand)) {
    payload.passengerBand = raw.passengerBand as PassengerBand;
  }
  if (LEAD_DAYS_BANDS.includes(raw.leadDaysBand as LeadDaysBand)) {
    payload.leadDaysBand = raw.leadDaysBand as LeadDaysBand;
  }
  return payload;
}

export type FunnelSender = (payload: FunnelEventPayload) => Promise<unknown>;

/**
 * Default sender: same-origin first-party POST, no credentials (the
 * guest session cookie stays home), keepalive so a milestone fired
 * just before navigation still lands. No third-party vendor.
 */
const defaultSender: FunnelSender = (payload) =>
  fetch("/api/v1/analytics/events", {
    method: "POST",
    credentials: "omit",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

export class FunnelAnalytics {
  private readonly sentTerminal = new Set<FunnelEventName>();
  /** Set by checkout when a hold was submitted from this page, so
   *  the first HELD observation on the order screen counts even
   *  though no earlier status was observed there. A reload never
   *  sets this, so a reloaded HELD/TICKETED page stays uncounted. */
  private holdSubmitted = false;

  constructor(private readonly sender: FunnelSender = defaultSender) {}

  /**
   * Emit one funnel event. Returns true when a send was attempted.
   * Never throws and never awaits the network in the caller's path
   * beyond starting the request.
   */
  track(input: FunnelEventInput): boolean {
    try {
      const payload = buildFunnelPayload(input);
      if (!payload) return false;
      if (TERMINAL_EVENTS.has(payload.event)) {
        if (this.sentTerminal.has(payload.event)) return false;
        // Mark before sending: a failed send is dropped, not
        // retried, so a milestone can never be counted twice.
        this.sentTerminal.add(payload.event);
      }
      void Promise.resolve()
        .then(() => this.sender(payload))
        .catch(() => { /* analytics is lossy; booking flow wins */ });
      return true;
    } catch {
      return false;
    }
  }

  /** Checkout submitted a hold from this page session. */
  markHoldSubmitted(): void {
    this.holdSubmitted = true;
  }

  /**
   * Order-status observation from the order screen poll.
   * hold_created fires on a transition into HELD observed here, or
   * on the first HELD seen after this page submitted the hold.
   * ticket_issued fires only on a transition into TICKETED
   * observed here — first sight of an already-TICKETED order
   * (reload, shared link, lookup) emits nothing.
   */
  observeOrderStatus(
    previous: string | null,
    next: string,
    dimensions: Omit<FunnelEventInput, "event" | "outcome"> = {},
  ): void {
    if (next === "HELD" && previous !== "HELD" &&
        (previous !== null || this.holdSubmitted)) {
      this.holdSubmitted = false;
      this.track({ event: "hold_created", outcome: "held", ...dimensions });
    }
    if (next === "TICKETED" && previous !== null && previous !== "TICKETED") {
      this.track({ event: "ticket_issued", outcome: "ticketed", ...dimensions });
    }
  }

  /**
   * Payment-status observation. payment_completed fires only on a
   * transition into PAID observed in this page session; a first
   * read that is already PAID (reload, return in a new tab) emits
   * nothing, so reloads cannot inflate the funnel.
   */
  observePaymentStatus(
    previous: string | null,
    next: string | null,
    dimensions: Omit<FunnelEventInput, "event" | "outcome"> = {},
  ): void {
    if (next === "PAID" && previous !== null && previous !== "PAID") {
      this.track({ event: "payment_completed", outcome: "paid", ...dimensions });
    }
  }
}

/** Page-session singleton used by App.tsx. */
export const funnelAnalytics = new FunnelAnalytics();

/* ---------------- SEO: dynamic robots meta (OTA-070) ----------------
 * Hash routes are never sent to a server or crawler, so this is a
 * best-effort signal for renderers that do execute JS, layered with
 * robots.txt + X-Robots-Tag on /api/ (nginx.conf). Private screens
 * (order, lookup, support) are noindex; the public search landing
 * stays indexable. No canonical/sitemap is declared: there is no
 * production domain yet, and inventing one would be worse than
 * omitting it (docs/analytics-seo.md). */
const PRIVATE_HASH_PREFIXES = ["#/don-hang", "#/tra-cuu", "#/ho-tro"];

export function robotsMetaForHash(hash: string): string {
  return PRIVATE_HASH_PREFIXES.some((prefix) => hash.startsWith(prefix))
    ? "noindex, nofollow, noarchive"
    : "index, follow";
}

/** Create or update <meta name="robots"> for the current hash. */
export function applyRobotsMeta(hash: string, doc: Document = document): void {
  let meta = doc.querySelector<HTMLMetaElement>('meta[name="robots"]');
  if (!meta) {
    meta = doc.createElement("meta");
    meta.name = "robots";
    doc.head.appendChild(meta);
  }
  meta.content = robotsMetaForHash(hash);
}
