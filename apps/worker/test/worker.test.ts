import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { backoffDelayMs, workerStatus } from "../src/index.js";
import {
  HOLD_DURATION_MS,
  MAX_RECONCILE_ATTEMPTS,
  applyPriceMismatch,
  confirmHold,
  holdCodeFor,
  isPriceMismatch,
  lookupByReference,
  providerHoldDeadline,
  reconcileBackoffMs,
  pnrFor,
  processOnce,
  referenceHash,
  retrieveBooking,
  type Db,
  type DbClient,
  type HoldProvider,
  type QueryResult,
} from "../src/hold.js";

interface FakeCommand {
  id: string;
  order_id: string;
  client_ref: string;
  scenario: string | null;
  status: string;
  attempts: number;
  /** OTA-032: bounded reconcile-by-reference state. */
  reconcile_attempts: number;
  next_reconcile_at: Date | null;
  escalated_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface FakeOrder {
  id: string;
  session_id: string;
  created_at: Date;
  status: string;
  /** OTA-031: the booking's scenario lives on the order (the real SQL
   *  reads o.scenario, not the hold command's copy). */
  scenario: string | null;
  hold_code: string | null;
  hold_until: Date | null;
  /** #162/#171: Airdata draft booking code. */
  provider_booking_code: string | null;
  /** #171: provider paymentStatus (PAID-like = QR already paid). */
  provider_payment_status: string | null;
  /** #333: gateway money recorded (payment_transactions PAID-like). */
  recorded_payment: boolean;
  total_price_vnd: number;
  service_fee_vnd: number;
  pnr: string | null;
  booked_total_price_vnd: number | null;
  price_delta_vnd: number | null;
  /** OTA-031: provider-side version of the last applied retrieve. */
  retrieve_version: number;
  last_retrieved_at: Date | null;
  /** OTA-032: payment lock + support hand-off. */
  payment_lock_expires_at: Date | null;
  support_escalated_at: Date | null;
  pay_by: Date | null;
  updated_at: Date;
  /** OTA-043: schedule change + leg upsert inputs + notify facts. */
  schedule_changed_at: Date | null;
  /** OTA-044: post-hold price mismatch flag. */
  price_mismatch_at: Date | null;
  passenger_count: number;
  departure_at: string;
  order_code: string;
  contact: { email: string };
  offer: {
    origin: string; destination: string; departureAt: string;
    tripType?: string;
    legs?: { direction: string; departureAt: string }[];
    selectedPackage?: {
      directionPrices?: { direction: string; totalPriceVnd: number }[];
    };
  };
}

/** OTA-043: mirror of the order_pnrs table. */
interface FakeLeg {
  order_id: string;
  direction: string;
  status: string;
  pnr: string | null;
  passenger_count: number;
  departure_at: Date | null;
  previous_departure_at: Date | null;
  schedule_changed: boolean;
  reason: string | null;
  /** OTA-RT-01 per-direction hold code / pure fare / deadlines. */
  hold_code: string | null;
  total_price_vnd: number | null;
  hold_until: Date | null;
  pay_by: Date | null;
}

/** OTA-041/043: mirror of notification_outbox (kind + dedupe only). */
interface FakeNotification {
  order_id: string;
  kind: string;
  dedupe_key: string;
}

/** OTA-031: mirror of the retrieve_requests table. */
interface FakeRetrieve {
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

interface FakeEvent {
  order_id: string;
  type: string;
  payload: Record<string, unknown>;
}

/** OTA-030: mirror of the reconciliation_log table. */
interface FakeRecon {
  order_id: string;
  command_id: string;
  outcome: string;
  reference_hash: string;
  price_delta_vnd: number | null;
  note: string;
}

/**
 * In-memory stand-in for PostgreSQL that interprets exactly the statements
 * hold.ts issues (and throws on anything else, so SQL drift fails loudly).
 * BEGIN snapshots state and ROLLBACK restores it, mirroring a real tx.
 */
class FakeDb implements Db {
  commands: FakeCommand[] = [];
  orders: FakeOrder[] = [];
  /** OTA-029: mirror of the order_events table. */
  events: FakeEvent[] = [];
  /** OTA-030: mirror of the reconciliation_log table. */
  reconciliation: FakeRecon[] = [];
  /** OTA-031: mirror of the retrieve_requests table. */
  retrieves: FakeRetrieve[] = [];
  /** OTA-043: mirror of order_pnrs. */
  orderPnrs: FakeLeg[] = [];
  /** OTA-041/043: mirror of notification_outbox. */
  notifications: FakeNotification[] = [];
  queries: string[] = [];
  failOn: string | null = null;
  /** #124: simulate the payment-lock expiry sweep committing EXPIRED
   *  after a retrieve read the order but before its apply UPDATE —
   *  the flip happens inside the apply statement itself, so only a
   *  guard in the real SQL can stop the resurrection. */
  expireBeforeRetrieveApply = false;
  private snapshot: {
    commands: FakeCommand[];
    orders: FakeOrder[];
    events: FakeEvent[];
    reconciliation: FakeRecon[];
    retrieves: FakeRetrieve[];
    orderPnrs: FakeLeg[];
    notifications: FakeNotification[];
  } | null = null;

  async connect(): Promise<DbClient> {
    return {
      query: async <Row>(text: string, params: unknown[] = []): Promise<QueryResult<Row>> =>
        this.query(text, params) as Promise<QueryResult<Row>>,
      release: () => undefined,
    };
  }

  private clone() {
    return structuredClone({
      commands: this.commands,
      orders: this.orders,
      events: this.events,
      reconciliation: this.reconciliation,
      retrieves: this.retrieves,
      orderPnrs: this.orderPnrs,
      notifications: this.notifications,
    });
  }

