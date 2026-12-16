import { describe, expect, it } from "vitest";
import type { Db, DbClient } from "../src/hold.js";
import {
  AWAITING_PAYMENT_QR_BACKFILL_MAX_AGE_MS,
  enqueueAwaitingPaymentNotification,
  hasValidProviderQrInstructions,
  enqueueDueReminders,
  isAwaitingQrDeadlinePassed,
  isAwaitingQrNoticeFresh,
  renderNotification,
  skipReason,
} from "../src/notify.js";

/**
 * #171: entering AWAITING_PAYMENT (Airdata draft, QR waiting, no
 * PNR/hold yet) queues one customer notice pointing back to the OTP
 * order lookup where the QR lives — previously no notice at all, so
 * closing the page lost the trail. The QR/bank details never enter
 * the email; provider-paid or payment-blocked orders are never
 * invited to pay, at enqueue time or at send time.
 */

const NOW = new Date("2026-12-16T03:55:00+07:00");
const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const payload = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
};

const VALID_QR = {
  qrCodeUrl: "https://qr.example.test/code.png",
  bankCode: "VCB",
  bankAccountNo: "0011002233",
  bankAccountName: "AGENCY",
  paymentCode: "PAY123",
  paymentAmountVnd: 920_181,
};

interface OrderRow {
  status: string;
  provider_payment_status: string | null;
  price_mismatch_at: Date | null;
  schedule_changed_at: Date | null;
  provider_payment_instructions: unknown;
  created_at: Date | string | null;
  pay_by: Date | string | null;
  hold_until: Date | string | null;
}

