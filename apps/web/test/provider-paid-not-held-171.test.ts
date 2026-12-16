import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  PROVIDER_PAID_NOT_HELD_NOTICE,
  awaitingPaymentDeadlineUrgentNotice,
  awaitingPaymentPanelView,
  awaitingPaymentQrCopyFields,
  awaitingPaymentRecheckLabel,
  isProviderPaid,
  isProviderPaidNotHeld,
  isProviderPaidStatus,
  lookupProviderPaid,
  paymentBlockedException,
  orderStatusGuidance,
  orderTrackingView,
} from "../src/logic.js";

/** #171: provider recorded the QR payment but the hold is not
 * confirmed (not HELD+PNR, not TICKETED). The customer page must
 * never invite a second payment: no QR/bank/copy fields, no scan
 * wording, guidance says payment recorded + do not pay/re-book. */

const now = new Date("2026-12-16T00:10:00+07:00");
const instructions = {
  qrCodeUrl: "https://example.invalid/qr.png",
  bankCode: "FAKEBANK",
  bankAccountNo: "000111222333",
  bankAccountName: "FAKE ACCOUNT NAME",
  paymentCode: "FAKEPAYCODE1",
  paymentAmountVnd: 1_890_362,
};
const awaitingPaid = {
  orderCode: "MUSE-TEST-001", orderId: "ord_test_1",
  providerBookingCode: "DRAFT-TEST",
  providerPaymentInstructions: instructions,
  providerPaymentStatus: "PAID",
  bookedTotalPriceVnd: 1_940_362, totalPriceVnd: 1_900_000,
  payBy: "2026-12-16T00:20:00+07:00",
};

describe("isProviderPaidNotHeld (#171)", () => {
  it("PAID-like without HELD+PNR is paid-not-held", () => {
    for (const status of ["AWAITING_PAYMENT", "UNKNOWN", "EXPIRED",
      "REJECTED", "PARTIAL", "SUPPORT_REVIEW"]) {
      expect(isProviderPaidNotHeld(
        { status, providerPaymentStatus: "PAID" })).toBe(true);
    }
    expect(isProviderPaidNotHeld(
      { status: "HELD", pnr: null, providerPaymentStatus: " success " }),
    ).toBe(true);
    expect(isProviderPaidNotHeld(
      { status: "HELD", pnr: "", providerPaymentStatus: "COMPLETED" }),
    ).toBe(true);
    // DONE is the Airdata Order enum's paid state — same protection.
    expect(isProviderPaidNotHeld(
      { status: "AWAITING_PAYMENT", providerPaymentStatus: " done " }),
    ).toBe(true);
    expect(isProviderPaidNotHeld(
      { status: "AWAITING_PAYMENT", providerPaymentStatus: "CONFIRMING" }),
    ).toBe(false);
  });

  it("HELD+PNR paid and TICKETED are not paid-not-held", () => {
    const held = { status: "HELD", pnr: "ABC123", providerPaymentStatus: "PAID" };
    expect(isProviderPaid(held)).toBe(true);
    expect(isProviderPaidNotHeld(held)).toBe(false);
    expect(isProviderPaidNotHeld(
      { status: "TICKETED", pnr: "ABC123", providerPaymentStatus: "PAID" }),
    ).toBe(false);
  });

  it("HELD + whitespace-only PNR paid is paid-not-held, guidance partial", () => {
    const held = { status: "HELD", pnr: "   ", providerPaymentStatus: "PAID" };
    expect(isProviderPaid(held)).toBe(false);
    expect(isProviderPaidNotHeld(held)).toBe(true);
    const tracking = orderTrackingView({
      status: "HELD", holdCode: "FAKEHOLD", pnr: "   ",
      bookedTotalPriceVnd: 1_900_000, providerPaymentStatus: "PAID",
    });
    expect(tracking.category).toBe("partial");
    expect(tracking.missingConfirmation).toContain("mã đặt chỗ (PNR)");
    expect(tracking.showPayment).toBeFalsy();
    const g = orderStatusGuidance({
      status: "HELD", holdCode: "FAKEHOLD", pnr: "   ",
      bookedTotalPriceVnd: 1_900_000, providerPaymentStatus: "PAID",
    });
    expect(g.nextStep).toBe(PROVIDER_PAID_NOT_HELD_NOTICE);
    expect(g.mayPay).toBe(false);
    expect(g.doNotRebook).toBe(true);
  });

  it("unpaid / unknown provider statuses are not paid", () => {
    for (const s of ["PAID_FULL", "Paid Full", "FULLY-PAID",
      "SUCCESSFUL", "PAYMENT_SUCCESS", "Payment Successful",
      "COMPLETE", "PAID  FULL", "PAID - FULL", "PAID__FULL",
      "PAYMENT_PAID", "Payment Completed", "PAYMENT-DONE",
      "PAID_IN_FULL", "Paid in Full", "PAYMENT_IN_FULL",
      "SETTLED", "Payment Settled", "FULLY-SETTLED"]) {
      expect(isProviderPaidStatus(s)).toBe(true);
    }
    for (const s of [null, undefined, "", "PENDING", "UNPAID",
      "PAID_PARTIAL", "FAILED", "UNSETTLED",
      "SETTLEMENT_PENDING", "PARTIALLY_SETTLED"]) {
      expect(isProviderPaidStatus(s)).toBe(false);
      expect(isProviderPaidNotHeld(
        { status: "AWAITING_PAYMENT", providerPaymentStatus: s })).toBe(false);
    }
  });
});