  private async query(text: string, params: unknown[]): Promise<QueryResult<unknown>> {
    const sql = text.replace(/\s+/g, " ").trim();
    this.queries.push(sql);
    if (this.failOn && sql.includes(this.failOn)) {
      throw new Error("simulated DB failure");
    }
    if (sql === "BEGIN") {
      this.snapshot = this.clone();
      return { rows: [], rowCount: 0 };
    }
    if (sql === "COMMIT") {
      this.snapshot = null;
      return { rows: [], rowCount: 0 };
    }
    if (sql === "ROLLBACK") {
      if (this.snapshot) {
        this.commands = this.snapshot.commands;
        this.orders = this.snapshot.orders;
        this.events = this.snapshot.events;
        this.reconciliation = this.snapshot.reconciliation;
        this.retrieves = this.snapshot.retrieves;
        this.orderPnrs = this.snapshot.orderPnrs;
        this.notifications = this.snapshot.notifications;
        this.snapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    // OTA-032: payment-lock expiry sweep (before the UNKNOWN branch:
    // this SELECT also mentions UNKNOWN).
    if (sql.startsWith("SELECT") && sql.includes("payment_lock_expires_at <=")) {
      const [now] = params as [Date];
      const due = this.orders
        .filter(
          (o) =>
            (o.status === "HELD" || o.status === "UNKNOWN") &&
            o.payment_lock_expires_at !== null &&
            o.payment_lock_expires_at.getTime() <= now.getTime(),
        )
        .sort((a, b) => (a.payment_lock_expires_at?.getTime() ?? 0) - (b.payment_lock_expires_at?.getTime() ?? 0));
      const order = due[0];
      if (!order) return { rows: [], rowCount: 0 };
      const cmd = this.mustCommand(this.commands.find((c) => c.order_id === order.id)?.id ?? "");
      return {
        rows: [{
          order_id: order.id, order_status: order.status, command_id: cmd.id,
          client_ref: cmd.client_ref, scenario: cmd.scenario, attempts: cmd.attempts,
          provider_payment_status: order.provider_payment_status,
          recorded_payment: order.recorded_payment,
        }],
        rowCount: 1,
      };
    }
    // OTA-032: order transitions owned by the expiry/escalation paths.
    if (sql.startsWith("UPDATE orders") && sql.includes("SET status = 'EXPIRED'")) {
      const [now, orderId] = params as [Date, string];
      const order = this.mustOrder(orderId);
      if (order.status === "HELD" || order.status === "UNKNOWN") order.status = "EXPIRED";
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE orders") && sql.includes("SET status = 'SUPPORT_REVIEW'")) {
      const [now, orderId] = params as [Date, string];
      const order = this.mustOrder(orderId);
      if (order.status !== "HELD") {
        order.status = "SUPPORT_REVIEW";
        order.support_escalated_at = now;
        order.payment_lock_expires_at = now;
      }
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE orders") && sql.includes("payment_lock_expires_at = COALESCE") && !sql.includes("SET status")) {
      const [now, lockUntil, orderId] = params as [Date, Date, string];
      const order = this.mustOrder(orderId);
      order.payment_lock_expires_at = order.payment_lock_expires_at ?? lockUntil;
      order.pay_by = order.pay_by ?? lockUntil;
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // #171: auto-retrieve candidates (AWAITING_PAYMENT + provider code).
    if (sql.startsWith("SELECT") && sql.includes("provider_booking_code IS NOT NULL")) {
      const rows = this.orders
        .filter((o) => o.status === "AWAITING_PAYMENT" && o.provider_booking_code !== null)
        .map((o) => ({
          id: o.id,
          session_id: o.session_id,
          status: o.status,
          provider_booking_code: o.provider_booking_code,
          created_at: o.created_at,
          last_retrieved_at: o.last_retrieved_at,
          pay_by: o.pay_by,
          hold_until: o.hold_until,
        }));
      return { rows, rowCount: rows.length };
    }
    // OTA-031: claim the oldest PENDING retrieve request. This branch
    // must come before the hold-commands PENDING branch below: both
    // SELECTs contain "status = 'PENDING'".
    if (sql.startsWith("SELECT") && sql.includes("FROM retrieve_requests")) {
      const pending = this.retrieves
        .filter((r) => r.status === "PENDING")
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
      return { rows: pending.slice(0, 1), rowCount: Math.min(pending.length, 1) };
    }
    // OTA-031: load the order + its hold command for a retrieve. Before
    // the pricing branch: this SELECT also mentions total_price_vnd.
    if (sql.startsWith("SELECT") && sql.includes("LEFT JOIN hold_commands")) {
      const [orderId] = params as [string];
      const order = this.orders.find((o) => o.id === orderId);
      if (!order) return { rows: [], rowCount: 0 };
      const cmd = this.commands.find((c) => c.order_id === orderId);
      return {
        rows: [{
          id: order.id,
          status: order.status,
          scenario: order.scenario,
          total_price_vnd: order.total_price_vnd,
          service_fee_vnd: order.service_fee_vnd,
          retrieve_version: order.retrieve_version,
          command_id: cmd?.id ?? null,
          client_ref: cmd?.client_ref ?? null,
          command_status: cmd?.status ?? null,
          command_updated_at: cmd?.updated_at ?? null,
          passenger_count: order.passenger_count,
          departure_at: order.departure_at,
          offer: order.offer,
          hold_until: order.hold_until,
          pay_by: order.pay_by,
          schedule_changed_at: order.schedule_changed_at,
          price_delta_vnd: order.price_delta_vnd,
          price_mismatch_at: order.price_mismatch_at,
          provider_payment_status: order.provider_payment_status,
          recorded_payment: order.recorded_payment,
        }],
        rowCount: 1,
      };
    }
    // OTA-031: resolve a retrieve request (DONE + outcome).
    if (sql.startsWith("UPDATE retrieve_requests")) {
      const [id, outcome, sourceVersion, note, now] = params as [string, string, number | null, string, Date];
      const req = this.retrieves.find((r) => r.id === id);
      if (!req) throw new Error(`no retrieve request ${id}`);
      req.status = "DONE";
      req.outcome = outcome;
      req.source_version = sourceVersion;
      req.note = note;
      req.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // OTA-031: version-guarded retrieve apply. The `retrieve_version <`
    // guard is real here: rowCount 0 when a newer sync already landed.
    if (sql.startsWith("UPDATE orders") && sql.includes("retrieve_version")) {
      if (this.expireBeforeRetrieveApply) {
        // Concurrent expiry sweep won the race (see field comment).
        this.mustOrder(params[0] as string).status = "EXPIRED";
        this.expireBeforeRetrieveApply = false;
      }
      // Mirror the SQL guard faithfully: EXPIRED is only excluded when
      // the statement itself says so.
      const expiredExcluded = sql.includes("'EXPIRED'");
      if (sql.includes("SET status = 'PARTIAL'")) {
        const [orderId, holdCode, holdUntil, pnr, now, sourceVersion] = params as [
          string, string, Date, string, Date, number,
        ];
        const order = this.mustOrder(orderId);
        if (order.status === "HELD" || (expiredExcluded && order.status === "EXPIRED") || order.retrieve_version >= sourceVersion) {
          return { rows: [], rowCount: 0 };
        }
        order.status = "PARTIAL";
        order.hold_code = order.hold_code ?? holdCode;
        order.hold_until = order.hold_until ?? holdUntil;
        order.pnr = order.pnr ?? pnr;
        order.pay_by = null;
        order.payment_lock_expires_at = null;
        order.support_escalated_at = now;
        order.retrieve_version = sourceVersion;
        order.last_retrieved_at = now;
        order.updated_at = now;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("SET status = 'REJECTED'")) {
        const [orderId, sourceVersion, now] = params as [string, number, Date];
        const order = this.mustOrder(orderId);
        if (order.status === "HELD" || (expiredExcluded && order.status === "EXPIRED") || order.retrieve_version >= sourceVersion) {
          return { rows: [], rowCount: 0 };
        }
        order.status = "REJECTED";
        order.retrieve_version = sourceVersion;
        order.last_retrieved_at = now;
        order.updated_at = now;
        return { rows: [], rowCount: 1 };
      }
      const [orderId, status, holdCode, holdUntil, pnr, bookedTotal, priceDelta, sourceVersion, now] = params as [
        string, string, string, Date, string, number, number, number, Date,
      ];
      const order = this.mustOrder(orderId);
      if ((expiredExcluded && order.status === "EXPIRED") || order.retrieve_version >= sourceVersion) {
        return { rows: [], rowCount: 0 };
      }
      order.status = status;
      order.hold_code = order.hold_code ?? holdCode;
      order.hold_until = order.hold_until ?? holdUntil;
      order.pnr = order.pnr ?? pnr;
      order.booked_total_price_vnd = order.booked_total_price_vnd ?? bookedTotal;
      order.price_delta_vnd = order.price_delta_vnd ?? priceDelta;
      order.retrieve_version = sourceVersion;
      order.payment_lock_expires_at = order.payment_lock_expires_at ?? holdUntil;
      order.pay_by = order.pay_by ?? holdUntil;
      order.last_retrieved_at = now;
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // OTA-031: mark the hold command DONE without touching updated_at —
    // the command's updated_at IS the provider version clock. Before
    // the generic hold_commands branch, which would move updated_at.
    if (sql.startsWith("UPDATE hold_commands") && sql.includes("SET status = 'DONE'") && !sql.includes("updated_at")) {
      const [id] = params as [string];
      const cmd = this.mustCommand(id);
      cmd.status = "DONE";
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT") && sql.includes("status = 'UNKNOWN'")) {
      const [now, reconcileMs, staleMs] = params as [Date, number, number];
      const due = this.commands
        .filter(
          (c) =>
            ((c.status === "UNKNOWN" && c.updated_at.getTime() <= now.getTime() - reconcileMs) ||
              (c.status === "DISPATCHING" && c.updated_at.getTime() <= now.getTime() - staleMs)) &&
            c.escalated_at === null &&
            (c.next_reconcile_at === null || c.next_reconcile_at.getTime() <= now.getTime()),
        )
        .sort((a, b) => a.updated_at.getTime() - b.updated_at.getTime());
      return { rows: due.slice(0, 1), rowCount: Math.min(due.length, 1) };
    }
    if (sql.startsWith("SELECT") && sql.includes("status = 'PENDING'")) {
      const pending = this.commands
        .filter((c) => c.status === "PENDING")
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
      return { rows: pending.slice(0, 1), rowCount: Math.min(pending.length, 1) };
    }
    // OTA-041: enqueueNotification reads the order's masked facts.
    // Before the pricing branch: this SELECT also mentions total_price_vnd.
    if (sql.startsWith("SELECT") && sql.includes("order_code, contact, offer")) {
      const [orderId] = params as [string];
      const order = this.orders.find((o) => o.id === orderId);
      if (!order) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          order_code: order.order_code,
          contact: order.contact,
          offer: order.offer,
          total_price_vnd: order.total_price_vnd,
          hold_until: order.hold_until,
        }],
        rowCount: 1,
      };
    }
    // OTA-030/043: order pricing + leg inputs for the confirmation.
    if (sql.startsWith("SELECT") && sql.includes("total_price_vnd")) {
      const [orderId] = params as [string];
      const order = this.mustOrder(orderId);
      return {
        rows: [{
          total_price_vnd: order.total_price_vnd,
          service_fee_vnd: order.service_fee_vnd,
          passenger_count: order.passenger_count,
          departure_at: order.departure_at,
          offer: order.offer,
          hold_until: order.hold_until,
          pay_by: order.pay_by,
        }],
        rowCount: 1,
      };
    }
    if (sql.startsWith("UPDATE hold_commands") && sql.includes("'DISPATCHING'")) {
      const [now, id] = params as [Date, string];
      const cmd = this.mustCommand(id);
      cmd.status = "DISPATCHING";
      cmd.attempts += 1;
      cmd.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // OTA-032: inconclusive lookup / escalation (before the generic
    // hold_commands branch, whose params differ).
    if (sql.startsWith("UPDATE hold_commands") && sql.includes("next_reconcile_at = $3")) {
      const [now, reconcileAttempts, nextAt, id] = params as [Date, number, Date, string];
      const cmd = this.mustCommand(id);
      cmd.status = "UNKNOWN";
      cmd.reconcile_attempts = reconcileAttempts;
      cmd.next_reconcile_at = nextAt;
      cmd.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE hold_commands") && sql.includes("SET status = 'ESCALATED'")) {
      const [now, reconcileAttempts, id] = params as [Date, number, string];
      const cmd = this.mustCommand(id);
      cmd.status = "ESCALATED";
      cmd.reconcile_attempts = reconcileAttempts;
      cmd.next_reconcile_at = null;
      cmd.escalated_at = now;
      cmd.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE hold_commands")) {
      const [now, id] = params as [Date, string];
      const cmd = this.mustCommand(id);
      cmd.status = sql.includes("'DONE'") ? "DONE" : "UNKNOWN";
      if (sql.includes("next_reconcile_at = NULL")) cmd.next_reconcile_at = null;
      cmd.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // OTA-043: partial hold (dispatch/reconcile) — payment stopped.
    if (sql.startsWith("UPDATE orders") && sql.includes("SET status = 'PARTIAL'")) {
      const [now, code, holdUntil, pnr, orderId] = params as [Date, string, Date, string, string];
      const order = this.mustOrder(orderId);
      if (order.status !== "HELD") {
        order.status = "PARTIAL";
        order.hold_code = order.hold_code ?? code;
        order.hold_until = order.hold_until ?? holdUntil;
        order.pnr = order.pnr ?? pnr;
        order.pay_by = null;
        order.payment_lock_expires_at = null;
        order.support_escalated_at = now;
      }
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // OTA-044: price mismatch flag — IS NULL guard is the idempotency.
    if (sql.startsWith("UPDATE orders") && sql.includes("SET price_mismatch_at")) {
      const [now, orderId] = params as [Date, string];
      const order = this.mustOrder(orderId);
      if (order.price_mismatch_at !== null) return { rows: [], rowCount: 0 };
      order.price_mismatch_at = now;
      order.support_escalated_at = order.support_escalated_at ?? now;
      order.pay_by = null;
      order.payment_lock_expires_at = null;
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // OTA-044: retrieve re-clear of pay_by/lock after APPLY COALESCE.
    if (sql.startsWith("UPDATE orders SET pay_by = NULL")) {
      const [now, orderId] = params as [Date, string];
      const order = this.mustOrder(orderId);
      order.pay_by = null;
      order.payment_lock_expires_at = null;
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // OTA-043: schedule change recorded, payment stopped.
    if (sql.startsWith("UPDATE orders") && sql.includes("SET schedule_changed_at")) {
      const [now, orderId] = params as [Date, string];
      const order = this.mustOrder(orderId);
      order.schedule_changed_at = order.schedule_changed_at ?? now;
      order.pay_by = null;
      order.payment_lock_expires_at = null;
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE orders") && sql.includes("SET status = 'HELD'")) {
      const [now, code, holdUntil, pnr, bookedTotal, priceDelta, orderId] = params as [
        Date,
        string,
        Date,
        string,
        number,
        number,
        string,
      ];
      const order = this.mustOrder(orderId);
      order.status = "HELD";
      order.hold_code = order.hold_code ?? code;
      order.hold_until = order.hold_until ?? holdUntil;
      // OTA-030: provider confirmation stored on the order.
      order.pnr = order.pnr ?? pnr;
      order.booked_total_price_vnd = order.booked_total_price_vnd ?? bookedTotal;
      order.price_delta_vnd = order.price_delta_vnd ?? priceDelta;
      order.payment_lock_expires_at = order.payment_lock_expires_at ?? holdUntil;
      order.pay_by = order.pay_by ?? holdUntil;
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // #171: record / read back the provider paymentStatus (the held
    // notification wording depends on it — enqueueHeldNotifications).
    if (sql.startsWith("UPDATE orders SET provider_payment_status")) {
      const [orderId, status] = params as [string, string | null];
      const order = this.mustOrder(orderId);
      // QA #290: mirror the SQL CASE guard — only when the real SQL
      // carries it, a stored PAID-like status survives a later
      // non-PAID-like (FAILED/UNPAID/null) write.
      const paidLike = (s: string | null) =>
        ["PAID", "PAID_FULL", "FULLY_PAID", "SUCCESS", "SUCCESSFUL",
          "PAYMENT_SUCCESS", "PAYMENT_SUCCESSFUL", "PAYMENT_PAID",
          "PAYMENT_COMPLETED", "PAYMENT_COMPLETE", "PAYMENT_DONE",
          "COMPLETED",
          "COMPLETE", "DONE"].includes(
          (s ?? "").trim().toUpperCase().replace(/[\s_-]+/g, "_"));
      if (!(sql.includes("CASE") && paidLike(order.provider_payment_status) &&
            !paidLike(status))) {
        order.provider_payment_status = status;
      }
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT provider_payment_status, pnr, price_mismatch_at")) {
      const [orderId] = params as [string];
      const order = this.orders.find((o) => o.id === orderId);
      if (!order) return { rows: [], rowCount: 0 };
      return {
        rows: [{
          provider_payment_status: order.provider_payment_status,
          recorded_payment: order.recorded_payment,
          pnr: order.pnr,
          price_mismatch_at: order.price_mismatch_at,
          schedule_changed_at: order.schedule_changed_at,
        }],
        rowCount: 1,
      };
    }
    // #171: record the provider booking code on a held order.
    if (sql.startsWith("UPDATE orders SET provider_booking_code")) {
      const [orderId, code] = params as [string, string];
      const order = this.mustOrder(orderId);
      order.provider_booking_code = order.provider_booking_code ?? code;
      return { rows: [], rowCount: 1 };
    }
    // OTA-030: provider rejection — never overwrites an already HELD order.
    if (sql.startsWith("UPDATE orders") && sql.includes("SET status = 'REJECTED'")) {
      const [now, orderId] = params as [Date, string];
      const order = this.mustOrder(orderId);
      if (order.status !== "HELD") order.status = "REJECTED";
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE orders") && sql.includes("SET status = 'UNKNOWN'")) {
      const [now, orderId] = params as [Date, string];
      const order = this.mustOrder(orderId);
      if (order.status !== "HELD") order.status = "UNKNOWN";
      order.updated_at = now;
      return { rows: [], rowCount: 1 };
    }
    // #171: auto-retrieve enqueue — one PENDING per order (partial
    // unique index), so a manual request already queued wins.
    if (sql.startsWith("INSERT INTO retrieve_requests")) {
      const [id, orderId, sessionId] = params as [string, string, string];
      if (this.retrieves.some((r) => r.order_id === orderId && r.status === "PENDING")) {
        return { rows: [], rowCount: 0 };
      }
      const queuedAt = new Date(
        Math.max(T0.getTime(), ...this.retrieves.map((r) => r.created_at.getTime())) + 1_000,
      );
      this.retrieves.push({
        id, order_id: orderId, session_id: sessionId, status: "PENDING",
        outcome: null, source_version: null, note: "auto:awaiting-payment",
        created_at: queuedAt, updated_at: queuedAt,
      });
      return { rows: [], rowCount: 1 };
    }
    // OTA-029: the hold outcome event, in the same transaction as the
    // status change. Unknown SQL still fails loudly (see header comment).
    if (sql.startsWith("INSERT INTO order_events")) {
      const [orderId, type, payload] = params as [string, string, string];
      this.events.push({ order_id: orderId, type, payload: JSON.parse(payload) as Record<string, unknown> });
      return { rows: [], rowCount: 1 };
    }
    // OTA-030: the safe reconciliation log row, same transaction.
    if (sql.startsWith("INSERT INTO reconciliation_log")) {
      const [orderId, commandId, outcome, referenceHash, priceDelta, note] = params as [
        string,
        string,
        string,
        string,
        number | null,
        string,
      ];
      this.reconciliation.push({
        order_id: orderId,
        command_id: commandId,
        outcome,
        reference_hash: referenceHash,
        price_delta_vnd: priceDelta,
        note,
      });
      return { rows: [], rowCount: 1 };
    }
    // OTA-043: per-direction PNR upsert.
    if (sql.startsWith("INSERT INTO order_pnrs")) {
      const [orderId, direction, status, pnr, passengerCount, departureAt,
        previousDepartureAt, scheduleChanged, reason, , holdCode,
        totalPriceVnd, holdUntil, payBy] = params as [
        string, string, string, string | null, number, Date | null,
        Date | null, boolean, string | null, Date, string | null,
        number | null, Date | null, Date | null,
      ];
      const leg: FakeLeg = {
        order_id: orderId, direction, status, pnr,
        passenger_count: passengerCount, departure_at: departureAt,
        previous_departure_at: previousDepartureAt,
        schedule_changed: scheduleChanged, reason,
        hold_code: holdCode, total_price_vnd: totalPriceVnd,
        hold_until: holdUntil, pay_by: payBy,
      };
      const idx = this.orderPnrs.findIndex(
        (l) => l.order_id === orderId && l.direction === direction,
      );
      if (idx >= 0) this.orderPnrs[idx] = leg;
      else this.orderPnrs.push(leg);
      return { rows: [], rowCount: 1 };
    }
    // OTA-041: notification outbox insert (dedupe_key UNIQUE).
    if (sql.startsWith("INSERT INTO notification_outbox")) {
      const [, orderId, kind, dedupeKey] = params as [string, string, string, string];
      if (this.notifications.some((n) => n.dedupe_key === dedupeKey)) {
        return { rows: [], rowCount: 0 };
      }
      this.notifications.push({ order_id: orderId, kind, dedupe_key: dedupeKey });
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`FakeDb does not understand SQL: ${sql}`);
  }

  private mustCommand(id: string): FakeCommand {
    const cmd = this.commands.find((c) => c.id === id);
    if (!cmd) throw new Error(`no command ${id}`);
    return cmd;
  }

  private mustOrder(id: string): FakeOrder {
    const order = this.orders.find((o) => o.id === id);
    if (!order) throw new Error(`no order ${id}`);
    return order;
  }
}

const T0 = new Date("2026-12-11T01:00:00.000Z");
const at = (offsetMs: number) => new Date(T0.getTime() + offsetMs);

function seed(
  db: FakeDb,
  overrides: Partial<FakeCommand> = {},
  orderOverrides: Partial<FakeOrder> = {},
): { cmd: FakeCommand; order: FakeOrder } {
  const order: FakeOrder = {
    id: "order-1",
    session_id: "session-1",
    created_at: T0,
    status: "PENDING",
    scenario: null,
    hold_code: null,
    hold_until: null,
    provider_booking_code: null,
    provider_payment_status: null,
    recorded_payment: false,
    total_price_vnd: 1_500_000,
    service_fee_vnd: 50_000,
    pnr: null,
    booked_total_price_vnd: null,
    price_delta_vnd: null,
    retrieve_version: 0,
    last_retrieved_at: null,
    payment_lock_expires_at: null,
    support_escalated_at: null,
    pay_by: null,
    updated_at: T0,
    schedule_changed_at: null,
    price_mismatch_at: null,
    passenger_count: 2,
    departure_at: "2026-12-20T06:00:00+07:00",
    order_code: "OTA123456",
    contact: { email: "enc:v1:fake" },
    offer: { origin: "HAN", destination: "SGN", departureAt: "2026-12-20T06:00:00+07:00" },
    ...orderOverrides,
  };
  const cmd: FakeCommand = {
    id: "cmd-1",
    order_id: order.id,
    client_ref: "client-ref-1",
    scenario: "success",
    status: "PENDING",
    attempts: 0,
    reconcile_attempts: 0,
    next_reconcile_at: null,
    escalated_at: null,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
  db.orders.push(order);
  db.commands.push(cmd);
  // OTA-031: the order and its hold command always carry the same
  // scenario (the command's is a copy taken at book time) — keep the
  // mirror faithful to the real SQL, which reads o.scenario.
  if (order.scenario === null) order.scenario = cmd.scenario;
  return { cmd, order };
}

/** OTA-031: queue a retrieve request for the seeded order. */
function seedRetrieve(db: FakeDb, overrides: Partial<FakeRetrieve> = {}): FakeRetrieve {
  const req: FakeRetrieve = {
    id: "ret-1",
    order_id: "order-1",
    session_id: "session-1",
    status: "PENDING",
    outcome: null,
    source_version: null,
    note: "",
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
  db.retrieves.push(req);
  return req;
}

describe("holdCodeFor", () => {
  it("is MUSE + 6 unambiguous chars, deterministic per client_ref", () => {
    const code = holdCodeFor("client-ref-1");
    expect(code).toMatch(/^MUSE[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    expect(holdCodeFor("client-ref-1")).toBe(code);
    expect(holdCodeFor("client-ref-2")).not.toBe(code);
  });
});

describe("providerHoldDeadline (#171 post-QR-payment)", () => {
  it("provider deadline string is used as-is", () => {
    expect(providerHoldDeadline("2026-12-16T10:00:00+07:00", T0)?.toISOString())
      .toBe("2026-12-16T03:00:00.000Z");
  });

  it("explicit null (PNR, no timeHold) stays null — never invented", () => {
    expect(providerHoldDeadline(null, T0)).toBeNull();
  });

  it("unparseable provider deadline stays null", () => {
    expect(providerHoldDeadline("not-a-date", T0)).toBeNull();
  });

  it("undefined (fake provider) keeps the fixed demo window", () => {
    expect(providerHoldDeadline(undefined, T0)?.getTime())
      .toBe(T0.getTime() + HOLD_DURATION_MS);
  });

  it("book held with PNR but no deadline: HELD, deadlines null everywhere", async () => {
    const db = new FakeDb();
    const { order } = seed(db);
    const provider: HoldProvider = {
      needsBookingInput: false,
      async book() {
        return {
          outcome: "held", pnr: "PNR171", providerBookingCode: "DRAFT-171",
          holdUntil: null, confirmedTotalVnd: 1_500_000, priceDeltaVnd: 0,
          reason: null,
          legs: [{
            direction: "outbound", status: "HELD", pnr: "PNR171",
            holdCode: "DRAFT-171", totalPriceVnd: 1_450_000,
            departureAt: null, reason: null, scheduleChanged: false,
          }],
        };
      },
      async lookup() { throw new Error("not called"); },
      async retrieve() { throw new Error("not called"); },
    };

    expect(await processOnce(db, T0, provider)).toMatchObject({ action: "held" });
    expect(order.status).toBe("HELD");
    expect(order.pnr).toBe("PNR171");
    expect(order.hold_until).toBeNull();
    expect(order.pay_by).toBeNull();
    expect(order.payment_lock_expires_at).toBeNull();
    expect(db.orderPnrs).toHaveLength(1);
    expect(db.orderPnrs[0].hold_until).toBeNull();
    expect(db.orderPnrs[0].pay_by).toBeNull();
  });
});

describe("pnrFor / referenceHash / confirmHold (OTA-030)", () => {
  const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

  it("pnrFor is 6 unambiguous chars, deterministic, never the hold code", () => {
    const pnr = pnrFor("client-ref-1");
    expect(pnr).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    expect(pnrFor("client-ref-1")).toBe(pnr);
    expect(pnrFor("client-ref-2")).not.toBe(pnr);
    expect(pnr).not.toBe(holdCodeFor("client-ref-1"));
  });

  it("referenceHash is the sha256 hex of the reference", () => {
    expect(referenceHash("ABC123")).toBe(sha("ABC123"));
    expect(referenceHash("ABC123")).not.toBe("ABC123");
    expect(referenceHash("ABC123")).not.toBe(referenceHash("ABC124"));
  });

  it("confirmHold success: held at the accepted total, delta 0", () => {
    expect(confirmHold("client-ref-1", "success", 1_500_000, 50_000)).toEqual({
      outcome: "held",
      pnr: pnrFor("client-ref-1"),
      confirmedTotalVnd: 1_500_000,
      priceDeltaVnd: 0,
      reason: null,
      legs: [{
        direction: "outbound", status: "HELD", pnr: pnrFor("client-ref-1"),
        holdCode: holdCodeFor("client-ref-1"), totalPriceVnd: 1_450_000,
        departureAt: null, reason: null, scheduleChanged: false,
      }],
    });
  });

  it("confirmHold price-change: fare ×1.08, fee unchanged, rounded to 1.000đ", () => {
    // (1.500.000 − 50.000) × 1,08 = 1.566.000 + 50.000 phí = 1.616.000.
    expect(confirmHold("client-ref-1", "price-change", 1_500_000, 50_000)).toEqual({
      outcome: "held",
      pnr: pnrFor("client-ref-1"),
      confirmedTotalVnd: 1_616_000,
      priceDeltaVnd: 116_000,
      reason: null,
      legs: [{
        direction: "outbound", status: "HELD", pnr: pnrFor("client-ref-1"),
        holdCode: holdCodeFor("client-ref-1"), totalPriceVnd: 1_566_000,
        departureAt: null, reason: null, scheduleChanged: false,
      }],
    });
  });

  it("confirmHold lost-response: unknown, no PNR, no price", () => {
    expect(confirmHold("client-ref-1", "lost-response", 1_500_000, 50_000)).toEqual({
      outcome: "unknown",
      pnr: null,
      confirmedTotalVnd: null,
      priceDeltaVnd: null,
      reason: null,
      legs: [{
        direction: "outbound", status: "UNKNOWN", pnr: null, holdCode: null,
        totalPriceVnd: 1_450_000, departureAt: null,
        reason: null, scheduleChanged: false,
      }],
    });
  });

  it("confirmHold sold-out / rejected: rejected with a machine-readable reason", () => {
    expect(confirmHold("client-ref-1", "sold-out", 1_500_000, 50_000).outcome).toBe("rejected");
    expect(confirmHold("client-ref-1", "sold-out", 1_500_000, 50_000).reason).toBe("SOLD_OUT");
    expect(confirmHold("client-ref-1", "rejected", 1_500_000, 50_000).reason).toBe("PROVIDER_REJECTED");
  });

  it("confirmHold unknown scenario defaults to held (defensive)", () => {
    expect(confirmHold("client-ref-1", "something-new", 1_500_000, 50_000).outcome).toBe("held");
  });
});

describe("processOnce", () => {
  it("success: claims PENDING, holds the order for 2h, marks command DONE", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db);

    const outcome = await processOnce(db, T0);

    expect(outcome).toMatchObject({ action: "held", commandId: "cmd-1", attempts: 1 });
    expect(cmd.status).toBe("DONE");
    expect(cmd.attempts).toBe(1);
    expect(order.status).toBe("HELD");
    expect(order.hold_code).toBe(holdCodeFor("client-ref-1"));
    expect(order.hold_until?.getTime()).toBe(T0.getTime() + HOLD_DURATION_MS);
    // OTA-029: the held outcome is recorded as an event in the same tx.
    expect(db.events).toEqual([
      { order_id: "order-1", type: "BOOK_HELD", payload: { commandId: "cmd-1", scenario: "success" } },
    ]);
    // Claim must be concurrency-safe.
    expect(db.queries.some((q) => q.includes("FOR UPDATE SKIP LOCKED"))).toBe(true);
  });

  it("restart: never reprocesses a DONE command", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db);
    await processOnce(db, T0);
    const holdUntil = order.hold_until;

    expect(await processOnce(db, at(60_000))).toEqual({ action: "idle" });
    expect(cmd.attempts).toBe(1);
    expect(order.hold_until).toBe(holdUntil);
  });

  it("claims the oldest PENDING command first, one per poll", async () => {
    const db = new FakeDb();
    seed(db, { id: "cmd-new", client_ref: "ref-new", created_at: at(2_000) }, { id: "order-new" });
    seed(db, { id: "cmd-old", client_ref: "ref-old", created_at: at(1_000) }, { id: "order-old" });

    expect(await processOnce(db, at(3_000))).toMatchObject({ commandId: "cmd-old" });
    expect(db.commands.find((c) => c.id === "cmd-new")?.status).toBe("PENDING");
  });

  it("success (OTA-030, TC-19): stores PNR + booked total + delta 0 and a HELD log row", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db);

    expect(await processOnce(db, T0)).toMatchObject({ action: "held" });

    expect(order.status).toBe("HELD");
    expect(order.pnr).toBe(pnrFor("client-ref-1"));
    expect(order.booked_total_price_vnd).toBe(1_500_000);
    expect(order.price_delta_vnd).toBe(0);
    expect(order.hold_until?.getTime()).toBe(T0.getTime() + HOLD_DURATION_MS);
    // The log stores the hash of the PNR, never the PNR itself.
    expect(db.reconciliation).toEqual([
      {
        order_id: "order-1",
        command_id: "cmd-1",
        outcome: "HELD",
        reference_hash: referenceHash(pnrFor("client-ref-1")),
        price_delta_vnd: 0,
        note: "Hãng xác nhận giữ chỗ.",
      },
    ]);
    expect(db.reconciliation[0].reference_hash).not.toContain(pnrFor("client-ref-1"));
    expect(cmd.status).toBe("DONE");
  });

  it("price-change (OTA-030, TC-21): held at the changed total with the delta recorded", async () => {
    const db = new FakeDb();
    const { order } = seed(db, { scenario: "price-change" });

    expect(await processOnce(db, T0)).toMatchObject({ action: "held" });

    expect(order.status).toBe("HELD");
    expect(order.pnr).toBe(pnrFor("client-ref-1"));
    expect(order.booked_total_price_vnd).toBe(1_616_000);
    expect(order.price_delta_vnd).toBe(116_000);
    // OTA-044: post-hold mismatch stops payment + escalates support;
    // no ORDER_HELD/reminder, only the mismatch notice.
    expect(order.price_mismatch_at?.getTime()).toBe(T0.getTime());
    expect(order.support_escalated_at?.getTime()).toBe(T0.getTime());
    expect(order.pay_by).toBeNull();
    expect(order.payment_lock_expires_at).toBeNull();
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_HELD", "PRICE_MISMATCH_AFTER_HOLD"]);
    expect(db.events[1].payload).toEqual({
      commandId: "cmd-1", scenario: "price-change", priceDeltaVnd: 116_000,
    });
    expect(db.notifications.map((n) => n.kind)).toEqual(["PRICE_MISMATCH"]);
    expect(db.reconciliation).toEqual([
      {
        order_id: "order-1",
        command_id: "cmd-1",
        outcome: "HELD",
        reference_hash: referenceHash(pnrFor("client-ref-1")),
        price_delta_vnd: 116_000,
        note: "Hãng xác nhận giữ chỗ.",
      },
    ]);
  });

  it("rejected (OTA-030, TC-20): order REJECTED, no PNR, BOOK_REJECTED + log row", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db, { scenario: "rejected" });

    expect(await processOnce(db, T0)).toMatchObject({ action: "rejected", attempts: 1 });

    expect(order.status).toBe("REJECTED");
    expect(order.pnr).toBeNull();
    expect(order.hold_code).toBeNull();
    expect(order.booked_total_price_vnd).toBeNull();
    expect(cmd.status).toBe("DONE");
    expect(cmd.attempts).toBe(1);
    expect(db.events).toEqual([
      {
        order_id: "order-1",
        type: "BOOK_REJECTED",
        payload: { commandId: "cmd-1", scenario: "rejected", reason: "PROVIDER_REJECTED" },
      },
    ]);
    // No PNR exists, so the log hashes the client_ref instead.
    expect(db.reconciliation).toEqual([
      {
        order_id: "order-1",
        command_id: "cmd-1",
        outcome: "REJECTED",
        reference_hash: referenceHash("client-ref-1"),
        price_delta_vnd: null,
        note: "PROVIDER_REJECTED",
      },
    ]);
    // A rejected order is terminal for the worker: no reprocessing.
    expect(await processOnce(db, at(60_000))).toEqual({ action: "idle" });
  });

  it("PAID-then-cancelled: FAILED never downgrades stored PAID (QA #290)", async () => {
    // #171: the QR was paid (PAID stored), then the provider reports
    // the booking cancelled with paymentStatus FAILED. The PAID
    // evidence must survive for support / rejection-email wording;
    // the booking code is still recorded and the notice queued.
    const db = new FakeDb();
    const { order } = seed(db, {}, { provider_payment_status: "PAID" });
    const provider: HoldProvider = {
      needsBookingInput: false,
      async book() {
        return {
          outcome: "rejected", pnr: null, confirmedTotalVnd: null,
          priceDeltaVnd: null, reason: "AIRDATA_BOOK_CANCELLED",
          providerBookingCode: "DRAFT-290",
          providerPaymentStatus: "FAILED",
          legs: [{
            direction: "outbound", status: "REJECTED", pnr: null,
            holdCode: null, totalPriceVnd: 1_450_000,
            departureAt: null, reason: "AIRDATA_BOOK_CANCELLED",
            scheduleChanged: false,
          }],
        };
      },
      async lookup() { throw new Error("not called"); },
      async retrieve() { throw new Error("not called"); },
    };

    expect(await processOnce(db, T0, provider))
      .toMatchObject({ action: "rejected" });
    expect(order.status).toBe("REJECTED");
    expect(order.provider_payment_status).toBe("PAID");
    expect(order.provider_booking_code).toBe("DRAFT-290");
    expect(db.notifications.map((n) => n.kind)).toEqual(["ORDER_REJECTED"]);

    // A not-yet-paid status still updates normally (PENDING -> FAILED).
    const db2 = new FakeDb();
    const seeded2 = seed(db2, {}, { provider_payment_status: "PENDING_PAYMENT" });
    expect(await processOnce(db2, T0, provider))
      .toMatchObject({ action: "rejected" });
    expect(seeded2.order.provider_payment_status).toBe("FAILED");

    // DONE is the Airdata Order enum's paid state — same protection.
    const db3 = new FakeDb();
    const seeded3 = seed(db3, {}, { provider_payment_status: "DONE" });
    expect(await processOnce(db3, T0, provider))
      .toMatchObject({ action: "rejected" });
    expect(seeded3.order.provider_payment_status).toBe("DONE");
  });

  it("sold-out reaching the worker is also REJECTED (defensive)", async () => {
    const db = new FakeDb();
    const { order } = seed(db, { scenario: "sold-out" });

    expect(await processOnce(db, T0)).toMatchObject({ action: "rejected" });
    expect(order.status).toBe("REJECTED");
    expect(db.events[0].payload).toMatchObject({ reason: "SOLD_OUT" });
    expect(db.reconciliation[0].outcome).toBe("REJECTED");
  });

  it("lost-response (OTA-030, TC-22): UNKNOWN + log row, reconcile → HELD + RECONCILED row", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db, { scenario: "lost-response" });

    expect(await processOnce(db, T0)).toMatchObject({ action: "unknown" });
    expect(order.status).toBe("UNKNOWN");
    expect(order.pnr).toBeNull();
    expect(db.reconciliation).toEqual([
      {
        order_id: "order-1",
        command_id: "cmd-1",
        outcome: "UNKNOWN",
        reference_hash: referenceHash("client-ref-1"),
        price_delta_vnd: null,
        note: "Mất phản hồi từ hãng — chờ đối soát theo mã tham chiếu.",
      },
    ]);

    expect(await processOnce(db, at(5_000))).toMatchObject({ action: "reconciled" });
    expect(order.status).toBe("HELD");
    expect(order.pnr).toBe(pnrFor("client-ref-1"));
    expect(order.booked_total_price_vnd).toBe(1_500_000);
    expect(order.price_delta_vnd).toBe(0);
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_UNKNOWN", "BOOK_RECONCILED"]);
    expect(db.reconciliation.map((r) => r.outcome)).toEqual(["UNKNOWN", "RECONCILED"]);
    expect(db.reconciliation[1]).toMatchObject({
      reference_hash: referenceHash(pnrFor("client-ref-1")),
      price_delta_vnd: 0,
    });
    expect(cmd.attempts).toBe(1); // reconcile never re-sends the hold
  });

  it("stale DISPATCHING with a rejected scenario reconciles to REJECTED", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db, {
      status: "DISPATCHING",
      attempts: 1,
      scenario: "rejected",
      updated_at: T0,
    });

    expect(await processOnce(db, at(31_000))).toMatchObject({ action: "rejected", attempts: 1 });
    expect(cmd.status).toBe("DONE");
    expect(order.status).toBe("REJECTED");
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_REJECTED"]);
    expect(db.reconciliation.map((r) => r.outcome)).toEqual(["REJECTED"]);
  });

  it("reconciliation insert failure rolls back outcome, claim stays DISPATCHING (#125)", async () => {
    const db = new FakeDb();
    seed(db);
    db.failOn = "INSERT INTO reconciliation_log";

    await expect(processOnce(db, T0)).rejects.toThrow("simulated DB failure");
    // Two-phase: the DISPATCHING claim committed before the provider
    // call, so it cannot roll back to PENDING (that would re-send
    // Book). Only the outcome transaction rolls back.
    expect(db.commands[0].status).toBe("DISPATCHING");
    expect(db.commands[0].attempts).toBe(1);
    expect(db.orders[0].status).toBe("PENDING");
    expect(db.events).toEqual([]);
    expect(db.reconciliation).toEqual([]);

    db.failOn = null;
    // Fresh DISPATCHING is left alone; stale DISPATCHING reconciles
    // by client_ref without a second dispatch (attempts stays 1).
    expect(await processOnce(db, at(1_000))).toMatchObject({ action: "idle" });
    expect(await processOnce(db, at(31_000))).toMatchObject({ action: "reconciled" });
    expect(db.commands[0].attempts).toBe(1);
    expect(db.orders[0].status).toBe("HELD");
    expect(db.reconciliation.map((r) => r.outcome)).toEqual(["RECONCILED"]);
  });

  it("lost-response: parks UNKNOWN, reconciles by client_ref after ~5s", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db, { scenario: "lost-response" });

    expect(await processOnce(db, T0)).toMatchObject({ action: "unknown", attempts: 1 });
    expect(cmd.status).toBe("UNKNOWN");
    expect(order.status).toBe("UNKNOWN");
    expect(order.hold_code).toBeNull();
    // OTA-029: UNKNOWN outcome recorded as an event in the same tx.
    expect(db.events).toEqual([
      { order_id: "order-1", type: "BOOK_UNKNOWN", payload: { commandId: "cmd-1", scenario: "lost-response" } },
    ]);

    // Not due yet: no guessing, no re-dispatch.
    expect(await processOnce(db, at(4_000))).toEqual({ action: "idle" });
    expect(cmd.status).toBe("UNKNOWN");

    expect(await processOnce(db, at(5_000))).toMatchObject({ action: "reconciled", attempts: 1 });
    expect(cmd.status).toBe("DONE");
    expect(cmd.attempts).toBe(1); // reconcile never re-sends the hold
    expect(order.status).toBe("HELD");
    expect(order.hold_code).toBe(holdCodeFor("client-ref-1"));
    expect(order.hold_until?.getTime()).toBe(at(5_000).getTime() + HOLD_DURATION_MS);
    // OTA-029: reconcile appends its own event; UNKNOWN stays in history.
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_UNKNOWN", "BOOK_RECONCILED"]);
  });

