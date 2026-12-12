import { describe, expect, it } from "vitest";
import { backoffDelayMs, workerStatus } from "../src/index.js";
import {
  HOLD_DURATION_MS,
  holdCodeFor,
  processOnce,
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

interface FakeEvent {
  order_id: string;
  type: string;
  payload: Record<string, unknown>;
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
  queries: string[] = [];
  failOn: string | null = null;
  private snapshot: { commands: FakeCommand[]; orders: FakeOrder[]; events: FakeEvent[] } | null = null;

  async connect(): Promise<DbClient> {
    return {
      query: async <Row>(text: string, params: unknown[] = []): Promise<QueryResult<Row>> =>
        this.query(text, params) as Promise<QueryResult<Row>>,
      release: () => undefined,
    };
  }

  private clone() {
    return structuredClone({ commands: this.commands, orders: this.orders, events: this.events });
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
      const [now, code, holdUntil, orderId] = params as [Date, string, Date, string];
      const order = this.mustOrder(orderId);
      order.status = "HELD";
      order.hold_code = order.hold_code ?? code;
      order.hold_until = order.hold_until ?? holdUntil;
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
