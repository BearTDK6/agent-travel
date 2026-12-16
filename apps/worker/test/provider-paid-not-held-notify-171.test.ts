import { describe, expect, it } from "vitest";
import type { Db, DbClient } from "../src/hold.js";
import {
  enqueueAwaitingPaymentNotification,
  enqueueDueReminders,
  enqueueHeldNotifications,
  renderNotification,
  skipReason,
} from "../src/notify.js";

/**
 * #171: provider already took the QR money but the hold is NOT
 * confirmed (AWAITING_PAYMENT, or HELD without a PNR). The awaiting-QR
 * notice is rightly suppressed and PROVIDER_PAID_HELD only covers
 * HELD+PNR, so without PROVIDER_PAID_NOT_HELD the customer who paid
 * got no email at all. Blocked-payment orders keep their own
 * provider-paid variants — never a duplicate.
 */

const NOW = new Date("2026-12-16T05:00:00+07:00");
const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const payload = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
};

function mockClient(gate: Record<string, unknown>) {
  const kinds: string[] = [];
  const client = {
    query: async (text: string, params?: unknown[]) => {
      if (text.includes("SELECT status, provider_payment_status")) {
        return {
          rows: [{
            status: "AWAITING_PAYMENT",
            provider_payment_status: "PAID",
            price_mismatch_at: null,
            schedule_changed_at: null,
            provider_payment_instructions: null,
            created_at: NOW,
            pay_by: null,
            hold_until: null,
            ...gate,
          }],
          rowCount: 1,
        };
      }
      if (text.includes("SELECT provider_payment_status, pnr")) {
        return {
          rows: [{
            provider_payment_status: gate.provider_payment_status ?? "PAID",
            pnr: gate.pnr ?? null,
            price_mismatch_at: gate.price_mismatch_at ?? null,
            schedule_changed_at: gate.schedule_changed_at ?? null,
          }],
          rowCount: 1,
        };
      }
      if (text.includes("SELECT order_code")) {
        return {
          rows: [{
            order_code: "OTA123456",
            contact: { email: "enc:v1:test" },
            offer: { origin: "HAN", destination: "SGN", departureAt: payload.departureAt },
            total_price_vnd: payload.totalPriceVnd,
            hold_until: null,
            pay_by: null,
            provider_payment_status: gate.provider_payment_status ?? "PAID",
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
  return { client, kinds };
}

describe("PROVIDER_PAID_NOT_HELD enqueue (#171)", () => {
  it("awaiting + provider-paid: receipt confirmation, never the QR invite", async () => {
    const { client, kinds } = mockClient({});
    await enqueueAwaitingPaymentNotification(client, "o-1", NOW);
    expect(kinds).toEqual(["PROVIDER_PAID_NOT_HELD"]);
  });

  it("awaiting + provider-paid + blocked: own paid variants own it", async () => {
    for (const gate of [
      { price_mismatch_at: NOW },
      { schedule_changed_at: NOW },
    ]) {
      const { client, kinds } = mockClient(gate);
      await enqueueAwaitingPaymentNotification(client, "o-1", NOW);
      expect(kinds).toEqual([]);
    }
    const fresh = mockClient({});
    await enqueueAwaitingPaymentNotification(fresh.client, "o-1", NOW, {
      paymentBlocked: true,
    });
    expect(fresh.kinds).toEqual([]);
  });

  it("HELD without PNR + provider-paid: not-held notice, not held claim", async () => {
    const noPnr = mockClient({ pnr: null });
    await enqueueHeldNotifications(noPnr.client, "o-1", NOW, {
      paymentBlocked: false,
    });
    expect(noPnr.kinds).toEqual(["PROVIDER_PAID_NOT_HELD"]);

    const withPnr = mockClient({ pnr: "ABC123" });
    await enqueueHeldNotifications(withPnr.client, "o-1", NOW, {
      paymentBlocked: false,
    });
    expect(withPnr.kinds).toEqual(["PROVIDER_PAID_HELD"]);

    // Whitespace-only PNR is no PNR.
    const blankPnr = mockClient({ pnr: "   " });
    await enqueueHeldNotifications(blankPnr.client, "o-1", NOW, {
      paymentBlocked: false,
    });
    expect(blankPnr.kinds).toEqual(["PROVIDER_PAID_NOT_HELD"]);
  });

  it("HELD without PNR + provider-paid + blocked: own paid variants own it", async () => {
    const fresh = mockClient({});
    await enqueueHeldNotifications(fresh.client, "o-1", NOW, {
      paymentBlocked: true,
    });
    expect(fresh.kinds).toEqual([]);
    for (const gate of [
      { price_mismatch_at: NOW },
      { schedule_changed_at: NOW },
    ]) {
      const stored = mockClient(gate);
      await enqueueHeldNotifications(stored.client, "o-1", NOW, {
        paymentBlocked: false,
      });
      expect(stored.kinds).toEqual([]);
    }
    // With a PNR the held confirmation still goes out when blocked.
    const withPnr = mockClient({ pnr: "ABC123" });
    await enqueueHeldNotifications(withPnr.client, "o-1", NOW, {
      paymentBlocked: true,
    });
    expect(withPnr.kinds).toEqual(["PROVIDER_PAID_HELD"]);
  });
});

describe("PROVIDER_PAID_NOT_HELD template + send guard (#171)", () => {
  it("confirms receipt, claims no hold/PNR, forbids re-payment", () => {
    const { subject, body } = renderNotification(
      "PROVIDER_PAID_NOT_HELD", payload, brand,
    );
    expect(subject).toContain("Đã ghi nhận thanh toán");
    expect(subject).toContain("chờ hãng xác nhận giữ chỗ");
    expect(body).toContain("chưa xác nhận giữ chỗ/mã đặt chỗ");
    expect(body).toContain("KHÔNG thanh toán lại");
    expect(body).toContain("không đặt lại");
    expect(body).toContain("thủ công qua agency");
    expect(body).toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(body).toContain("Hỗ trợ Muse");
    expect(body).not.toContain("đã giữ chỗ.");
    expect(body).not.toContain("thanh toán trước");
    expect(body).not.toContain("@");
  });

  it("only sent while paid and hold still unconfirmed", () => {
    const guard = (
      status: string,
      paid: string | null,
      pnr: string | null = null,
      schedule: Date | null = null,
      mismatch: Date | null = null,
    ) => skipReason(
      "PROVIDER_PAID_NOT_HELD", status, null, NOW, schedule, mismatch,
      undefined, paid, null, null, null, pnr,
    );
    expect(guard("AWAITING_PAYMENT", "PAID")).toBeNull();
    expect(guard("HELD", "SUCCESS")).toBeNull();
    expect(guard("HELD", "PAID", "ABC123")).toMatch(/PROVIDER_PAID_HELD owns/);
    expect(guard("AWAITING_PAYMENT", "PENDING_PAYMENT"))
      .toMatch(/no longer recorded as paid/);
    expect(guard("AWAITING_PAYMENT", "PAID", null, NOW))
      .toMatch(/schedule changed/);
    expect(guard("AWAITING_PAYMENT", "PAID", null, null, NOW))
      .toMatch(/price mismatch/);
    for (const status of ["REJECTED", "PARTIAL", "EXPIRED", "TICKETED"]) {
      expect(guard(status, "PAID"), status).toMatch(/not awaiting/);
    }
  });
});

describe("enqueueDueReminders provider-paid-not-held backfill (#171)", () => {
  it("backfills paid awaiting / HELD-no-PNR, excluding blocked in SQL", async () => {
    const kinds: string[] = [];
    const sql: string[] = [];
    const client = {
      query: async (text: string, params?: unknown[]) => {
        sql.push(text);
        if (text.includes("':PROVIDER_PAID_NOT_HELD'")) {
          return { rows: [{ id: "o-paid-awaiting" }], rowCount: 1 };
        }
        if (text.includes("SELECT order_code")) {
          return {
            rows: [{
              order_code: "OTA123456",
              contact: { email: "enc:v1:test" },
              offer: { origin: "HAN", destination: "SGN", departureAt: payload.departureAt },
              total_price_vnd: payload.totalPriceVnd,
              hold_until: null,
              pay_by: null,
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
    expect(await enqueueDueReminders(db, NOW)).toBe(1);
    expect(kinds).toEqual(["PROVIDER_PAID_NOT_HELD"]);
    const backfillSql = sql.find((s) => s.includes("':PROVIDER_PAID_NOT_HELD'")) ?? "";
    expect(backfillSql).toContain("'PAID', 'SUCCESS', 'COMPLETED', 'DONE'");
    expect(backfillSql).toContain("status = 'AWAITING_PAYMENT'");
    expect(backfillSql).toContain("pnr IS NULL OR btrim(pnr) = ''");
    expect(backfillSql).toContain("price_mismatch_at IS NULL");
    expect(backfillSql).toContain("schedule_changed_at IS NULL");
    expect(backfillSql).toContain("LIMIT 20");
  });
});
