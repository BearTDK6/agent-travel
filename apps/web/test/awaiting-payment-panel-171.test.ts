import { describe, expect, it } from "vitest";
import {
  AWAITING_PAYMENT_QR_NOTICE, awaitingPaymentPanelView,
} from "../src/logic.js";

/** #171: AWAITING_PAYMENT QR panel shows only server-reported facts —
 *  amount, order codes, provider deadline — and never invents a QR
 *  payload or a payment deadline of its own. */

const now = new Date("2026-12-16T00:10:00+07:00");
const draft = {
  orderCode: "MUSE-TEST-001", orderId: "ord_test_1",
  providerBookingCode: "DRAFT-TEST",
  bookedTotalPriceVnd: 1_940_362, totalPriceVnd: 1_900_000,
};

describe("awaitingPaymentPanelView (#171)", () => {
  it("prefers the provider-confirmed total and shows both codes", () => {
    const v = awaitingPaymentPanelView(draft, now);
    expect(v.amountVnd).toBe(1_940_362);
    expect(v.orderCode).toBe("MUSE-TEST-001");
    expect(v.providerBookingCode).toBe("DRAFT-TEST");
  });

  it("falls back to the local total, then to null amount", () => {
    expect(awaitingPaymentPanelView(
      { ...draft, bookedTotalPriceVnd: null }, now).amountVnd).toBe(1_900_000);
    expect(awaitingPaymentPanelView(
      { orderId: "ord_test_1" }, now).amountVnd).toBeNull();
  });

  it("no provider deadline stays 'none' — never invented", () => {
    const v = awaitingPaymentPanelView(draft, now);
    expect(v.deadlineIso).toBeNull();
    expect(v.deadlineState).toBe("none");
    expect(awaitingPaymentPanelView(
      { ...draft, payBy: "not-a-date", holdUntil: null }, now,
    ).deadlineState).toBe("none");
  });

  it("future payBy is pending, past payBy is passed", () => {
    const future = awaitingPaymentPanelView(
      { ...draft, payBy: "2026-12-16T01:10:00+07:00" }, now);
    expect(future.deadlineState).toBe("pending");
    expect(future.deadlineIso).toBe("2026-12-16T01:10:00+07:00");
    expect(awaitingPaymentPanelView(
      { ...draft, payBy: "2026-12-15T23:10:00+07:00" }, now,
    ).deadlineState).toBe("passed");
  });

  it("holdUntil is the fallback deadline; blank codes become null", () => {
    const v = awaitingPaymentPanelView(
      { orderId: "ord_test_1", providerBookingCode: "  ",
        holdUntil: "2026-12-16T02:10:00+07:00" }, now);
    expect(v.deadlineState).toBe("pending");
    expect(v.orderCode).toBe("ord_test_1");
    expect(v.providerBookingCode).toBeNull();
  });

  it("QR notice says no QR is shown here and warns off other sources", () => {
    expect(AWAITING_PAYMENT_QR_NOTICE).toContain("chưa được hiển thị");
    expect(AWAITING_PAYMENT_QR_NOTICE).toContain("kênh chính thức");
    expect(AWAITING_PAYMENT_QR_NOTICE).toContain("nguồn khác");
  });
});