  it("stale DISPATCHING (>30s) reconciles like UNKNOWN; fresh one is left alone", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db, {
      status: "DISPATCHING",
      attempts: 1,
      scenario: "lost-response",
      updated_at: T0,
    });

    expect(await processOnce(db, at(10_000))).toEqual({ action: "idle" });
    expect(cmd.status).toBe("DISPATCHING");

    expect(await processOnce(db, at(31_000))).toMatchObject({ action: "reconciled", attempts: 1 });
    expect(cmd.status).toBe("DONE");
    expect(cmd.attempts).toBe(1);
    expect(order.status).toBe("HELD");
    expect(order.hold_code).toBe(holdCodeFor("client-ref-1"));
  });

  it("reconcile keeps an already-issued hold_code/hold_until stable", async () => {
    const db = new FakeDb();
    const issuedUntil = at(90 * 60_000);
    const { cmd, order } = seed(
      db,
      { status: "UNKNOWN", attempts: 1, scenario: "lost-response", updated_at: T0 },
      { status: "HELD", hold_code: "MUSEABC234", hold_until: issuedUntil },
    );

    await processOnce(db, at(6_000));

    expect(cmd.status).toBe("DONE");
    expect(order.hold_code).toBe("MUSEABC234");
    expect(order.hold_until).toBe(issuedUntil);
  });

  it("DB error rolls back: command stays PENDING with attempts untouched", async () => {
    const db = new FakeDb();
    seed(db);
    db.failOn = "UPDATE orders";

    await expect(processOnce(db, T0)).rejects.toThrow("simulated DB failure");
    expect(db.commands[0].status).toBe("PENDING");
    expect(db.commands[0].attempts).toBe(0);
    expect(db.orders[0].status).toBe("PENDING");

    db.failOn = null;
    expect(await processOnce(db, at(1_000))).toMatchObject({ action: "held" });
    expect(db.commands[0].status).toBe("DONE");
    expect(db.orders[0].status).toBe("HELD");
  });

  it("event insert failure rolls back outcome, claim stays DISPATCHING (#125)", async () => {
    const db = new FakeDb();
    seed(db);
    db.failOn = "INSERT INTO order_events";

    await expect(processOnce(db, T0)).rejects.toThrow("simulated DB failure");
    // Two-phase: claim already committed; outcome tx rolled back.
    expect(db.commands[0].status).toBe("DISPATCHING");
    expect(db.commands[0].attempts).toBe(1);
    expect(db.orders[0].status).toBe("PENDING");
    expect(db.events).toEqual([]);

    db.failOn = null;
    expect(await processOnce(db, at(31_000))).toMatchObject({ action: "reconciled" });
    expect(db.commands[0].attempts).toBe(1);
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_RECONCILED"]);
  });

  it("idle when the outbox is empty", async () => {
    expect(await processOnce(new FakeDb(), T0)).toEqual({ action: "idle" });
  });
});

