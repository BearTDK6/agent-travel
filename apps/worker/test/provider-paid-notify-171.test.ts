import { describe, expect, it } from "vitest";
import type { DbClient } from "../src/hold.js";
import {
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

/** Mock client recording queued notification kinds. */
function mockClient(providerPaymentStatus: string | null) {
  const kinds: string[] = [];
  const client = {
    query: async (text: string, params?: unknown[]) => {
      if (text.includes("SELECT provider_payment_status")) {
        return { rows: [{ provider_payment_status: providerPaymentStatus }], rowCount: 1 };
      }
      if (text.includes("SELECT order_code")) {
        return {
          rows: [{
            order_code: "OTA123456",
            contact: { email: "enc:v1:test" },
            offer: { origin: "HAN", destination: "SGN", departureAt: payload.departureAt },
            total_price_vnd: payload.totalPriceVnd,
            hold_until: new Date(NOW.getTime() + 60 * 60 * 1000),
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

describe("isProviderPaidStatus (#171)", () => {
  it("PAID-like only, case/space tolerant", () => {
    for (const s of ["PAID", " success ", "Completed"]) {
      expect(isProviderPaidStatus(s)).toBe(true);
    }
    for (const s of [null, undefined, "", "PENDING_PAYMENT", "UNPAID", "PAID_PARTIAL"]) {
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
