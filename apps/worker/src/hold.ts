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
 *   UNKNOWN --reconcile after ~5s by client_ref---> DONE   (order HELD)
 *   DISPATCHING stale >30s (worker died mid-flight) is reconciled exactly
 *   like UNKNOWN: never re-dispatch, look the hold up by client_ref.
 *   DONE is terminal and is never processed again, so a restart cannot
 *   double-book.
 *
 * The fake provider is in-process and instant, so one unit of work runs in a
 * single short transaction. A real provider call must NOT hold this
 * transaction open: claim + commit DISPATCHING first, call the provider,
 * then record the outcome (UNKNOWN on lost response) in a second
 * transaction. The reconcile path below already covers that crash window.
 */
import { createHash } from "node:crypto";

export const HOLD_DURATION_MS = 2 * 60 * 60 * 1000; // hold_until = now + 2h
export const RECONCILE_AFTER_MS = 5_000; // UNKNOWN -> reconcile after ~5s
export const STALE_DISPATCHING_MS = 30_000; // DISPATCHING older than this is stale

export type HoldScenario = "success" | "lost-response" | (string & {});

export interface HoldCommandRow {
  id: string;
  order_id: string;
  client_ref: string;
  scenario: string | null;
  status: string;
  attempts: number;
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
      action: "held" | "unknown" | "reconciled";
      commandId: string;
      orderId: string;
      scenario: string | null;
      attempts: number;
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

const RECONCILE_CANDIDATE_SQL = `
  SELECT id, order_id, client_ref, scenario, status, attempts
  FROM hold_commands
  WHERE (status = 'UNKNOWN' AND updated_at <= $1::timestamptz - ($2::bigint * interval '1 millisecond'))
     OR (status = 'DISPATCHING' AND updated_at <= $1::timestamptz - ($3::bigint * interval '1 millisecond'))
  ORDER BY updated_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED`;

const CLAIM_PENDING_SQL = `
  SELECT id, order_id, client_ref, scenario, status, attempts
  FROM hold_commands
  WHERE status = 'PENDING'
  ORDER BY created_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED`;

// COALESCE keeps an already-issued hold_code/hold_until stable when a
// reconcile re-runs over an order that was in fact held before the crash.
const MARK_ORDER_HELD_SQL = `
  UPDATE orders
  SET status = 'HELD',
      hold_code = COALESCE(hold_code, $2),
      hold_until = COALESCE(hold_until, $3::timestamptz),
      updated_at = $1::timestamptz
  WHERE id = $4`;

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
  WHERE id = $2 AND status <> 'HELD'`;

/**
 * Process at most one unit of work: first a due reconcile (UNKNOWN past the
 * reconcile delay, or stale DISPATCHING), otherwise the oldest PENDING
 * command. Returns "idle" when there is nothing to do. Throws on DB errors
 * so the caller can back off; the transaction is rolled back, leaving the
 * command in its previous durable state for the next attempt.
 */
export async function processOnce(db: Db, now: Date = new Date()): Promise<ProcessOutcome> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");

    const reconcile = await client.query<HoldCommandRow>(RECONCILE_CANDIDATE_SQL, [
      now,
      RECONCILE_AFTER_MS,
      STALE_DISPATCHING_MS,
    ]);
    if (reconcile.rows.length > 0) {
      const cmd = reconcile.rows[0];
      // Look the hold up by client_ref (fake provider: it always exists,
      // the response was merely lost). Never send a second hold command.
      await client.query(MARK_ORDER_HELD_SQL, [
        now,
        holdCodeFor(cmd.client_ref),
        new Date(now.getTime() + HOLD_DURATION_MS),
        cmd.order_id,
      ]);
      await client.query(
        "UPDATE hold_commands SET status = 'DONE', updated_at = $1::timestamptz WHERE id = $2",
        [now, cmd.id],
      );
      // OTA-029: reconcile outcome recorded in the same transaction.
      await client.query(INSERT_EVENT_SQL, [
        cmd.order_id,
        "BOOK_RECONCILED",
        JSON.stringify({ commandId: cmd.id, scenario: cmd.scenario }),
      ]);
      await client.query("COMMIT");
      return {
        action: "reconciled",
        commandId: cmd.id,
        orderId: cmd.order_id,
        scenario: cmd.scenario,
        attempts: cmd.attempts,
      };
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

    if (cmd.scenario === "lost-response") {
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
      await client.query("COMMIT");
      return {
        action: "unknown",
        commandId: cmd.id,
        orderId: cmd.order_id,
        scenario: cmd.scenario,
        attempts,
      };
    }

    // Default / 'success' scenario: fake provider confirms the hold.
    await client.query(MARK_ORDER_HELD_SQL, [
      now,
      holdCodeFor(cmd.client_ref),
      new Date(now.getTime() + HOLD_DURATION_MS),
      cmd.order_id,
    ]);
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