describe("retrieveBooking + processRetrieve (OTA-031, TC-25)", () => {
  it("retrieveBooking: success / price-change / lost-response all find the hold; rejected / sold-out refuse it", () => {
    expect(retrieveBooking("client-ref-1", "success", 1_500_000, 50_000, 123)).toEqual({
      found: true,
      status: "HELD",
      pnr: pnrFor("client-ref-1"),
      confirmedTotalVnd: 1_500_000,
      priceDeltaVnd: 0,
      reason: null,
      sourceVersion: 123,
      legs: [{
        direction: "outbound", status: "HELD", pnr: pnrFor("client-ref-1"),
        holdCode: holdCodeFor("client-ref-1"), totalPriceVnd: 1_450_000,
        departureAt: null, reason: null, scheduleChanged: false,
      }],
    });
    const changed = retrieveBooking("client-ref-1", "price-change", 1_500_000, 50_000, 123);
    expect(changed.status).toBe("HELD");
    expect(changed.confirmedTotalVnd).toBe(1_616_000);
    expect(changed.priceDeltaVnd).toBe(116_000);
    // Lost-response: the hold exists — only the response was lost.
    // Retrieve is how a lost response is found again.
    const lost = retrieveBooking("client-ref-1", "lost-response", 1_500_000, 50_000, 123);
    expect(lost.status).toBe("HELD");
    expect(lost.pnr).toBe(pnrFor("client-ref-1"));
    expect(lost.confirmedTotalVnd).toBe(1_500_000);
    expect(retrieveBooking("client-ref-1", "rejected", 1_500_000, 50_000, 123).status).toBe("REJECTED");
    expect(retrieveBooking("client-ref-1", "sold-out", 1_500_000, 50_000, 123).reason).toBe("SOLD_OUT");
  });

  it("HELD order: retrieve applies the newer provider version, then a repeat is already-current", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(
      db,
      { status: "DONE", updated_at: at(1_000) },
      {
        status: "HELD",
        pnr: pnrFor("client-ref-1"),
        booked_total_price_vnd: 1_500_000,
        price_delta_vnd: 0,
        hold_code: holdCodeFor("client-ref-1"),
        hold_until: at(1_000 + HOLD_DURATION_MS),
      },
    );
    const req = seedRetrieve(db);

    expect(await processOnce(db, at(2_000))).toEqual({
      action: "retrieved",
      retrieveId: "ret-1",
      orderId: "order-1",
      scenario: "success",
    });
    expect(order.retrieve_version).toBe(at(1_000).getTime());
    expect(order.last_retrieved_at?.getTime()).toBe(at(2_000).getTime());
    expect(order.status).toBe("HELD");
    expect(order.pnr).toBe(pnrFor("client-ref-1"));
    expect(req.status).toBe("DONE");
    expect(req.outcome).toBe("APPLIED");
    expect(req.source_version).toBe(at(1_000).getTime());
    // No status change, so no new reconciliation row — only the event.
    expect(db.events).toEqual([
      {
        order_id: "order-1",
        type: "RETRIEVE_APPLIED",
        payload: {
          retrieveId: "ret-1",
          sourceVersion: at(1_000).getTime(),
          previousStatus: "HELD",
          status: "HELD",
        },
      },
    ]);
    expect(db.reconciliation).toEqual([]);
    // The command's updated_at is the version clock: retrieve must not move it.
    expect(cmd.updated_at.getTime()).toBe(at(1_000).getTime());
    expect(cmd.status).toBe("DONE");

    // A second retrieve sees the same provider version — already current.
    seedRetrieve(db, { id: "ret-2", created_at: at(2_500) });
    expect(await processOnce(db, at(3_000))).toEqual({
      action: "retrieve-stale",
      retrieveId: "ret-2",
      orderId: "order-1",
      scenario: "success",
    });
    expect(order.retrieve_version).toBe(at(1_000).getTime());
    expect(order.last_retrieved_at?.getTime()).toBe(at(2_000).getTime());
    expect(db.retrieves[1].outcome).toBe("STALE");
    expect(db.events[1].type).toBe("RETRIEVE_STALE");
    expect(db.events[1].payload.reason).toBe("ALREADY_CURRENT");
  });

  it("stale provider version (older than stored) never overwrites", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { status: "DONE", updated_at: at(1_000) },
      {
        status: "HELD",
        pnr: pnrFor("client-ref-1"),
        booked_total_price_vnd: 1_500_000,
        price_delta_vnd: 0,
        retrieve_version: at(5_000).getTime(),
        last_retrieved_at: at(5_000),
      },
    );
    const req = seedRetrieve(db);

    expect(await processOnce(db, at(6_000))).toMatchObject({ action: "retrieve-stale" });
    expect(order.retrieve_version).toBe(at(5_000).getTime());
    expect(order.last_retrieved_at?.getTime()).toBe(at(5_000).getTime());
    expect(req.outcome).toBe("STALE");
    expect(db.events[0].payload).toMatchObject({
      reason: "STALE",
      sourceVersion: at(1_000).getTime(),
      storedVersion: at(5_000).getTime(),
    });
  });

  it("UNKNOWN + lost-response: retrieve finds the hold before the reconcile window", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(
      db,
      { status: "UNKNOWN", attempts: 1, scenario: "lost-response", updated_at: at(1_000) },
      { status: "UNKNOWN" },
    );
    const req = seedRetrieve(db);

    // Reconcile is not due yet (5s window) — retrieve is the path that finds it.
    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieved" });
    expect(order.status).toBe("HELD");
    expect(order.pnr).toBe(pnrFor("client-ref-1"));
    expect(order.booked_total_price_vnd).toBe(1_500_000);
    expect(order.price_delta_vnd).toBe(0);
    expect(order.hold_code).toBe(holdCodeFor("client-ref-1"));
    expect(cmd.status).toBe("DONE");
    expect(req.outcome).toBe("APPLIED");
    expect(db.events.map((e) => e.type)).toEqual(["RETRIEVE_APPLIED"]);
    expect(db.reconciliation).toEqual([
      {
        order_id: "order-1",
        command_id: "cmd-1",
        outcome: "RECONCILED",
        reference_hash: referenceHash(pnrFor("client-ref-1")),
        price_delta_vnd: 0,
        note: "Đọc lại từ hãng: hãng đã giữ chỗ.",
      },
    ]);
  });

  it("late rejection for an already-HELD order never downgrades it", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { status: "DONE", scenario: "rejected", updated_at: at(1_000) },
      {
        status: "HELD",
        pnr: pnrFor("client-ref-1"),
        booked_total_price_vnd: 1_500_000,
        price_delta_vnd: 0,
      },
    );
    const req = seedRetrieve(db);

    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieve-stale" });
    expect(order.status).toBe("HELD");
    expect(order.retrieve_version).toBe(0);
    expect(req.outcome).toBe("STALE");
    expect(db.events[0].payload).toMatchObject({ reason: "CONFLICT_HELD" });
    expect(db.reconciliation).toEqual([]);
  });

  it("PENDING order: nothing to read yet -> NOT_READY, no event, no state change", async () => {
    const db = new FakeDb();
    seed(db);
    const req = seedRetrieve(db);

    expect(await processOnce(db, T0)).toMatchObject({ action: "retrieve-skipped" });
    expect(req.status).toBe("DONE");
    expect(req.outcome).toBe("NOT_READY");
    expect(db.events).toEqual([]);
    expect(db.orders[0].status).toBe("PENDING");
    // The hold command is untouched: the next tick still processes it.
    expect(db.commands[0].status).toBe("PENDING");
  });

  it("event insert failure rolls back the whole retrieve apply", async () => {
    const db = new FakeDb();
    seed(
      db,
      { status: "DONE", updated_at: at(1_000) },
      {
        status: "HELD",
        pnr: pnrFor("client-ref-1"),
        booked_total_price_vnd: 1_500_000,
        price_delta_vnd: 0,
      },
    );
    seedRetrieve(db);
    db.failOn = "INSERT INTO order_events";

    await expect(processOnce(db, at(2_000))).rejects.toThrow("simulated DB failure");
    expect(db.retrieves[0].status).toBe("PENDING");
    expect(db.orders[0].retrieve_version).toBe(0);
    expect(db.orders[0].last_retrieved_at).toBeNull();
    expect(db.events).toEqual([]);

    db.failOn = null;
    expect(await processOnce(db, at(3_000))).toMatchObject({ action: "retrieved" });
    expect(db.orders[0].retrieve_version).toBe(at(1_000).getTime());
  });
});

