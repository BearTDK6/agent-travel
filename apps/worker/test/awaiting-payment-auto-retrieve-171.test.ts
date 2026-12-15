import { describe, expect, it } from "vitest";
import {
  awaitingPaymentAutoRetrieveDue,
  processOnce,
  type AwaitingPaymentAutoRetrieveCandidate,
  type Db,
  type DbClient,
} from "../src/hold.js";

/**
 * #171: the worker re-reads AWAITING_PAYMENT orders from the provider
 * on its own, so a customer who scanned the QR and closed the page
 * still lands HELD with a PNR. Bounded poll: 60s interval, 48h order
 * age, 2h grace past the provider deadline.
 */

const NOW = new Date("2026-12-16T03:10:00+07:00");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;

function candidate(
  overrides: Partial<AwaitingPaymentAutoRetrieveCandidate> = {},
): AwaitingPaymentAutoRetrieveCandidate {
  return {
    status: "AWAITING_PAYMENT",
    providerBookingCode: "DRAFT-TEST1",
    createdAt: ago(10 * MIN),
    lastRetrievedAt: null,
    payBy: null,
    holdUntil: null,
    ...overrides,
  };
}

describe("awaitingPaymentAutoRetrieveDue (#171)", () => {
  it("due when never retrieved and the order is older than the interval", () => {
    expect(awaitingPaymentAutoRetrieveDue(candidate(), NOW)).toBe(true);
  });

  it("not due in the first minute after booking (book response is the last read)", () => {
    expect(
      awaitingPaymentAutoRetrieveDue(candidate({ createdAt: ago(30_000) }), NOW),
    ).toBe(false);
  });

  it("interval runs from the last retrieve", () => {
    expect(
      awaitingPaymentAutoRetrieveDue(candidate({ lastRetrievedAt: ago(59_000) }), NOW),
    ).toBe(false);
    expect(
      awaitingPaymentAutoRetrieveDue(candidate({ lastRetrievedAt: ago(MIN) }), NOW),
    ).toBe(true);
  });

  it("only AWAITING_PAYMENT orders with a provider booking code", () => {
    expect(awaitingPaymentAutoRetrieveDue(candidate({ status: "HELD" }), NOW)).toBe(false);
    expect(
      awaitingPaymentAutoRetrieveDue(candidate({ providerBookingCode: null }), NOW),
    ).toBe(false);
    expect(
      awaitingPaymentAutoRetrieveDue(candidate({ providerBookingCode: "  " }), NOW),
    ).toBe(false);
  });

  it("stops after 48h order age", () => {
    expect(
      awaitingPaymentAutoRetrieveDue(candidate({ createdAt: ago(48 * HOUR + 1) }), NOW),
    ).toBe(false);
    expect(
      awaitingPaymentAutoRetrieveDue(candidate({ createdAt: ago(48 * HOUR) }), NOW),
    ).toBe(true);
  });

  it("catches late payment within 2h past the provider deadline, then stops", () => {
    expect(awaitingPaymentAutoRetrieveDue(candidate({ payBy: ago(HOUR) }), NOW)).toBe(true);
    expect(
      awaitingPaymentAutoRetrieveDue(candidate({ payBy: ago(2 * HOUR + 1) }), NOW),
    ).toBe(false);
  });

  it("payBy wins over holdUntil; missing/invalid deadline invents nothing", () => {
    // payBy still in the future even though holdUntil is long past.
    expect(
      awaitingPaymentAutoRetrieveDue(
        candidate({ payBy: new Date(NOW.getTime() + HOUR), holdUntil: ago(5 * HOUR) }),
        NOW,
      ),
    ).toBe(true);
    // No usable deadline: still re-read inside the 48h window.
    expect(
      awaitingPaymentAutoRetrieveDue(
        candidate({ payBy: "not-a-date", holdUntil: null }),
        NOW,
      ),
    ).toBe(true);
    // Invalid payBy falls back to a usable holdUntil past the grace.
    expect(
      awaitingPaymentAutoRetrieveDue(
        candidate({ payBy: "not-a-date", holdUntil: ago(3 * HOUR) }),
        NOW,
      ),
    ).toBe(false);
  });

  it("unusable timestamps are never due", () => {
    expect(awaitingPaymentAutoRetrieveDue(candidate({ createdAt: null }), NOW)).toBe(false);
    expect(
      awaitingPaymentAutoRetrieveDue(candidate({ lastRetrievedAt: "junk" }), NOW),
    ).toBe(false);
  });
});