describe("awaitingPaymentPanelView provider-paid (#171)", () => {
  it("suppresses QR, bank details, copy fields and remainder", () => {
    const v = awaitingPaymentPanelView(awaitingPaid, now);
    expect(v.providerPaid).toBe(true);
    expect(v.qrCodeUrl).toBeNull();
    expect(v.bankCode).toBeNull();
    expect(v.bankAccountNo).toBeNull();
    expect(v.bankAccountName).toBeNull();
    expect(v.paymentCode).toBeNull();
    expect(v.qrAmountVnd).toBeNull();
    expect(v.amountOutsideQrVnd).toBeNull();
    expect(awaitingPaymentQrCopyFields(v)).toEqual([]);
    // Order facts the customer still needs stay visible.
    expect(v.amountVnd).toBe(1_940_362);
    expect(v.orderCode).toBe("MUSE-TEST-001");
  });

  it("no urgent-pay notice and neutral re-check label when paid", () => {
    const v = awaitingPaymentPanelView(awaitingPaid, now);
    expect(awaitingPaymentDeadlineUrgentNotice(v, now)).toBeNull();
    expect(awaitingPaymentRecheckLabel(v))
      .toBe("Kiểm tra lại trạng thái với hãng");
  });

  it("unpaid awaiting order still shows the validated QR", () => {
    const v = awaitingPaymentPanelView(
      { ...awaitingPaid, providerPaymentStatus: "PENDING" }, now);
    expect(v.providerPaid).toBe(false);
    expect(v.qrCodeUrl).toBe("https://example.invalid/qr.png");
    expect(v.qrAmountVnd).toBe(1_890_362);
  });
});

describe("orderStatusGuidance provider-paid-not-held (#171)", () => {
  it("outranks stale awaiting wording and API nextStep", () => {
    const g = orderStatusGuidance({
      status: "AWAITING_PAYMENT", providerPaymentStatus: "PAID",
      nextStep: "Vui lòng quét mã QR để thanh toán.",
    });
    expect(g.label).toContain("Đã ghi nhận thanh toán");
    expect(g.nextStep).toBe(PROVIDER_PAID_NOT_HELD_NOTICE);
    expect(g.nextStep).toContain("KHÔNG thanh toán lại");
    expect(g.nextStep).not.toContain("quét mã QR để thanh toán");
    expect(g.doNotRebook).toBe(true);
    expect(g.mayPay).toBe(false);
  });

  it("notice promises no refund amount/timeline, manual agency only", () => {
    expect(PROVIDER_PAID_NOT_HELD_NOTICE).toContain("thủ công qua agency");
    expect(PROVIDER_PAID_NOT_HELD_NOTICE)
      .toContain("không cam kết trước số tiền/thời gian hoàn");
  });
});

describe("App awaiting banner provider-paid (#171)", () => {
  it("renders paid heading/notice and hides deadline row when paid", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("awaitingPanel.providerPaid");
    expect(app).toContain("PROVIDER_PAID_NOT_HELD_NOTICE");
    expect(app).toContain("!awaitingPanel.providerPaid && (");
  });

  it("never renders the raw API nextStep under the paid notice", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    // The API nextStep for AWAITING_PAYMENT still says "awaiting
    // payment" even when the provider recorded the money; the
    // awaiting banner must suppress it when providerPaid.
    expect(app).toContain(
      "!awaitingPanel.providerPaid && order.nextStep");
  });
});

describe("App status banners provider-paid-not-held (#171)", () => {
  it("no banner claims unpaid when provider recorded payment", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    // Each banner that hard-codes an unpaid claim must gate it behind
    // isProviderPaidNotHeld(order): a paid-then-cancelled/expired/
    // support-review order must never read "chưa thanh toán".
    const blocks: Array<[string, string]> = [
      ['order.status === "SUPPORT_REVIEW"', 'order.status === "EXPIRED"'],
      ['order.status === "EXPIRED"', 'order.status === "UNKNOWN"'],
      ['order.status === "UNKNOWN"', 'tracking.category === "processing"'],
      ['tracking.category === "processing"', 'tracking.category === "not-sent"'],
      ['tracking.category === "not-sent"', 'tracking.category === "failed"'],
      ['tracking.category === "failed"', 'tracking.category === "awaiting-payment"'],
    ];
    for (const [start, end] of blocks) {
      const block = app.slice(app.indexOf(start), app.indexOf(end));
      expect(block, start).toContain("isProviderPaidNotHeld(order)");
      expect(block, start).toContain("không thanh toán lại");
    }
    // The unpaid claims survive only as the unpaid branch.
    expect(app).toContain(
      '"Chưa có khoản thanh toán nào phát sinh cho đơn này và chưa có vé."');
  });

  it("fallback unknown-status banner also gates the unpaid claim", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    const start = app.indexOf('tracking.category === "unknown"');
    const block = app.slice(start, app.indexOf("</div>", start));
    expect(block).toContain("isProviderPaidNotHeld(order)");
    expect(block).toContain("không thanh toán lại");
    expect(block).toContain(
      "!isProviderPaidNotHeld(order) && order.nextStep");
  });
});