describe("OTA-032 lost-response: bounded lookup, support escalation, lock expiry", () => {
  it("lookupByReference: lost-response held, unresolved inconclusive, rejected stays rejected", () => {
    expect(lookupByReference("client-ref-1", "lost-response", 1_500_000, 50_000)).toMatchObject({
      outcome: "held", pnr: pnrFor("client-ref-1"), confirmedTotalVnd: 1_500_000, priceDeltaVnd: 0,
    });
    expect(lookupByReference("client-ref-1", "lost-response-unresolved", 1_500_000, 50_000).outcome).toBe("inconclusive");
    expect(lookupByReference("client-ref-1", "rejected", 1_500_000, 50_000)).toMatchObject({
      outcome: "rejected", reason: "PROVIDER_REJECTED",
    });
    expect(reconcileBackoffMs(1)).toBe(5_000);
    expect(reconcileBackoffMs(2)).toBe(10_000);
    expect(reconcileBackoffMs(4)).toBe(40_000);
  });

  it("dispatch takes the payment lock (= hold deadline); HELD keeps it", async () => {
    const db = new FakeDb();
    const { order } = seed(db, { scenario: "success" });
    expect(await processOnce(db, T0)).toMatchObject({ action: "held" });
    expect(order.payment_lock_expires_at?.getTime()).toBe(T0.getTime() + HOLD_DURATION_MS);
    expect(order.pay_by?.getTime()).toBe(T0.getTime() + HOLD_DURATION_MS);
  });

  it("inconclusive lookups back off, never re-send Book, then escalate to support at the limit", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db, { scenario: "lost-response-unresolved" });
    // Book sent once, response lost.
    expect(await processOnce(db, T0)).toMatchObject({ action: "unknown", attempts: 1 });
    expect(order.status).toBe("UNKNOWN");
    expect(order.payment_lock_expires_at?.getTime()).toBe(T0.getTime() + HOLD_DURATION_MS);

    // Lookup 1 at +5s: inconclusive, next at +10s (backoff 5s from +5s).
    expect(await processOnce(db, at(5_000))).toMatchObject({
      action: "reconcile-pending", attempts: 1, reconcileAttempts: 1,
    });
    expect(cmd.status).toBe("UNKNOWN");
    expect(cmd.next_reconcile_at?.getTime()).toBe(at(10_000).getTime());
    // Not due yet: idle, no extra lookup counted.
    expect(await processOnce(db, at(9_000))).toMatchObject({ action: "idle" });
    expect(cmd.reconcile_attempts).toBe(1);

    // Lookups 2..4 follow 10s/20s/40s backoff.
    expect(await processOnce(db, at(10_000))).toMatchObject({ action: "reconcile-pending", reconcileAttempts: 2 });
    expect(cmd.next_reconcile_at?.getTime()).toBe(at(20_000).getTime());
    expect(await processOnce(db, at(20_000))).toMatchObject({ action: "reconcile-pending", reconcileAttempts: 3 });
    expect(cmd.next_reconcile_at?.getTime()).toBe(at(40_000).getTime());
    expect(await processOnce(db, at(40_000))).toMatchObject({ action: "reconcile-pending", reconcileAttempts: 4 });
    expect(cmd.next_reconcile_at?.getTime()).toBe(at(80_000).getTime());

    // Lookup 5 = MAX: escalate, release the payment lock, stop touching it.
    expect(MAX_RECONCILE_ATTEMPTS).toBe(5);
    expect(await processOnce(db, at(80_000))).toMatchObject({
      action: "escalated", attempts: 1, reconcileAttempts: 5,
    });
    expect(cmd.status).toBe("ESCALATED");
    expect(cmd.escalated_at?.getTime()).toBe(at(80_000).getTime());
    expect(cmd.next_reconcile_at).toBeNull();
    expect(order.status).toBe("SUPPORT_REVIEW");
    expect(order.support_escalated_at?.getTime()).toBe(at(80_000).getTime());
    expect(order.payment_lock_expires_at?.getTime()).toBe(at(80_000).getTime());
    expect(cmd.attempts).toBe(1); // Book was never re-sent
    expect(db.events.map((e) => e.type)).toEqual([
      "BOOK_UNKNOWN",
      "RECONCILE_INCONCLUSIVE", "RECONCILE_INCONCLUSIVE",
      "RECONCILE_INCONCLUSIVE", "RECONCILE_INCONCLUSIVE",
      "SUPPORT_ESCALATED",
    ]);
    expect(db.reconciliation.map((r) => r.outcome)).toEqual([
      "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN", "ESCALATED",
    ]);
    // Escalated + lock released: the expiry sweep must not expire a
    // SUPPORT_REVIEW order, and no further lookup happens.
    expect(await processOnce(db, at(90_000))).toMatchObject({ action: "idle" });
    expect(order.status).toBe("SUPPORT_REVIEW");
  });

  it("worker died after sending (stale DISPATCHING, unresolved): lookup only, attempts stay 1", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(
      db,
      { status: "DISPATCHING", attempts: 1, scenario: "lost-response-unresolved", updated_at: T0 },
      { status: "PENDING", payment_lock_expires_at: at(HOLD_DURATION_MS) },
    );
    expect(await processOnce(db, at(31_000))).toMatchObject({
      action: "reconcile-pending", attempts: 1, reconcileAttempts: 1,
    });
    expect(cmd.attempts).toBe(1);
    expect(order.status).toBe("UNKNOWN");
  });

  it("payment lock expiry: HELD past the deadline expires with event + log", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(
      db,
      { status: "DONE", attempts: 1, scenario: "success", updated_at: T0 },
      {
        status: "HELD", hold_code: holdCodeFor("client-ref-1"),
        hold_until: at(HOLD_DURATION_MS), payment_lock_expires_at: at(HOLD_DURATION_MS),
        pnr: pnrFor("client-ref-1"), booked_total_price_vnd: 1_500_000, price_delta_vnd: 0,
      },
    );
    expect(await processOnce(db, at(HOLD_DURATION_MS - 1_000))).toMatchObject({ action: "idle" });
    expect(await processOnce(db, at(HOLD_DURATION_MS))).toMatchObject({ action: "expired", attempts: 1 });
    expect(order.status).toBe("EXPIRED");
    expect(cmd.status).toBe("DONE");
    expect(db.events.map((e) => e.type)).toEqual(["PAYMENT_LOCK_EXPIRED"]);
    expect(db.reconciliation.map((r) => r.outcome)).toEqual(["EXPIRED"]);
    expect(db.reconciliation[0].reference_hash).toBe(referenceHash("client-ref-1"));
    expect(db.reconciliation[0].note).toContain("chưa thanh toán");
    expect(db.events[0].payload.providerPaid).toBe(false);
    expect(db.events[0].payload.recordedPayment).toBe(false);
    // Terminal: never processed again.
    expect(await processOnce(db, at(HOLD_DURATION_MS + 60_000))).toMatchObject({ action: "idle" });
  });

  it("#171 payment lock expiry after provider QR payment never records unpaid", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { status: "DONE", attempts: 1, scenario: "success", updated_at: T0 },
      {
        status: "HELD", hold_code: holdCodeFor("client-ref-1"),
        hold_until: at(HOLD_DURATION_MS), payment_lock_expires_at: at(HOLD_DURATION_MS),
        pnr: pnrFor("client-ref-1"), booked_total_price_vnd: 1_500_000, price_delta_vnd: 0,
        provider_payment_status: "DONE",
      },
    );
    expect(await processOnce(db, at(HOLD_DURATION_MS))).toMatchObject({ action: "expired" });
    expect(order.status).toBe("EXPIRED");
    expect(db.events).toHaveLength(1);
    expect(db.events[0].type).toBe("PAYMENT_LOCK_EXPIRED");
    expect(db.events[0].payload.providerPaid).toBe(true);
    expect(db.reconciliation).toHaveLength(1);
    expect(db.reconciliation[0].note).toContain("đã ghi nhận thanh toán");
    expect(db.reconciliation[0].note).toContain("không thu lại");
    expect(db.reconciliation[0].note).not.toContain("chưa thanh toán");
    expect(db.notifications.map((n) => n.kind)).toEqual(["ORDER_EXPIRED"]);
  });

  it("#333 payment lock expiry after gateway payment never records unpaid", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { status: "DONE", attempts: 1, scenario: "success", updated_at: T0 },
      {
        status: "HELD", hold_code: holdCodeFor("client-ref-1"),
        hold_until: at(HOLD_DURATION_MS), payment_lock_expires_at: at(HOLD_DURATION_MS),
        pnr: pnrFor("client-ref-1"), booked_total_price_vnd: 1_500_000, price_delta_vnd: 0,
        recorded_payment: true,
      },
    );
    expect(await processOnce(db, at(HOLD_DURATION_MS))).toMatchObject({ action: "expired" });
    expect(order.status).toBe("EXPIRED");
    expect(db.events).toHaveLength(1);
    expect(db.events[0].type).toBe("PAYMENT_LOCK_EXPIRED");
    expect(db.events[0].payload.providerPaid).toBe(false);
    expect(db.events[0].payload.recordedPayment).toBe(true);
    expect(db.reconciliation).toHaveLength(1);
    expect(db.reconciliation[0].note).toContain("ghi nhận qua cổng");
    expect(db.reconciliation[0].note).toContain("không thu lại");
    expect(db.reconciliation[0].note).not.toContain("chưa thanh toán");
    expect(db.notifications.map((n) => n.kind)).toEqual(["ORDER_EXPIRED"]);
  });

  it("payment lock expiry wins over a due reconcile for UNKNOWN", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { status: "UNKNOWN", attempts: 1, scenario: "lost-response", updated_at: T0 },
      { status: "UNKNOWN", payment_lock_expires_at: at(10_000) },
    );
    expect(await processOnce(db, at(10_000))).toMatchObject({ action: "expired" });
    expect(order.status).toBe("EXPIRED");
  });

  it("retrieve on an unresolved reference is NOT_READY and guesses nothing", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { status: "UNKNOWN", attempts: 1, scenario: "lost-response-unresolved", updated_at: at(1_000) },
      { status: "UNKNOWN" },
    );
    seedRetrieve(db);
    // Reconcile not due yet (updated 1s ago), so retrieve runs first.
    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieve-skipped" });
    expect(db.retrieves[0]).toMatchObject({ status: "DONE", outcome: "NOT_READY" });
    expect(order.status).toBe("UNKNOWN");
    expect(order.pnr).toBeNull();
  });

  it("retrieve cannot resurrect an EXPIRED order", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { status: "DONE", attempts: 1, scenario: "success", updated_at: at(1_000) },
      { status: "EXPIRED" },
    );
    seedRetrieve(db);
    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieve-skipped" });
    expect(db.retrieves[0]).toMatchObject({ status: "DONE", outcome: "NOT_READY" });
    expect(order.status).toBe("EXPIRED");
  });

  // #124 (OTA-066 follow-up): the expiry sweep commits EXPIRED between
  // the retrieve read (UNKNOWN) and its apply UPDATE. Every provider
  // outcome must lose that race — EXPIRED is terminal, no new hold
  // deadline, no legs/reconciliation, request resolves as stale.
  it.each([
    ["success", "HELD"],
    ["sold-out", "REJECTED"],
    ["partial-return-failed", "PARTIAL"],
  ])("retrieve %s apply cannot resurrect an order expired mid-race", async (scenario) => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { status: "DONE", attempts: 1, scenario, updated_at: at(1_000) },
      { status: "UNKNOWN" },
    );
    seedRetrieve(db);
    db.expireBeforeRetrieveApply = true;
    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieve-stale" });
    expect(order.status).toBe("EXPIRED");
    expect(order.hold_until).toBeNull();
    expect(order.pay_by).toBeNull();
    expect(order.payment_lock_expires_at).toBeNull();
    expect(db.retrieves[0]).toMatchObject({ status: "DONE", outcome: "STALE" });
    expect(db.events.map((e) => e.type)).toEqual(["RETRIEVE_STALE"]);
    expect(db.reconciliation).toEqual([]);
    expect(db.orderPnrs).toEqual([]);
  });
});

