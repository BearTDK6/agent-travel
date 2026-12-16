import { describe, expect, it } from "vitest";
import type { DbClient } from "../src/hold.js";
import {
  enqueueHeldNotifications,
  enqueueNotification,
  renderNotification,
  skipReason,
} from "../src/notify.js";

/**
 * #331 (#171): gateway-recorded money gates worker email exactly
 * like provider-QR money. Pay-now notices (ORDER_HELD /
 * HOLD_EXPIRY_REMINDER / AWAITING_PAYMENT_QR) never go out once a
 * payment_transactions row is PAID/LATE_PAID/REFUNDED, and the
 * exception templates never read "not charged yet" — with wording
 * that does not claim the agency holds gateway money.
 */

const NOW = new Date("2026-12-16T14:10:00+07:00");
const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const payload = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-22T08:00:00+07:00",
  totalPriceVnd: 970_181,
  holdUntil: null,
};

describe("renderNotification recordedPayment (#331)", () => {
  it.each([
    "ORDER_REJECTED",
    "ORDER_PARTIAL",
    "SCHEDULE_CHANGED",
    "PRICE_MISMATCH",
    "ORDER_EXPIRED",
  ] as const)("%s: recorded gateway money never reads unpaid", (kind) => {
    const { body } = renderNotification(
      kind,
      { ...payload, recordedPayment: true },
      brand,
    );
    expect(body).toContain("đã được ghi nhận thanh toán");
    expect(body).toContain("KHÔNG thanh toán lại");
    expect(body).not.toContain("chưa bị thu tiền");
    expect(body).not.toContain("vui lòng chưa thanh toán");
    expect(body).not.toContain("đặt lại chuyến mới");
    // Gateway rail: never claim the agency holds the money.
    expect(body).not.toContain("qua kênh của hãng/agency");
    expect(body).not.toContain("thủ công qua agency");
  });

  it("provider-QR wording keeps the agency rail", () => {
    const { body } = renderNotification(
      "ORDER_EXPIRED",
      { ...payload, providerPaid: true },
      brand,
    );
    expect(body).toContain("qua kênh của hãng/agency");
    expect(body).toContain("thủ công qua agency");
  });

  it("unpaid wording unchanged", () => {
    const { body } = renderNotification("ORDER_REJECTED", payload, brand);
    expect(body).toContain("chưa bị thu tiền");
  });
});

describe("skipReason recordedPayment (#331)", () => {
  const future = new Date(NOW.getTime() + 60 * 60 * 1000);
  it("pay-now kinds skip once gateway money is recorded", () => {
    expect(skipReason("ORDER_HELD", "HELD", future, NOW,
      null, null, undefined, null, null, null, null, undefined, true))
      .toContain("gateway payment already recorded");
    expect(skipReason("HOLD_EXPIRY_REMINDER", "HELD", future, NOW,
      null, null, undefined, null, null, null, null, undefined, true))
      .toContain("gateway payment already recorded");
    expect(skipReason("AWAITING_PAYMENT_QR", "AWAITING_PAYMENT", future, NOW,
      null, null, undefined, null,
      { qrCodeUrl: "https://example.com/qr.png", paymentAmountVnd: 970_181 },
      NOW, future, undefined, true))
      .toContain("gateway payment already recorded");
  });

  it("unpaid pay-now kinds still send; exception kinds unaffected", () => {
    expect(skipReason("ORDER_HELD", "HELD", future, NOW)).toBeNull();
    expect(skipReason("HOLD_EXPIRY_REMINDER", "HELD", future, NOW)).toBeNull();
    expect(skipReason("ORDER_EXPIRED", "EXPIRED", null, NOW,
      null, null, undefined, null, null, null, null, undefined, true))
      .toBeNull();
  });
});

/** Mock client: order row carries recorded_payment, captures inserts. */
function mockClient(recorded: boolean) {
  const kinds: string[] = [];
  const payloads: Array<Record<string, unknown>> = [];
  const client = {
    query: async (text: string, params?: unknown[]) => {
      if (text.includes("SELECT provider_payment_status, pnr")) {
        return {
          rows: [{
            provider_payment_status: null,
            pnr: "ABC123",
            price_mismatch_at: null,
            schedule_changed_at: null,
            recorded_payment: recorded,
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
            hold_until: new Date(NOW.getTime() + 60 * 60 * 1000),
            pay_by: null,
            provider_payment_status: null,
            recorded_payment: recorded,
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

describe("enqueue gates (#331)", () => {
  it("gateway-paid HELD: no ORDER_HELD / reminder queued", async () => {
    const { client, kinds } = mockClient(true);
    await enqueueHeldNotifications(client, "o-1", NOW, {
      paymentBlocked: false, statusChanged: true,
    });
    expect(kinds).toEqual([]);
  });

  it("unpaid HELD: held notice + reminder as before", async () => {
    const { client, kinds } = mockClient(false);
    await enqueueHeldNotifications(client, "o-1", NOW, {
      paymentBlocked: false, statusChanged: true,
    });
    expect(kinds).toEqual(["ORDER_HELD", "HOLD_EXPIRY_REMINDER"]);
  });

  it("exception payload captures recordedPayment at enqueue", async () => {
    const { client, payloads } = mockClient(true);
    await enqueueNotification(client, "o-1", "ORDER_EXPIRED", NOW);
    expect(payloads[0].recordedPayment).toBe(true);
    expect(payloads[0].providerPaid).toBe(false);
  });
});
