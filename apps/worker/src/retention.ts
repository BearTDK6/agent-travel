/**
 * OTA-068 (#69): retention purge for expired ephemeral data.
 *
 * TTLs already stop expired rows from being *used* (OTP challenge
 * 5m, lookup grant 15m, search cache 30m, quote 15m), but nothing
 * ever deleted them: lookup challenges kept contact/OTP HMACs,
 * grants kept session bindings, and searches/quotes kept session
 * ids forever. This purge runs hourly from the worker loop and
 * deletes only rows that are both expired and unreferenced, in
 * FK-safe order, in one transaction.
 *
 * Deliberately NOT purged (retention is a PO/legal decision, see
 * docs/data-security-review.md): orders + passengers/contact PII,
 * payment transactions/refunds, ticketing attempts/documents,
 * order_events, support cases/notes/audit, idempotency keys.
 * Counts only are returned/logged — never row content.
 */
import type { Db } from "./hold.js";

/** Purge cadence in the worker loop: hourly, not per poll. */
export const RETENTION_INTERVAL_MS = 3600_000;

/** Challenges survive expiry by the 15-minute lookup rate-limit
 *  window so purge can never reset the per-key/session counters. */
const CHALLENGE_GRACE_MS = 15 * 60_000;
/** Expired searches/quotes with no order are kept 30 days for
 *  support/debugging, then deleted (session linkage included). */
const SEARCH_QUOTE_RETENTION_MS = 30 * 24 * 3600_000;
/** Terminal notifications (destination already cleared) are kept
 *  90 days as delivery evidence, then deleted. */
const NOTIFICATION_RETENTION_MS = 90 * 24 * 3600_000;
/** Heartbeats from long-dead workers are kept 30 days; the
 *  freshest row is always kept (it is the WORKER_DOWN signal). */
const HEARTBEAT_RETENTION_MS = 30 * 24 * 3600_000;

export interface RetentionCounts {
  lookupGrants: number;
  otpOutbox: number;
  lookupChallenges: number;
  quotes: number;
  searches: number;
  notifications: number;
  heartbeats: number;
}

export async function purgeExpiredEphemeralData(
  db: Db,
  now: Date = new Date(),
): Promise<RetentionCounts> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const del = async (sql: string, params: unknown[]): Promise<number> => {
      const { rowCount } = await client.query(sql, params);
      return rowCount ?? 0;
    };
    // 1. Expired read grants (hash + session binding).
    const lookupGrants = await del(
      `DELETE FROM order_lookup_grants WHERE expires_at <= $1::timestamptz`,
      [now],
    );
    // 2. Expired OTP deliveries (encrypted destination + OTP). A
    //    SENDING row is mid-send and is never purged under the
    //    sender; it becomes terminal/expired and is purged next run.
    const otpOutbox = await del(
      `DELETE FROM order_lookup_otp_outbox
        WHERE expires_at <= $1::timestamptz AND status <> 'SENDING'`,
      [now],
    );
    // 3. Challenges past expiry + rate-limit grace, once their
    //    outbox row is gone (FK).
    const lookupChallenges = await del(
      `DELETE FROM order_lookup_challenges c
        WHERE c.expires_at <= $1::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM order_lookup_otp_outbox o WHERE o.challenge_id = c.id
          )`,
      [new Date(now.getTime() - CHALLENGE_GRACE_MS)],
    );
    // 4. Expired quotes no order was created from.
    const quotes = await del(
      `DELETE FROM quotes q
        WHERE q.expires_at <= $1::timestamptz
          AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.quote_id = q.quote_id)`,
      [new Date(now.getTime() - SEARCH_QUOTE_RETENTION_MS)],
    );
    // 5. Expired searches no quote references (legacy rows without
    //    expires_at age from created_at, matching the read path
    //    that treats them as already expired).
    const searches = await del(
      `DELETE FROM flight_searches s
        WHERE COALESCE(s.expires_at, s.created_at) <= $1::timestamptz
          AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.search_id = s.search_id)`,
      [new Date(now.getTime() - SEARCH_QUOTE_RETENTION_MS)],
    );
    // 6. Terminal notifications past the evidence window.
    const notifications = await del(
      `DELETE FROM notification_outbox
        WHERE status IN ('SENT', 'FAILED', 'SKIPPED')
          AND updated_at <= $1::timestamptz`,
      [new Date(now.getTime() - NOTIFICATION_RETENTION_MS)],
    );
    // 7. Heartbeats from workers dead for 30+ days, keeping the
    //    freshest row whatever its age.
    const heartbeats = await del(
      `DELETE FROM worker_heartbeats h
        WHERE h.last_seen_at <= $1::timestamptz
          AND h.worker_id <> (
            SELECT worker_id FROM worker_heartbeats
             ORDER BY last_seen_at DESC LIMIT 1
          )`,
      [new Date(now.getTime() - HEARTBEAT_RETENTION_MS)],
    );
    await client.query("COMMIT");
    return {
      lookupGrants, otpOutbox, lookupChallenges, quotes, searches,
      notifications, heartbeats,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