/** Minimal DB stand-in: no expiry/reconcile/hold work, one candidate. */
class FakeDb implements Db {
  queries: { sql: string; params: unknown[] }[] = [];
  constructor(private candidateRow: Record<string, unknown> | null) {}
  async connect(): Promise<DbClient> {
    const query = async (sql: string, params: unknown[] = []) => {
      this.queries.push({ sql, params });
      const rows = (r: Record<string, unknown>[]) => ({ rows: r, rowCount: r.length });
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return rows([]);
      if (sql.includes("provider_booking_code IS NOT NULL")) {
        return rows(this.candidateRow ? [this.candidateRow] : []);
      }
      return rows([]);
    };
    return { release() {}, query };
  }
}

const candidateRow = (overrides: Record<string, unknown> = {}) => ({
  id: "order-1",
  session_id: "s1",
  status: "AWAITING_PAYMENT",
  provider_booking_code: "DRAFT-TEST1",
  created_at: ago(10 * MIN),
  last_retrieved_at: null,
  pay_by: null,
  hold_until: null,
  ...overrides,
});

describe("processOnce auto-retrieve enqueue (#171)", () => {
  it("queues one PENDING retrieve for a due awaiting-payment order", async () => {
    const db = new FakeDb(candidateRow());
    const outcome = await processOnce(db, NOW);
    expect(outcome).toEqual({ action: "idle" });
    const inserts = db.queries.filter((q) =>
      q.sql.includes("INSERT INTO retrieve_requests"));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].sql).toContain("ON CONFLICT (order_id) WHERE status = 'PENDING'");
    expect(inserts[0].sql).toContain("'auto:awaiting-payment'");
    expect(inserts[0].params[1]).toBe("order-1");
    expect(inserts[0].params[2]).toBe("s1");
  });

  it("filters the bounds in SQL so stale orders cannot starve the LIMIT scan", async () => {
    const db = new FakeDb(candidateRow());
    await processOnce(db, NOW);
    const candidates = db.queries.filter((q) =>
      q.sql.includes("provider_booking_code IS NOT NULL"));
    expect(candidates).toHaveLength(1);
    const { sql, params } = candidates[0];
    // Mirror of awaitingPaymentAutoRetrieveDue: 48h age, 60s interval,
    // 2h deadline grace, blank booking code excluded — all before LIMIT.
    expect(sql).toContain("btrim(provider_booking_code) <> ''");
    expect(sql).toContain("created_at >= $1::timestamptz");
    expect(sql).toContain("COALESCE(last_retrieved_at, created_at) <= $2::timestamptz");
    expect(sql).toContain("COALESCE(pay_by, hold_until) IS NULL");
    expect(sql).toContain("COALESCE(pay_by, hold_until) >= $3::timestamptz");
    expect(sql.indexOf("created_at >= $1")).toBeLessThan(sql.indexOf("LIMIT 20"));
    expect(params).toEqual([
      ago(48 * HOUR),
      ago(MIN),
      ago(2 * HOUR),
    ]);
  });

  it("queues nothing when the last retrieve is fresh", async () => {
    const db = new FakeDb(candidateRow({ last_retrieved_at: ago(10_000) }));
    const outcome = await processOnce(db, NOW);
    expect(outcome).toEqual({ action: "idle" });
    expect(
      db.queries.some((q) => q.sql.includes("INSERT INTO retrieve_requests")),
    ).toBe(false);
  });
});
