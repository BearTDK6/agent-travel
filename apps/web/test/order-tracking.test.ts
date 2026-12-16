import { describe, expect, it } from "vitest";
import { orderPollDelayMs, orderTrackingView } from "../src/logic.js";

/** OTA-035: the order screen distinguishes processing / held / partial /
 *  unknown / expired / definite failure, and payment is shown ONLY for a
 *  fully confirmed hold. */

const full = { status: "HELD", holdCode: "MUSEABC123", pnr: "ABC123", bookedTotalPriceVnd: 1_040_000 };

describe("orderTrackingView (OTA-035)", () => {
  it("fully confirmed HELD shows payment and stops polling", () => {
    const v = orderTrackingView(full);
    expect(v.category).toBe("held");
    expect(v.showPayment).toBe(true);
    expect(v.shouldPoll).toBe(false);
    expect(v.missingConfirmation).toEqual([]);
  });

  it.each([
    [{ ...full, holdCode: null }, "mã giữ chỗ"],
    [{ ...full, pnr: null }, "mã đặt chỗ (PNR)"],
    [{ ...full, bookedTotalPriceVnd: null }, "tổng tiền hãng xác nhận"],
    [{ status: "HELD" }, "mã giữ chỗ"],
  ])("HELD with incomplete confirmation is partial, payment hidden: %o", (order, missing) => {
    const v = orderTrackingView(order);
    expect(v.category).toBe("partial");
    expect(v.showPayment).toBe(false);
    expect(v.shouldPoll).toBe(true);
    expect(v.doNotRebook).toBe(true);
    expect(v.missingConfirmation).toContain(missing);
  });

  it("#171 HELD provider-paid + paymentBlocked stays held and polls", () => {
    // API now reports paymentBlocked=true precisely because the
    // provider QR already collected; that must not demote the
    // order to partial or stop polling for ticketing.
    const v = orderTrackingView({
      ...full, paymentBlocked: true, providerPaymentStatus: "PAID",
    });
    expect(v).toMatchObject({
      category: "held", showPayment: false, shouldPoll: true,
      doNotRebook: true,
    });
  });

  it("#171 QA #319 HELD provider-paid without PNR + paymentBlocked still polls", () => {
    // paymentBlocked=true now also fires for paid-not-held; the page
    // must keep polling for the PNR and list it as missing instead
    // of reading "check again before paying" with polling stopped.
    const v = orderTrackingView({
      ...full, pnr: null, paymentBlocked: true,
      providerPaymentStatus: "DONE",
    });
    expect(v).toMatchObject({
      category: "partial", showPayment: false, shouldPoll: true,
      doNotRebook: true,
    });
    expect(v.missingConfirmation).toContain("mã đặt chỗ (PNR)");
    // A genuine schedule/price block still owns the order, no poll.
    expect(orderTrackingView({
      ...full, pnr: null, paymentBlocked: true, scheduleChanged: true,
      providerPaymentStatus: "DONE",
    })).toMatchObject({ category: "partial", shouldPoll: false });
  });

  it("UNKNOWN hides payment, keeps polling, forbids re-booking", () => {
    const v = orderTrackingView({ status: "UNKNOWN" });
    expect(v).toMatchObject({ category: "unknown", showPayment: false, shouldPoll: true, doNotRebook: true });
  });

  it("SUPPORT_REVIEW is unknown without auto-poll, payment hidden", () => {
    const v = orderTrackingView({ status: "SUPPORT_REVIEW" });
    expect(v).toMatchObject({ category: "unknown", showPayment: false, shouldPoll: false, doNotRebook: true });
  });

  it("PENDING is processing; DRAFT is not-sent; neither shows payment", () => {
    expect(orderTrackingView({ status: "PENDING" }))
      .toMatchObject({ category: "processing", showPayment: false, shouldPoll: true, doNotRebook: true });
    expect(orderTrackingView({ status: "DRAFT" }))
      .toMatchObject({ category: "not-sent", showPayment: false, shouldPoll: false });
  });

  it("EXPIRED and REJECTED are terminal, payment hidden, no polling", () => {
    expect(orderTrackingView({ status: "EXPIRED" }))
      .toMatchObject({ category: "expired", showPayment: false, shouldPoll: false });
    expect(orderTrackingView({ status: "REJECTED" }))
      .toMatchObject({ category: "failed", showPayment: false, shouldPoll: false });
  });

  it("TICKETED (OTA-056) is terminal: no payment, no polling, no re-booking", () => {
    expect(orderTrackingView({ status: "TICKETED" }))
      .toMatchObject({ category: "ticketed", showPayment: false, shouldPoll: false, doNotRebook: true });
  });

  it("AWAITING_PAYMENT (#171) polls for the post-QR PNR, payment hidden", () => {
    expect(orderTrackingView({ status: "AWAITING_PAYMENT" }))
      .toMatchObject({ category: "awaiting-payment", showPayment: false, shouldPoll: true, doNotRebook: true });
  });

  it("an unrecognised status is treated as unknown, never payable", () => {
    const v = orderTrackingView({ status: "SOMETHING_NEW", holdCode: "X", pnr: "Y", bookedTotalPriceVnd: 1 });
    expect(v).toMatchObject({ category: "unknown", showPayment: false, shouldPoll: true, doNotRebook: true });
  });

  it("poll backoff grows and caps at 15s", () => {
    expect(orderPollDelayMs(0)).toBe(1500);
    expect(orderPollDelayMs(1)).toBe(3000);
    expect(orderPollDelayMs(2)).toBe(6000);
    expect(orderPollDelayMs(10)).toBe(15_000);
  });
});