describe("worker loop helpers", () => {
  it("reports polling in fake provider mode by default", () => {
    expect(workerStatus()).toEqual({ status: "polling", providerMode: "fake" });
  });

  it("backs off exponentially, capped at 30s", () => {
    expect(backoffDelayMs(0)).toBe(1_000);
    expect(backoffDelayMs(1)).toBe(1_000);
    expect(backoffDelayMs(2)).toBe(2_000);
    expect(backoffDelayMs(3)).toBe(4_000);
    expect(backoffDelayMs(6)).toBe(30_000);
    expect(backoffDelayMs(20)).toBe(30_000);
  });
});

describe("OTA-043 multi-PNR partial + schedule change", () => {
  it("partial-return-failed: PARTIAL, payment stopped, 2 legs, no held notice", async () => {
    const db = new FakeDb();
    const { cmd, order } = seed(db, { scenario: "partial-return-failed" });

    expect(await processOnce(db, T0)).toMatchObject({ action: "partial", attempts: 1 });

    expect(cmd.status).toBe("DONE");
    expect(order.status).toBe("PARTIAL");
    expect(order.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(order.pay_by).toBeNull();
    expect(order.payment_lock_expires_at).toBeNull();
    expect(order.support_escalated_at?.getTime()).toBe(T0.getTime());
    expect(order.booked_total_price_vnd).toBeNull();
    expect(db.orderPnrs).toHaveLength(2);
    expect(db.orderPnrs[0]).toMatchObject({
      direction: "outbound", status: "HELD",
      pnr: pnrFor("client-ref-1:outbound"), passenger_count: 2, schedule_changed: false,
    });
    expect(db.orderPnrs[0].departure_at?.toISOString()).toBe("2026-12-19T23:00:00.000Z");
    expect(db.orderPnrs[1]).toMatchObject({
      direction: "return", status: "REJECTED", pnr: null,
      passenger_count: 2, reason: "RETURN_SOLD_OUT",
    });
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_PARTIAL"]);
    expect(db.reconciliation).toMatchObject([{ outcome: "PARTIAL", price_delta_vnd: null }]);
    expect(db.notifications.map((n) => n.kind)).toEqual(["ORDER_PARTIAL"]);
    // Terminal: a restart never reprocesses it into a second booking.
    expect(await processOnce(db, at(60_000))).toEqual({ action: "idle" });
    expect(db.orderPnrs).toHaveLength(2);
  });

  it("schedule-changed: HELD but payment stopped, leg moved +90m, no held/reminder notice", async () => {
    const db = new FakeDb();
    const { order } = seed(db, { scenario: "schedule-changed" });

    expect(await processOnce(db, T0)).toMatchObject({ action: "held", attempts: 1 });

    expect(order.status).toBe("HELD");
    expect(order.schedule_changed_at?.getTime()).toBe(T0.getTime());
    expect(order.pay_by).toBeNull();
    expect(order.payment_lock_expires_at).toBeNull();
    expect(db.orderPnrs).toHaveLength(1);
    expect(db.orderPnrs[0]).toMatchObject({
      direction: "outbound", status: "HELD", passenger_count: 2, schedule_changed: true,
    });
    // Booked 06:00+07 -> moved to 07:30+07, previous kept.
    expect(db.orderPnrs[0].previous_departure_at?.toISOString()).toBe("2026-12-19T23:00:00.000Z");
    expect(db.orderPnrs[0].departure_at?.toISOString()).toBe("2026-12-20T00:30:00.000Z");
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_HELD", "SCHEDULE_CHANGED"]);
    expect(db.notifications.map((n) => n.kind)).toEqual(["SCHEDULE_CHANGED"]);
  });

  it("success writes one HELD outbound leg + held/reminder notices", async () => {
    const db = new FakeDb();
    seed(db);
    expect(await processOnce(db, T0)).toMatchObject({ action: "held" });
    expect(db.orderPnrs).toMatchObject([{
      direction: "outbound", status: "HELD", pnr: pnrFor("client-ref-1"), passenger_count: 2,
    }]);
    expect(db.notifications.map((n) => n.kind)).toEqual(["ORDER_HELD", "HOLD_EXPIRY_REMINDER"]);
  });

  it("retrieve applies PARTIAL for a partial-return-failed order", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { scenario: "partial-return-failed", status: "DONE", updated_at: at(1_000) },
      { status: "UNKNOWN" },
    );
    seedRetrieve(db);

    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieved" });
    expect(order.status).toBe("PARTIAL");
    expect(order.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(order.pay_by).toBeNull();
    expect(db.orderPnrs.map((l) => `${l.direction}:${l.status}`))
      .toEqual(["outbound:HELD", "return:REJECTED"]);
    expect(db.reconciliation).toMatchObject([{ outcome: "PARTIAL" }]);
    expect(db.notifications.map((n) => n.kind)).toEqual(["ORDER_PARTIAL"]);
  });
});

