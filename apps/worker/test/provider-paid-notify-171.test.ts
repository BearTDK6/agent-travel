import { describe, expect, it } from "vitest";
import type { Db, DbClient } from "../src/hold.js";
import {
  enqueueDueReminders,
  enqueueHeldNotifications,
  isProviderPaidStatus,
  renderNotification,
  skipReason,
} from "../src/notify.js";

/**
 * #171: when the provider already took the money (QR paid) and the
 * order lands HELD with a PNR, the customer gets a receipt
 * confirmation that says do-not-pay-again — never ORDER_HELD /
 * HOLD_EXPIRY_REMINDER ("pay before the deadline"). Retrieve into
 * HELD (incl. auto-retrieve after the page closed) queues a notice
 * too; it previously queued none.
 */

const NOW = new Date("2026-12-16T03:30:00+07:00");
const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const payload = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
};

/** Mock client recording queued notification kinds + payloads. */
function mockClient(providerPaymentStatus: string | null) {
  const kinds: string[] = [];
  const payloads: Array<Record<string, unknown>> = [];
  const client = {
    query: async (text: string, params?: unknown[]) => {
      if (text.includes("SELECT provider_payment_status")) {
        return { rows: [{ provider_payment_status: providerPaymentStatus, pnr: "ABC123" }], rowCount: 1 };
      }
      if (text.includes("SELECT order_code")) {
        return {
          rows: [{
            order_code: "OTA123456",
            contact: { email: "enc:v1:test" },
            offer: { origin: "HAN", destination: "SGN", departureAt: payload.departureAt },
            total_price_vnd: payload.totalPriceVnd,
            hold_until: new Date(NOW.getTime() + 60 * 60 * 1000),
            provider_payment_status: providerPaymentStatus,
          }],
          rowCount: 1,
        };
      }
      if (text.includes("INSERT INTO notification_outbox")) {
        kinds.push(String(params?.[2]));
        payloads.push(JSON.parse(String(params?.[5])));
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  } as unknown as DbClient;
  return { client, kinds, payloads };
}

describe("isProviderPaidStatus (#171)", () => {
  it("PAID-like only, case/space tolerant", () => {
    for (const s of ["PAID", " success ", "Completed", "PAID_FULL",
      "Paid Full", "FULLY-PAID", "SUCCESSFUL", "PAYMENT_SUCCESS",
      "Payment Successful", "COMPLETE",
      "PAID  FULL", "PAID\tFULL", "PAID - FULL", "PAID__FULL",
      "PAYMENT_PAID", "Payment Completed", "PAYMENT-DONE",
      "PAID_IN_FULL", "Paid in Full", "PAYMENT_IN_FULL",
      "SETTLED", "Payment Settled", "FULLY-SETTLED"]) {
      expect(isProviderPaidStatus(s)).toBe(true);
    }
    for (const s of [null, undefined, "", "PENDING_PAYMENT", "UNPAID", "PAID_PARTIAL",
      "UNPAID_FULL", "PAID_FULLY", "PAYMENT_UNSUCCESSFUL", "INCOMPLETE",
      "PAYMENT_PENDING", "PAYMENT_PARTIAL", "UNSETTLED",
      "SETTLEMENT_PENDING", "PARTIALLY_SETTLED"]) {
      expect(isProviderPaidStatus(s)).toBe(false);
    }
  });
});

describe("enqueueHeldNotifications (#171)", () => {
  it("provider-paid: only the do-not-pay-again confirmation", async () => {
    const { client, kinds } = mockClient("PAID");
    await enqueueHeldNotifications(client, "o-1", NOW, { paymentBlocked: false });
    expect(kinds).toEqual(["PROVIDER_PAID_HELD"]);
  });

  it("provider-paid still confirmed when payment-blocked or status unchanged", async () => {
    const blocked = mockClient("SUCCESS");
    await enqueueHeldNotifications(blocked.client, "o-1", NOW, {
      paymentBlocked: true, statusChanged: true,
    });
    expect(blocked.kinds).toEqual(["PROVIDER_PAID_HELD"]);

    const unchanged = mockClient("COMPLETED");
    await enqueueHeldNotifications(unchanged.client, "o-1", NOW, {
      paymentBlocked: false, statusChanged: false,
    });
    expect(unchanged.kinds).toEqual(["PROVIDER_PAID_HELD"]);
  });

  it("unpaid transition into HELD: held notice + reminder as before", async () => {
    const { client, kinds } = mockClient("PENDING_PAYMENT");
    await enqueueHeldNotifications(client, "o-1", NOW, {
      paymentBlocked: false, statusChanged: true,
    });
    expect(kinds).toEqual(["ORDER_HELD", "HOLD_EXPIRY_REMINDER"]);
  });

  it("unpaid blocked or unchanged: nothing (own notices / dedupe own it)", async () => {
    const blocked = mockClient(null);
    await enqueueHeldNotifications(blocked.client, "o-1", NOW, {
      paymentBlocked: true, statusChanged: true,
    });
    expect(blocked.kinds).toEqual([]);

    const unchanged = mockClient(null);
    await enqueueHeldNotifications(unchanged.client, "o-1", NOW, {
      paymentBlocked: false, statusChanged: false,
    });
    expect(unchanged.kinds).toEqual([]);
  });
});

describe("PROVIDER_PAID_HELD template + send guard (#171)", () => {
  it("confirms receipt, forbids re-payment, promises no refund/ticket", () => {
    const { subject, body } = renderNotification("PROVIDER_PAID_HELD", payload, brand);
    expect(subject).toContain("Đã ghi nhận thanh toán");
    expect(subject).toContain("OTA•••56");
    expect(body).toContain("KHÔNG thanh toán lại");
    expect(body).toContain("thủ công qua agency");
    expect(body).toContain("Hỗ trợ Muse");
    expect(body).not.toContain("thanh toán trước");
    expect(body).not.toContain("@");
    expect(body).not.toMatch(/PNR|mã đặt chỗ [A-Z0-9]{6}/);
  });

  it("only sent while HELD and still provider-paid", () => {
    expect(skipReason("PROVIDER_PAID_HELD", "HELD", null, NOW, null, null, undefined, "PAID"))
      .toBeNull();
    expect(skipReason("PROVIDER_PAID_HELD", "HELD", null, NOW, null, null, undefined, null))
      .toMatch(/no longer recorded as paid/);
    expect(skipReason("PROVIDER_PAID_HELD", "EXPIRED", null, NOW, null, null, undefined, "PAID"))
      .toMatch(/EXPIRED/);
    // HELD without a PNR: not-held notice owns it, never claim a hold.
    const guard = (pnr: string | null) => skipReason(
      "PROVIDER_PAID_HELD", "HELD", null, NOW, null, null, undefined,
      "PAID", null, null, null, pnr,
    );
    expect(guard("ABC123")).toBeNull();
    expect(guard(null)).toMatch(/PROVIDER_PAID_NOT_HELD owns/);
    expect(guard("   ")).toMatch(/PROVIDER_PAID_NOT_HELD owns/);
  });

  it("pay-now notices are suppressed once the provider has the money", () => {
    const future = new Date(NOW.getTime() + 20 * 60 * 1000);
    expect(skipReason("ORDER_HELD", "HELD", future, NOW, null, null, undefined, "PAID"))
      .toMatch(/already paid/);
    expect(skipReason("HOLD_EXPIRY_REMINDER", "HELD", future, NOW, null, null, undefined, "PAID"))
      .toMatch(/already paid/);
    expect(skipReason("ORDER_HELD", "HELD", future, NOW, null, null, undefined, "PENDING_PAYMENT"))
      .toBeNull();
  });
});

describe("paid variants of unpaid-wording templates (#171)", () => {
  const paidPayload = { ...payload, providerPaid: true };
  const kinds = [
    "ORDER_REJECTED",
    "ORDER_PARTIAL",
    "SCHEDULE_CHANGED",
    "PRICE_MISMATCH",
    "ORDER_EXPIRED",
  ] as const;

  it("provider-paid: receipt confirmed, never pay/book again, manual agency", () => {
    for (const kind of kinds) {
      const { body } = renderNotification(kind, paidPayload, brand);
      expect(body, kind).toContain("đã được ghi nhận thanh toán");
      expect(body, kind).toContain("KHÔNG thanh toán lại");
      expect(body, kind).toContain("không đặt lại");
      expect(body, kind).toContain("thủ công qua agency");
      expect(body, kind).toContain("không cam kết trước số tiền/thời gian hoàn");
      expect(body, kind).toContain("Hỗ trợ Muse");
      // The unpaid claims must be gone.
      expect(body, kind).not.toContain("chưa thanh toán");
      expect(body, kind).not.toContain("chưa bị thu tiền");
      expect(body, kind).not.toContain("trước khi thu tiền");
      expect(body, kind).not.toContain("đặt lại chuyến mới");
      expect(body, kind).not.toContain("@");
    }
  });

  it("unpaid: original wording unchanged, no paid claims", () => {
    const expected: Record<(typeof kinds)[number], string> = {
      ORDER_REJECTED: "Bạn chưa bị thu tiền cho đơn này",
      ORDER_PARTIAL: "Vui lòng chưa thanh toán và không đặt lại",
      SCHEDULE_CHANGED: "Vui lòng chưa thanh toán",
      PRICE_MISMATCH: "trước khi thu tiền",
      ORDER_EXPIRED: "vui lòng đặt lại chuyến mới",
    };
    for (const kind of kinds) {
      for (const p of [payload, { ...payload, providerPaid: false }]) {
        const { body } = renderNotification(kind, p, brand);
        expect(body, kind).toContain(expected[kind]);
        expect(body, kind).not.toContain("đã được ghi nhận thanh toán");
        expect(body, kind).not.toContain("KHÔNG thanh toán lại");
      }
    }
  });

  it("enqueue captures providerPaid into the payload", async () => {
    const paid = mockClient("PAID");
    await enqueueHeldNotifications(paid.client, "o-1", NOW, { paymentBlocked: false });
    expect(paid.payloads).toHaveLength(1);
    expect(paid.payloads[0].providerPaid).toBe(true);

    const unpaid = mockClient("PENDING_PAYMENT");
    await enqueueHeldNotifications(unpaid.client, "o-1", NOW, {
      paymentBlocked: false, statusChanged: true,
    });
    expect(unpaid.payloads.length).toBeGreaterThan(0);
    for (const p of unpaid.payloads) expect(p.providerPaid).toBe(false);
  });
});

describe("enqueueDueReminders sweep (#171)", () => {
  /** Mock Db: reminder candidates + paid-backfill candidates by SQL. */
  function mockDb(reminderIds: string[], paidIds: string[], awaitingIds: string[] = []) {
    const kinds: string[] = [];
    const sql: string[] = [];
    const client = {
      query: async (text: string, params?: unknown[]) => {
        sql.push(text);
        if (text.includes("hold_until >")) {
          return { rows: reminderIds.map((id) => ({ id })), rowCount: reminderIds.length };
        }
        if (text.includes("':AWAITING_PAYMENT_QR'")) {
          return { rows: awaitingIds.map((id) => ({ id })), rowCount: awaitingIds.length };
        }
        if (text.includes("':PROVIDER_PAID_NOT_HELD'")) {
          return { rows: [], rowCount: 0 };
        }
        if (text.includes("NOT EXISTS")) {
          return { rows: paidIds.map((id) => ({ id })), rowCount: paidIds.length };
        }
        if (text.includes("SELECT order_code")) {
          return {
            rows: [{
              order_code: "OTA123456",
              contact: { email: "enc:v1:test" },
              offer: { origin: "HAN", destination: "SGN", departureAt: payload.departureAt },
              total_price_vnd: payload.totalPriceVnd,
              hold_until: new Date(NOW.getTime() + 15 * 60 * 1000),
              provider_payment_status: "PAID",
            }],
            rowCount: 1,
          };
        }
        if (text.includes("INSERT INTO notification_outbox")) {
          kinds.push(String(params?.[2]));
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    } as unknown as DbClient;
    const db = { connect: async () => client } as unknown as Db;
    return { db, kinds, sql };
  }

  it("reminder sweep excludes provider-paid in SQL; paid HELD backfilled once", async () => {
    const { db, kinds, sql } = mockDb(["o-unpaid"], ["o-paid"]);
    const queued = await enqueueDueReminders(db, NOW);
    expect(queued).toBe(2);
    expect(kinds).toEqual(["HOLD_EXPIRY_REMINDER", "PROVIDER_PAID_HELD"]);
    const reminderSql = sql.find((s) => s.includes("hold_until >")) ?? "";
    expect(reminderSql).toContain("NOT (regexp_replace(upper(trim(COALESCE(provider_payment_status, '')))");
    expect(reminderSql).toContain("'PAID', 'PAID_FULL'");
    const backfillSql = sql.find((s) => s.includes("':PROVIDER_PAID_HELD'")) ?? "";
    expect(backfillSql).toContain("status = 'HELD'");
    expect(backfillSql).toContain("btrim(pnr) <> ''");
    expect(backfillSql).toContain("':PROVIDER_PAID_HELD'");
    expect(backfillSql).toContain("LIMIT 20");
  });

  it("no candidates: queues nothing (dedupe/NOT EXISTS own re-sweeps)", async () => {
    const { db, kinds } = mockDb([], []);
    expect(await enqueueDueReminders(db, NOW)).toBe(0);
    expect(kinds).toEqual([]);
  });
});
