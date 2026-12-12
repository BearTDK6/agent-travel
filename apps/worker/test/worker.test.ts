import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { backoffDelayMs, workerStatus } from "../src/index.js";
import {
  HOLD_DURATION_MS,
  confirmHold,
  holdCodeFor,
  pnrFor,
  processOnce,
  referenceHash,
  type Db,
  type DbClient,
  type QueryResult,
} from "../src/hold.js";

interface FakeCommand {
  id: string;
  order_id: string;
  client_ref: string;
  scenario: string | null;
  status: string;
  attempts: number;
  created_at: Date;
  updated_at: Date;
}

interface FakeOrder {
  id: string;
  status: string;
  hold_code: string | null;
  hold_until: Date | null;
  total_price_vnd: number;
  service_fee_vnd: number;
  pnr: string | null;
  booked_total_price_vnd: number | null;
  price_delta_vnd: number | null;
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
  queries: string[] = [];
  failOn: string | null = null;
  private snapshot: {
    commands: FakeCommand[];
    orders: FakeOrder[];
    events: FakeEvent[];
    reconciliation: FakeRecon[];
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
        this.snapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }
    if (sql.startsWith("SELECT") && sql.includes("status = 'UNKNOWN'")) {
      const [now, reconcileMs, staleMs] = params as [Date, number, number];
      const due = this.commands
        .filter(
          (c) =>
            (c.status === "UNKNOWN" && c.updated_at.getTime() <= now.getTime() - reconcileMs) ||
            (c.status === "DISPATCHING" && c.updated_at.getTime() <= now.getTime() - staleMs),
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
    // OTA-030: order pricing for the provider confirmation.
    if (sql.startsWith("SELECT") && sql.includes("total_price_vnd")) {
      const [orderId] = params as [string];
      const order = this.mustOrder(orderId);
      return {
        rows: [{ total_price_vnd: order.total_price_vnd, service_fee_vnd: order.service_fee_vnd }],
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
    if (sql.startsWith("UPDATE hold_commands")) {
      const [now, id] = params as [Date, string];
      const cmd = this.mustCommand(id);
      cmd.status = sql.includes("'DONE'") ? "DONE" : "UNKNOWN";
      cmd.updated_at = now;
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
      order.updated_at = now;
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
    status: "PENDING",
    hold_code: null,
    hold_until: null,
    total_price_vnd: 1_500_000,
    service_fee_vnd: 50_000,
    pnr: null,
    booked_total_price_vnd: null,
    price_delta_vnd: null,
    updated_at: T0,
    ...orderOverrides,
  };
  const cmd: FakeCommand = {
    id: "cmd-1",
    order_id: order.id,
    client_ref: "client-ref-1",
    scenario: "success",
    status: "PENDING",
    attempts: 0,
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
  db.orders.push(order);
  db.commands.push(cmd);
  return { cmd, order };
}

describe("holdCodeFor", () => {
  it("is MUSE + 6 unambiguous chars, deterministic per client_ref", () => {
    const code = holdCodeFor("client-ref-1");
    expect(code).toMatch(/^MUSE[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    expect(holdCodeFor("client-ref-1")).toBe(code);
    expect(holdCodeFor("client-ref-2")).not.toBe(code);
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
    });
  });

  it("confirmHold lost-response: unknown, no PNR, no price", () => {
    expect(confirmHold("client-ref-1", "lost-response", 1_500_000, 50_000)).toEqual({
      outcome: "unknown",
      pnr: null,
      confirmedTotalVnd: null,
      priceDeltaVnd: null,
      reason: null,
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
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_HELD"]);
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

  it("reconciliation insert failure rolls back the whole hold outcome (OTA-030, TC-18)", async () => {
    const db = new FakeDb();
    seed(db);
    db.failOn = "INSERT INTO reconciliation_log";

    await expect(processOnce(db, T0)).rejects.toThrow("simulated DB failure");
    expect(db.commands[0].status).toBe("PENDING");
    expect(db.commands[0].attempts).toBe(0);
    expect(db.orders[0].status).toBe("PENDING");
    expect(db.events).toEqual([]);
    expect(db.reconciliation).toEqual([]);

    db.failOn = null;
    expect(await processOnce(db, at(1_000))).toMatchObject({ action: "held" });
    expect(db.reconciliation.map((r) => r.outcome)).toEqual(["HELD"]);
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

  it("event insert failure rolls back the whole hold outcome (OTA-029)", async () => {
    const db = new FakeDb();
    seed(db);
    db.failOn = "INSERT INTO order_events";

    await expect(processOnce(db, T0)).rejects.toThrow("simulated DB failure");
    expect(db.commands[0].status).toBe("PENDING");
    expect(db.commands[0].attempts).toBe(0);
    expect(db.orders[0].status).toBe("PENDING");
    expect(db.events).toEqual([]);

    db.failOn = null;
    expect(await processOnce(db, at(1_000))).toMatchObject({ action: "held" });
    expect(db.events.map((e) => e.type)).toEqual(["BOOK_HELD"]);
  });

  it("idle when the outbox is empty", async () => {
    expect(await processOnce(new FakeDb(), T0)).toEqual({ action: "idle" });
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