describe("OTA-044 post-hold price mismatch (TC-12/TC-24)", () => {
  it("delta 0 (success): no mismatch flag, held/reminder notices as before", async () => {
    const db = new FakeDb();
    const { order } = seed(db);
    expect(await processOnce(db, T0)).toMatchObject({ action: "held" });
    expect(order.price_delta_vnd).toBe(0);
    expect(order.price_mismatch_at).toBeNull();
    expect(order.support_escalated_at).toBeNull();
    expect(order.pay_by).not.toBeNull();
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_HELD"]);
    expect(db.notifications.map((n) => n.kind)).toEqual(["ORDER_HELD", "HOLD_EXPIRY_REMINDER"]);
  });

  it("reconcile lookup finding a price-change hold flags the mismatch", async () => {
    const db = new FakeDb();
    const { order } = seed(db, { scenario: "price-change", status: "UNKNOWN", attempts: 1 });
    expect(await processOnce(db, at(6_000))).toMatchObject({ action: "reconciled" });
    expect(order.status).toBe("HELD");
    expect(order.price_delta_vnd).toBe(116_000);
    expect(order.price_mismatch_at?.getTime()).toBe(at(6_000).getTime());
    expect(order.support_escalated_at).not.toBeNull();
    expect(order.pay_by).toBeNull();
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_RECONCILED", "PRICE_MISMATCH_AFTER_HOLD"]);
    expect(db.notifications.map((n) => n.kind)).toEqual(["PRICE_MISMATCH"]);
  });

  it("retrieve applying a price-change hold flags the mismatch", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { scenario: "price-change", status: "DONE", attempts: 1, updated_at: at(1_000) },
      { status: "UNKNOWN" },
    );
    seedRetrieve(db);
    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieved" });
    expect(order.status).toBe("HELD");
    expect(order.price_mismatch_at?.getTime()).toBe(at(2_000).getTime());
    expect(order.support_escalated_at).not.toBeNull();
    expect(order.pay_by).toBeNull();
    expect(order.payment_lock_expires_at).toBeNull();
    expect(db.events.map((e) => e.type)).toEqual(["RETRIEVE_APPLIED", "PRICE_MISMATCH_AFTER_HOLD"]);
    expect(db.notifications.map((n) => n.kind)).toEqual(["PRICE_MISMATCH"]);
  });

  it("retrieve flags a legacy HELD order with a recorded delta, idempotently", async () => {
    const db = new FakeDb();
    const { order } = seed(
      db,
      { scenario: "price-change", status: "DONE", attempts: 1, updated_at: T0 },
      {
        status: "HELD", price_delta_vnd: 116_000, booked_total_price_vnd: 1_616_000,
        retrieve_version: T0.getTime(), pay_by: at(HOLD_DURATION_MS),
        payment_lock_expires_at: at(HOLD_DURATION_MS),
      },
    );
    seedRetrieve(db);
    // Version already current (stale) — the mismatch is still flagged.
    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieve-stale" });
    expect(order.price_mismatch_at?.getTime()).toBe(at(2_000).getTime());
    expect(order.pay_by).toBeNull();
    expect(order.support_escalated_at).not.toBeNull();
    expect(db.events.filter((e) => e.type === "PRICE_MISMATCH_AFTER_HOLD")).toHaveLength(1);
    expect(db.notifications.map((n) => n.kind)).toEqual(["PRICE_MISMATCH"]);

    // A second retrieve never duplicates the event/notification.
    seedRetrieve(db, { id: "ret-2", created_at: at(3_000), updated_at: at(3_000) });
    expect(await processOnce(db, at(4_000))).toMatchObject({ action: "retrieve-stale" });
    expect(order.price_mismatch_at?.getTime()).toBe(at(2_000).getTime());
    expect(db.events.filter((e) => e.type === "PRICE_MISMATCH_AFTER_HOLD")).toHaveLength(1);
    expect(db.notifications.map((n) => n.kind)).toEqual(["PRICE_MISMATCH"]);
  });

  it("isPriceMismatch: either direction counts, 0/null do not", () => {
    expect(isPriceMismatch(116_000)).toBe(true);
    expect(isPriceMismatch(-50_000)).toBe(true);
    expect(isPriceMismatch(0)).toBe(false);
    expect(isPriceMismatch(null)).toBe(false);
    expect(isPriceMismatch(undefined)).toBe(false);
  });

  it("applyPriceMismatch with a negative delta flags once; re-apply only re-clears pay_by", async () => {
    const queries: { text: string; params: unknown[] }[] = [];
    let flagged = false;
    const client: DbClient = {
      query: async <Row>(text: string, params: unknown[] = []): Promise<QueryResult<Row>> => {
        queries.push({ text, params });
        if (text.includes("SET price_mismatch_at")) {
          if (flagged) return { rows: [], rowCount: 0 } as QueryResult<Row>;
          flagged = true;
          return { rows: [], rowCount: 1 } as QueryResult<Row>;
        }
        if (text.includes("order_code, contact, offer")) {
          return {
            rows: [{
              order_code: "OTA123456", contact: { email: "enc:v1:fake" },
              offer: { origin: "HAN", destination: "SGN", departureAt: "2026-12-20T06:00:00+07:00" },
              total_price_vnd: 1_500_000, hold_until: null,
            }],
            rowCount: 1,
          } as QueryResult<Row>;
        }
        return { rows: [], rowCount: 1 } as QueryResult<Row>;
      },
      release: () => undefined,
    };
    const input = {
      now: T0, orderId: "order-1", commandId: "cmd-1",
      scenario: "price-change", priceDeltaVnd: -50_000,
    };
    expect(await applyPriceMismatch(client, input)).toBe(true);
    expect(await applyPriceMismatch(client, input)).toBe(false);
    const events = queries.filter((q) => q.text.includes("INSERT INTO order_events"));
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0].params[2] as string)).toEqual({
      commandId: "cmd-1", scenario: "price-change", priceDeltaVnd: -50_000,
    });
    const notices = queries.filter((q) => q.text.includes("INSERT INTO notification_outbox"));
    expect(notices).toHaveLength(1);
    expect(notices[0].params[2]).toBe("PRICE_MISMATCH");
    // Re-apply must not duplicate event/notice but must clear a pay_by
    // written back by a COALESCE re-apply path (QA #105).
    const clears = queries.filter((q) =>
      q.text.includes("pay_by = NULL") && q.text.includes("price_mismatch_at IS NOT NULL"));
    expect(clears).toHaveLength(1);
  });
});