describe("lookup view provider-paid (#171)", () => {
  it("any PAID-like provider status counts, unpaid does not", () => {
    for (const s of ["PAID", " done ", "FULLY_SETTLED", "Payment Successful"]) {
      expect(lookupProviderPaid({ providerPaymentStatus: s })).toBe(true);
    }
    for (const s of [null, undefined, "", "PENDING", "CONFIRMING", "UNPAID"]) {
      expect(lookupProviderPaid({ providerPaymentStatus: s })).toBe(false);
    }
  });

  it("lookup deadline row and gateway box gate on lookupProviderPaid", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    // Deadline row: paid branch first, so a paid HELD order with the
    // payBy masked by the API never reads "chưa thanh toán".
    const rowStart = app.indexOf("lookupProviderPaid(order) ? (");
    expect(rowStart).toBeGreaterThan(-1);
    const row = app.slice(rowStart, app.indexOf("Liên hệ</dt>", rowStart));
    expect(row).toContain("không thanh toán lại");
    expect(row.indexOf("không thanh toán lại"))
      .toBeLessThan(row.indexOf("Hạn giữ / thanh toán"));
    // Gateway box: a stale OPEN session must not read
    // "Đang chờ thanh toán" once the provider recorded the money;
    // a server-recorded PAID still shows its own label/amount.
    const boxStart = app.indexOf("Thanh toán (chỉ xem)");
    const box = app.slice(boxStart, app.indexOf("ConfirmationPanel", boxStart));
    expect(box).toContain("lookupProviderPaid(order)");
    expect(box).toContain('order.paymentStatus.status !== "PAID"');
    expect(box).toContain("không thanh toán lại");
  });

  it("QA #322: HELD notice, blocked alert and footer never claim unpaid once paid", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    const lookup = app.slice(app.indexOf("function LookupScreen"));
    // HELD paid without PNR: guidance already says paid-not-held, so
    // the "chưa được thu tiền" notice must not render alongside it.
    expect(lookup).toContain(
      'order.status === "HELD" && !isProviderPaidNotHeld(order)');
    // Blocked alert: TICKETED+paid is neither isProviderPaid nor
    // paid-not-held, so the gate is lookupProviderPaid (any state).
    const alertStart = lookup.indexOf("paymentBlockedException(order)");
    const alert = lookup.slice(alertStart, lookup.indexOf("</p>", alertStart));
    expect(alert).toContain("!lookupProviderPaid(order)");
    expect(alert).toContain("vui lòng chưa thanh toán");
    // Footer must not point a paid traveller at paying on the
    // booking device.
    const footer = lookup.slice(lookup.indexOf("Tra cứu chỉ để xem đơn"));
    expect(footer).toContain("không thanh toán lại");
    expect(footer.indexOf("không thanh toán lại"))
      .toBeLessThan(footer.indexOf("thiết bị đã đặt vé"));
  });

  it("paymentBlocked alone is no exception: awaiting-QR/ticketed/paid stay clean", () => {
    // API paymentBlocked=true also for AWAITING_PAYMENT, TICKETED and
    // provider-paid; only PARTIAL/schedule/price are exceptions whose
    // surfaces may print "blocked — do not pay".
    for (const status of ["AWAITING_PAYMENT", "TICKETED", "HELD",
      "EXPIRED", "UNKNOWN", "SUPPORT_REVIEW"]) {
      expect(paymentBlockedException({ status })).toBe(false);
    }
    expect(paymentBlockedException({ status: "PARTIAL" })).toBe(true);
    expect(paymentBlockedException(
      { status: "HELD", scheduleChanged: true })).toBe(true);
    expect(paymentBlockedException(
      { status: "AWAITING_PAYMENT", priceMismatch: true })).toBe(true);
    // Lookup alert + legs panels + support flags gate on the helper,
    // never on the raw flag alone.
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app.match(/paymentBlockedException\(order\)/g)).toHaveLength(3);
    expect(app).not.toContain("order.paymentBlocked ||");
    const support = readFileSync(
      new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
    expect(support).toContain("paymentBlockedException(c)");
    expect(support).toContain("paymentBlockedException(detail)");
    expect(support).not.toContain("c.paymentBlocked ?");
    expect(support).not.toContain("detail.paymentBlocked ?");
  });
});