/** Mock client: helper gate row + enqueueNotification order row. */
function mockClient(row: Partial<OrderRow>) {
  const kinds: string[] = [];
  const payloads: Record<string, unknown>[] = [];
  const gate: OrderRow = {
    status: "AWAITING_PAYMENT",
    provider_payment_status: "PENDING_PAYMENT",
    price_mismatch_at: null,
    schedule_changed_at: null,
    provider_payment_instructions: VALID_QR,
    created_at: new Date(NOW.getTime() - 60 * 60 * 1000),
    pay_by: null,
    hold_until: null,
    ...row,
  };
  const client = {
    query: async (text: string, params?: unknown[]) => {
      if (text.includes("SELECT status, provider_payment_status")) {
        return { rows: [gate], rowCount: 1 };
      }
      if (text.includes("SELECT order_code")) {
        return {
          rows: [{
            order_code: "OTA123456",
            contact: { email: "enc:v1:test" },
            offer: { origin: "HAN", destination: "SGN", departureAt: payload.departureAt },
            total_price_vnd: payload.totalPriceVnd,
            hold_until: gate.hold_until,
            pay_by: gate.pay_by,
            provider_payment_status: gate.provider_payment_status,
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

describe("enqueueAwaitingPaymentNotification (#171)", () => {
  it("awaiting + unpaid + unblocked: queues the QR notice once", async () => {
    const { client, kinds } = mockClient({});
    await enqueueAwaitingPaymentNotification(client, "o-1", NOW);
    expect(kinds).toEqual(["AWAITING_PAYMENT_QR"]);
  });

  it("provider-paid: never invites another QR payment, confirms receipt instead", async () => {
    for (const s of ["PAID", " success ", "COMPLETED", "DONE"]) {
      const { client, kinds } = mockClient({ provider_payment_status: s });
      await enqueueAwaitingPaymentNotification(client, "o-1", NOW);
      expect(kinds, s).toEqual(["PROVIDER_PAID_NOT_HELD"]);
    }
  });

  it("payment-blocked (fresh delta, stored mismatch, schedule change): nothing", async () => {
    const fresh = mockClient({});
    await enqueueAwaitingPaymentNotification(fresh.client, "o-1", NOW, {
      paymentBlocked: true,
    });
    expect(fresh.kinds).toEqual([]);

    const mismatch = mockClient({ price_mismatch_at: NOW });
    await enqueueAwaitingPaymentNotification(mismatch.client, "o-1", NOW);
    expect(mismatch.kinds).toEqual([]);

    const schedule = mockClient({ schedule_changed_at: NOW });
    await enqueueAwaitingPaymentNotification(schedule.client, "o-1", NOW);
    expect(schedule.kinds).toEqual([]);
  });

  it("not awaiting payment: nothing", async () => {
    for (const status of ["HELD", "REJECTED", "EXPIRED", "UNKNOWN"]) {
      const { client, kinds } = mockClient({ status });
      await enqueueAwaitingPaymentNotification(client, "o-1", NOW);
      expect(kinds, status).toEqual([]);
    }
  });

  it("no valid QR stored: nothing queued, dedupe not burned", async () => {
    const bad: unknown[] = [
      null, undefined, "qr", [], {},
      { ...VALID_QR, qrCodeUrl: "http://qr.example.test/code.png" },
      { ...VALID_QR, qrCodeUrl: "https://user:pass@qr.example.test/code.png" },
      { ...VALID_QR, qrCodeUrl: "" },
      { ...VALID_QR, paymentAmountVnd: 0 },
      { ...VALID_QR, paymentAmountVnd: -1 },
      // #171: sub-đồng rounds to 0 — no notice pointing at a 0đ QR.
      { ...VALID_QR, paymentAmountVnd: 0.4 },
      { ...VALID_QR, paymentAmountVnd: 1e20 },
      { ...VALID_QR, paymentAmountVnd: Number.NaN },
      { ...VALID_QR, paymentAmountVnd: "920181" },
    ];
    for (const instructions of bad) {
      const { client, kinds } = mockClient({
        provider_payment_instructions: instructions,
      });
      expect(
        await enqueueAwaitingPaymentNotification(client, "o-1", NOW),
      ).toBe(false);
      expect(kinds).toEqual([]);
      expect(hasValidProviderQrInstructions(instructions)).toBe(false);
    }
    expect(hasValidProviderQrInstructions(VALID_QR)).toBe(true);
  });

  it("order older than the 48h window: nothing queued, dedupe not burned", async () => {
    const justInside = new Date(
      NOW.getTime() - AWAITING_PAYMENT_QR_BACKFILL_MAX_AGE_MS);
    const justOutside = new Date(justInside.getTime() - 1);
    const fresh = mockClient({ created_at: justInside });
    expect(await enqueueAwaitingPaymentNotification(fresh.client, "o-1", NOW))
      .toBe(true);
    expect(fresh.kinds).toEqual(["AWAITING_PAYMENT_QR"]);

    for (const created_at of [justOutside, null, "not-a-date"]) {
      const stale = mockClient({ created_at });
      expect(
        await enqueueAwaitingPaymentNotification(stale.client, "o-1", NOW),
      ).toBe(false);
      expect(stale.kinds).toEqual([]);
      expect(isAwaitingQrNoticeFresh(created_at, NOW)).toBe(false);
    }
    expect(isAwaitingQrNoticeFresh(justInside, NOW)).toBe(true);
    // ISO string from pg is accepted the same as a Date.
    expect(isAwaitingQrNoticeFresh(justInside.toISOString(), NOW)).toBe(true);
  });

  it("provider deadline passed (pay_by first): nothing queued, dedupe not burned", async () => {
    const past = new Date(NOW.getTime() - 60 * 1000);
    const future = new Date(NOW.getTime() + 60 * 60 * 1000);
    // pay_by passed wins over a future hold_until (lookup-page rule).
    for (const row of [
      { pay_by: past, hold_until: future },
      { pay_by: NOW, hold_until: null },
      { pay_by: null, hold_until: past },
    ]) {
      const m = mockClient(row);
      expect(await enqueueAwaitingPaymentNotification(m.client, "o-1", NOW))
        .toBe(false);
      expect(m.kinds).toEqual([]);
    }
    expect(isAwaitingQrDeadlinePassed(past, future, NOW)).toBe(true);
    expect(isAwaitingQrDeadlinePassed(null, past, NOW)).toBe(true);
    // No deadline recorded / unparseable: not passed, never invented.
    expect(isAwaitingQrDeadlinePassed(null, null, NOW)).toBe(false);
    expect(isAwaitingQrDeadlinePassed("not-a-date", past, NOW)).toBe(false);
    // Deadline still ahead: queued, and the email payload carries
    // pay_by (not hold_until) as the provider deadline.
    const ok = mockClient({ pay_by: future, hold_until: past });
    expect(await enqueueAwaitingPaymentNotification(ok.client, "o-1", NOW))
      .toBe(true);
    expect(ok.payloads[0].holdUntil).toBe(future.toISOString());
  });
});

describe("AWAITING_PAYMENT_QR template + send guard (#171)", () => {
  it("points to the OTP lookup, warns QR amount may differ, no payment details", () => {
    const { subject, body } = renderNotification("AWAITING_PAYMENT_QR", payload, brand);
    expect(subject).toContain("đang chờ thanh toán QR");
    expect(subject).toContain("OTA•••56");
    expect(body).toContain("chưa được giữ chỗ");
    expect(body).toContain("xác thực OTP");
    expect(body).toContain("Chỉ quét mã QR hiển thị tại đó");
    expect(body).toContain("không chuyển khoản theo thông tin từ nguồn khác");
    expect(body).toContain("Số tiền trên mã QR có thể khác tổng tiền của đơn");
    expect(body).toContain("không tự cộng thêm");
    expect(body).toContain("KHÔNG thanh toán lại");
    expect(body).toContain("Hỗ trợ Muse");
    // No QR image/link, bank account or transfer content in the email,
    // and no invented deadline when the provider gave none.
    expect(body).not.toMatch(/https?:|qrCodeUrl|số tài khoản|Hạn thanh toán/);
    expect(body).not.toContain("@");
  });

  it("shows the provider deadline only when one is recorded", () => {
    const { body } = renderNotification(
      "AWAITING_PAYMENT_QR",
      { ...payload, holdUntil: "2026-12-16T05:55:00+07:00" },
      brand,
    );
    expect(body).toContain("Hạn thanh toán theo hãng:");
  });

  it("only sent while awaiting, unpaid, unblocked, deadline ahead", () => {
    const future = new Date(NOW.getTime() + 60 * 60 * 1000);
    const past = new Date(NOW.getTime() - 60 * 1000);
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", null, NOW, null, null, undefined, "PENDING_PAYMENT", VALID_QR, NOW))
      .toBeNull();
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", future, NOW, null, null, undefined, null, VALID_QR, NOW))
      .toBeNull();
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", null, NOW, null, null, undefined, "PAID"))
      .toMatch(/already paid/);
    expect(skipReason("AWAITING_PAYMENT_QR", "HELD", null, NOW, null, null, undefined, null))
      .toMatch(/HELD/);
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", past, NOW, null, null, undefined, null))
      .toMatch(/deadline passed/);
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", null, NOW, NOW, null, undefined, null))
      .toMatch(/schedule changed/);
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", null, NOW, null, NOW, undefined, null))
      .toMatch(/price mismatch/);
    // QR removed/invalid after queueing: never point at a missing QR.
    for (const instructions of [null, {}, { ...VALID_QR, paymentAmountVnd: 0 }]) {
      expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", null, NOW, null, null, undefined, "PENDING_PAYMENT", instructions, NOW))
        .toMatch(/no valid provider QR/);
    }
    // Order aged past the 48h window while the row waited (or its
    // age is unknowable): never invite payment on a possibly dead QR.
    const aged = new Date(
      NOW.getTime() - AWAITING_PAYMENT_QR_BACKFILL_MAX_AGE_MS - 1);
    for (const createdAt of [aged, null]) {
      expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", null, NOW, null, null, undefined, "PENDING_PAYMENT", VALID_QR, createdAt))
        .toMatch(/notice window passed/);
    }
    const boundary = new Date(
      NOW.getTime() - AWAITING_PAYMENT_QR_BACKFILL_MAX_AGE_MS);
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", null, NOW, null, null, undefined, "PENDING_PAYMENT", VALID_QR, boundary))
      .toBeNull();
    // pay_by is the provider deadline (lookup-page precedence): once
    // it passes, a future/absent hold_until must not let the notice
    // invite payment on a QR the page already hides.
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", future, NOW, null, null, undefined, "PENDING_PAYMENT", VALID_QR, NOW, past))
      .toMatch(/deadline passed/);
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", past, NOW, null, null, undefined, "PENDING_PAYMENT", VALID_QR, NOW, future))
      .toBeNull();
  });
});

describe("enqueueDueReminders awaiting-QR backfill (#171)", () => {
  it("backfills recent awaiting orders, excluding paid/blocked in SQL", async () => {
    const kinds: string[] = [];
    const sql: string[] = [];
    const paramsSeen: unknown[][] = [];
    const client = {
      query: async (text: string, params?: unknown[]) => {
        sql.push(text);
        paramsSeen.push(params ?? []);
        if (text.includes("':AWAITING_PAYMENT_QR'")) {
          return { rows: [{ id: "o-awaiting" }], rowCount: 1 };
        }
        if (text.includes("SELECT status, provider_payment_status")) {
          return {
            rows: [{
              status: "AWAITING_PAYMENT",
              provider_payment_status: "PENDING_PAYMENT",
              price_mismatch_at: null,
              schedule_changed_at: null,
              provider_payment_instructions: VALID_QR,
              created_at: new Date(NOW.getTime() - 60 * 60 * 1000),
              pay_by: null,
              hold_until: null,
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
              provider_payment_status: "PENDING_PAYMENT",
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
    expect(kinds).toEqual(["AWAITING_PAYMENT_QR"]);
    const idx = sql.findIndex((s) => s.includes("':AWAITING_PAYMENT_QR'"));
    const backfillSql = sql[idx];
    expect(backfillSql).toContain("status = 'AWAITING_PAYMENT'");
    expect(backfillSql).toContain("NOT (regexp_replace(upper(trim(COALESCE(provider_payment_status, '')))");
    expect(backfillSql).toContain("price_mismatch_at IS NULL");
    expect(backfillSql).toContain("schedule_changed_at IS NULL");
    expect(backfillSql).toContain("created_at >= $1::timestamptz");
    expect(backfillSql).toContain("COALESCE(pay_by, hold_until) > $2::timestamptz");
    expect(paramsSeen[idx][1]).toEqual(NOW);
    expect(backfillSql).toContain("provider_payment_instructions ->> 'qrCodeUrl' LIKE 'https://%'");
    expect(backfillSql).toContain("(provider_payment_instructions ->> 'paymentAmountVnd')::numeric >= 0.5");
    expect(backfillSql).toContain("(provider_payment_instructions ->> 'paymentAmountVnd')::numeric <= 9007199254740991");
    expect(backfillSql).toContain("LIMIT 20");
    const bound = paramsSeen[idx][0] as Date;
    expect(NOW.getTime() - bound.getTime())
      .toBe(AWAITING_PAYMENT_QR_BACKFILL_MAX_AGE_MS);
  });
});