describe("OTA-RT-01 round-trip processOnce", () => {
  const rtOffer = {
    origin: "HAN", destination: "SGN",
    departureAt: "2026-12-20T06:00:00+07:00",
    tripType: "RT",
    legs: [
      { direction: "outbound", departureAt: "2026-12-20T06:00:00+07:00" },
      { direction: "return", departureAt: "2026-12-23T06:00:00+07:00" },
    ],
    selectedPackage: {
      directionPrices: [
        { direction: "outbound", totalPriceVnd: 725_000 },
        { direction: "return", totalPriceVnd: 725_000 },
      ],
    },
  };
  const seedRt = (
    db: FakeDb,
    overrides: Partial<FakeCommand> = {},
    orderOverrides: Partial<FakeOrder> = {},
  ) => seed(db, overrides, { offer: rtOffer, ...orderOverrides });

  it("RT success: 2 HELD legs, distinct PNR/holdCode, deadlines, return departure", async () => {
    const db = new FakeDb();
    const { order } = seedRt(db);
    expect(await processOnce(db, T0)).toMatchObject({ action: "held" });
    expect(order.status).toBe("HELD");
    expect(order.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(order.hold_code).toBe(holdCodeFor("client-ref-1:outbound"));
    expect(db.orderPnrs).toHaveLength(2);
    const [out, ret] = db.orderPnrs;
    expect(out).toMatchObject({
      direction: "outbound", status: "HELD",
      pnr: pnrFor("client-ref-1:outbound"),
      hold_code: holdCodeFor("client-ref-1:outbound"),
      total_price_vnd: 725_000,
    });
    expect(ret).toMatchObject({
      direction: "return", status: "HELD",
      pnr: pnrFor("client-ref-1:return"),
      hold_code: holdCodeFor("client-ref-1:return"),
      total_price_vnd: 725_000,
    });
    expect(out.departure_at?.toISOString()).toBe("2026-12-19T23:00:00.000Z");
    expect(ret.departure_at?.toISOString()).toBe("2026-12-22T23:00:00.000Z");
    for (const leg of db.orderPnrs) {
      expect(leg.hold_until?.getTime()).toBe(T0.getTime() + HOLD_DURATION_MS);
      expect(leg.pay_by?.getTime()).toBe(T0.getTime() + HOLD_DURATION_MS);
    }
  });

  it("RT partial-return-unknown: PARTIAL, payment locked, leg deadlines split", async () => {
    const db = new FakeDb();
    const { order } = seedRt(db, { scenario: "partial-return-unknown" });
    expect(await processOnce(db, T0)).toMatchObject({ action: "partial" });
    expect(order.status).toBe("PARTIAL");
    expect(order.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(order.hold_code).toBe(holdCodeFor("client-ref-1:outbound"));
    expect(order.pay_by).toBeNull();
    expect(order.payment_lock_expires_at).toBeNull();
    expect(order.support_escalated_at).not.toBeNull();
    const [out, ret] = db.orderPnrs;
    expect(out.status).toBe("HELD");
    expect(out.hold_until?.getTime()).toBe(T0.getTime() + HOLD_DURATION_MS);
    expect(out.pay_by).toBeNull();
    expect(ret).toMatchObject({
      direction: "return", status: "UNKNOWN", pnr: null, hold_code: null,
      total_price_vnd: 725_000, hold_until: null, pay_by: null,
      reason: "RETURN_UNKNOWN",
    });
    expect(ret.departure_at?.toISOString()).toBe("2026-12-22T23:00:00.000Z");
    expect(db.notifications.map((n) => n.kind)).toEqual(["ORDER_PARTIAL"]);
  });

  it("RT partial-return-failed: PARTIAL with return REJECTED, fare recorded", async () => {
    const db = new FakeDb();
    const { order } = seedRt(db, { scenario: "partial-return-failed" });
    expect(await processOnce(db, T0)).toMatchObject({ action: "partial" });
    expect(order.status).toBe("PARTIAL");
    expect(order.pay_by).toBeNull();
    expect(db.orderPnrs.map((l) => [l.direction, l.status, l.total_price_vnd, l.pay_by]))
      .toEqual([
        ["outbound", "HELD", 725_000, null],
        ["return", "REJECTED", 725_000, null],
      ]);
  });

  it("RT lost-response: both UNKNOWN, reconcile resolves both HELD", async () => {
    const db = new FakeDb();
    const { order } = seedRt(db, { scenario: "lost-response" });
    expect(await processOnce(db, T0)).toMatchObject({ action: "unknown" });
    expect(order.status).toBe("UNKNOWN");
    expect(db.orderPnrs.map((l) => [l.direction, l.status, l.pnr, l.hold_code]))
      .toEqual([
        ["outbound", "UNKNOWN", null, null],
        ["return", "UNKNOWN", null, null],
      ]);
    expect(await processOnce(db, at(6_000))).toMatchObject({ action: "reconciled" });
    expect(order.status).toBe("HELD");
    expect(order.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(order.hold_code).toBe(holdCodeFor("client-ref-1:outbound"));
    expect(db.orderPnrs.map((l) => [l.status, l.pnr, l.total_price_vnd]))
      .toEqual([
        ["HELD", pnrFor("client-ref-1:outbound"), 725_000],
        ["HELD", pnrFor("client-ref-1:return"), 725_000],
      ]);
  });

  it("RT rejected: both legs REJECTED, no codes/deadlines", async () => {
    const db = new FakeDb();
    const { order } = seedRt(db, { scenario: "rejected" });
    expect(await processOnce(db, T0)).toMatchObject({ action: "rejected" });
    expect(order.status).toBe("REJECTED");
    expect(db.orderPnrs.map((l) => [l.direction, l.status, l.hold_code, l.hold_until, l.pay_by]))
      .toEqual([
        ["outbound", "REJECTED", null, null, null],
        ["return", "REJECTED", null, null, null],
      ]);
  });

  it("RT price-change: booked total scales fare, fee once, leg pay_by null", async () => {
    const db = new FakeDb();
    const { order } = seedRt(db, { scenario: "price-change" });
    expect(await processOnce(db, T0)).toMatchObject({ action: "held" });
    expect(order.booked_total_price_vnd).toBe(783_000 * 2 + 50_000);
    expect(order.price_delta_vnd).toBe(116_000);
    expect(order.pay_by).toBeNull();
    expect(db.orderPnrs.map((l) => [l.total_price_vnd, l.pay_by]))
      .toEqual([[783_000, null], [783_000, null]]);
    for (const leg of db.orderPnrs) {
      expect(leg.hold_until?.getTime()).toBe(T0.getTime() + HOLD_DURATION_MS);
    }
  });

  it("RT retrieve after lost-response resolves both legs HELD", async () => {
    const db = new FakeDb();
    const { order } = seedRt(
      db,
      { scenario: "lost-response", status: "DONE", attempts: 1, updated_at: at(1_000) },
      { status: "UNKNOWN" },
    );
    seedRetrieve(db);
    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieved" });
    expect(order.status).toBe("HELD");
    expect(order.pnr).toBe(pnrFor("client-ref-1:outbound"));
    expect(order.hold_code).toBe(holdCodeFor("client-ref-1:outbound"));
    expect(order.booked_total_price_vnd).toBe(1_500_000);
    expect(order.last_retrieved_at?.getTime()).toBe(at(2_000).getTime());
    expect(db.orderPnrs.map((l) => [l.direction, l.status, l.pnr, l.hold_code, l.total_price_vnd]))
      .toEqual([
        ["outbound", "HELD", pnrFor("client-ref-1:outbound"), holdCodeFor("client-ref-1:outbound"), 725_000],
        ["return", "HELD", pnrFor("client-ref-1:return"), holdCodeFor("client-ref-1:return"), 725_000],
      ]);
  });

  it("RT retrieve partial-return-unknown locks payment like partial", async () => {
    const db = new FakeDb();
    const { order } = seedRt(
      db,
      { scenario: "partial-return-unknown", status: "DONE", attempts: 1, updated_at: at(1_000) },
      { status: "UNKNOWN" },
    );
    seedRetrieve(db);
    expect(await processOnce(db, at(2_000))).toMatchObject({ action: "retrieved" });
    expect(order.status).toBe("PARTIAL");
    expect(order.pay_by).toBeNull();
    expect(order.payment_lock_expires_at).toBeNull();
    expect(db.orderPnrs.map((l) => [l.direction, l.status, l.pay_by]))
      .toEqual([["outbound", "HELD", null], ["return", "UNKNOWN", null]]);
    expect(db.orderPnrs[0].hold_until).not.toBeNull();
    expect(db.notifications.map((n) => n.kind)).toEqual(["ORDER_PARTIAL"]);
  });
});
