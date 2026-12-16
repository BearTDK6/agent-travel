import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  AWAITING_PAYMENT_QR_IMAGE_ERROR_NOTICE, AWAITING_PAYMENT_QR_NOTICE,
  AWAITING_PAYMENT_QR_REMAINDER_NOTICE, AWAITING_PAYMENT_QR_SCAN_NOTICE,
  awaitingPaymentDeadlinePending, awaitingPaymentDeadlineRemainingLabel,
  awaitingPaymentDeadlineUrgentNotice,
  awaitingPaymentPanelView,
  awaitingPaymentRecheckLabel,
  awaitingPaymentQrCopyFields,
  awaitingPaymentQrCopyNotice,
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
const instructions = {
  qrCodeUrl: "https://example.invalid/qr.png",
  bankCode: "FAKEBANK",
  bankAccountNo: "000111222333",
  bankAccountName: "FAKE ACCOUNT NAME",
  paymentCode: "FAKEPAYCODE1",
  paymentAmountVnd: 1_890_362,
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

  it("provider QR instructions pass through validated", () => {
    const v = awaitingPaymentPanelView(
      { ...draft, providerPaymentInstructions: instructions }, now);
    expect(v.qrCodeUrl).toBe("https://example.invalid/qr.png");
    expect(v.bankCode).toBe("FAKEBANK");
    expect(v.bankAccountNo).toBe("000111222333");
    expect(v.bankAccountName).toBe("FAKE ACCOUNT NAME");
    expect(v.paymentCode).toBe("FAKEPAYCODE1");
    // QR amount is the provider fare amount, not the order total.
    expect(v.qrAmountVnd).toBe(1_890_362);
    expect(v.amountVnd).toBe(1_940_362);
  });

  it("no/invalid instructions -> no QR fields at all", () => {
    const none = awaitingPaymentPanelView(draft, now);
    expect(none.qrCodeUrl).toBeNull();
    expect(none.qrAmountVnd).toBeNull();
    expect(none.paymentCode).toBeNull();
    for (const bad of [
      { ...instructions, qrCodeUrl: "http://example.invalid/qr.png" },
      { ...instructions, qrCodeUrl: "javascript:alert(1)" },
      { ...instructions, qrCodeUrl: "https://user:pass@example.invalid/qr.png" },
      { ...instructions, paymentAmountVnd: 0 },
      { ...instructions, paymentAmountVnd: -1 },
      // #171: sub-đồng rounds to 0 — never a QR labelled 0đ.
      { ...instructions, paymentAmountVnd: 0.4 },
      { ...instructions, paymentAmountVnd: 1e20 },
    ]) {
      const v = awaitingPaymentPanelView(
        { ...draft, providerPaymentInstructions: bad }, now);
      expect(v.qrCodeUrl).toBeNull();
      expect(v.bankCode).toBeNull();
      expect(v.bankAccountNo).toBeNull();
      expect(v.paymentCode).toBeNull();
      expect(v.qrAmountVnd).toBeNull();
    }
  });

  it("scan notice: only this QR, verify amount + transfer content", () => {
    expect(AWAITING_PAYMENT_QR_SCAN_NOTICE).toContain("Chỉ quét mã QR");
    expect(AWAITING_PAYMENT_QR_SCAN_NOTICE).toContain("số tiền cần chuyển khoản");
    expect(AWAITING_PAYMENT_QR_SCAN_NOTICE).toContain("nội dung chuyển khoản");
    expect(AWAITING_PAYMENT_QR_SCAN_NOTICE).toContain("nguồn khác");
    // Never claims the QR amount includes the service fee.
    expect(AWAITING_PAYMENT_QR_SCAN_NOTICE).not.toContain("phí dịch vụ");
  });

  it("remainder outside QR = total - QR amount, only when positive", () => {
    const v = awaitingPaymentPanelView(
      { ...draft, providerPaymentInstructions: instructions }, now);
    expect(v.amountOutsideQrVnd).toBe(50_000);
    // Equal or QR higher: no remainder is invented.
    expect(awaitingPaymentPanelView(
      { ...draft, bookedTotalPriceVnd: 1_890_362,
        providerPaymentInstructions: instructions }, now,
    ).amountOutsideQrVnd).toBeNull();
    expect(awaitingPaymentPanelView(
      { ...draft, bookedTotalPriceVnd: 1_800_000,
        providerPaymentInstructions: instructions }, now,
    ).amountOutsideQrVnd).toBeNull();
    // Unknown total or no valid QR: null.
    expect(awaitingPaymentPanelView(
      { orderId: "ord_test_1", providerPaymentInstructions: instructions },
      now).amountOutsideQrVnd).toBeNull();
    expect(awaitingPaymentPanelView(draft, now).amountOutsideQrVnd).toBeNull();
    expect(awaitingPaymentPanelView(
      { ...draft, providerPaymentInstructions:
        { ...instructions, paymentAmountVnd: 0 } }, now,
    ).amountOutsideQrVnd).toBeNull();
  });

  it("remainder notice: not in this QR, do not top up the transfer", () => {
    expect(AWAITING_PAYMENT_QR_REMAINDER_NOTICE)
      .toContain("chưa gồm trong mã QR");
    expect(AWAITING_PAYMENT_QR_REMAINDER_NOTICE)
      .toContain("không tự cộng thêm");
    expect(AWAITING_PAYMENT_QR_REMAINDER_NOTICE).toContain("Hỗ trợ");
  });

  it("QR image error notice: reload/support, never another QR source", () => {
    expect(AWAITING_PAYMENT_QR_IMAGE_ERROR_NOTICE)
      .toContain("chưa tải được");
    expect(AWAITING_PAYMENT_QR_IMAGE_ERROR_NOTICE)
      .toContain("tải lại trang");
    expect(AWAITING_PAYMENT_QR_IMAGE_ERROR_NOTICE).toContain("mã đơn");
    expect(AWAITING_PAYMENT_QR_IMAGE_ERROR_NOTICE)
      .toContain("nguồn khác");
  });

  it("App hides a failed QR image and retries a refreshed QR URL", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("failedQrUrl === awaitingPanel.qrCodeUrl");
    expect(app).toContain(
      "onError={() => setFailedQrUrl(awaitingPanel.qrCodeUrl)}");
    expect(app).toContain("AWAITING_PAYMENT_QR_IMAGE_ERROR_NOTICE");
    expect(app).toContain('role="alert"');
  });

  it("copy fields: only real provider QR amount + bank account + transfer content", () => {
    const v = awaitingPaymentPanelView(
      { ...draft, providerPaymentInstructions: instructions }, now);
    expect(awaitingPaymentQrCopyFields(v)).toEqual([
      // Amount copies as plain digits — no separators/currency — so
      // it pastes cleanly into a banking app amount field.
      { key: "qrAmount", label: "số tiền trên mã QR",
        value: "1890362" },
      { key: "bankAccountNo", label: "số tài khoản",
        value: "000111222333" },
      { key: "paymentCode", label: "nội dung chuyển khoản",
        value: "FAKEPAYCODE1" },
    ]);
    // One value present -> only that field; values are trimmed.
    expect(awaitingPaymentQrCopyFields(
      { qrAmountVnd: null, bankAccountNo: " 000111222333 ",
        paymentCode: null },
    )).toEqual([
      { key: "bankAccountNo", label: "số tài khoản",
        value: "000111222333" },
    ]);
    expect(awaitingPaymentQrCopyFields(
      { qrAmountVnd: null, bankAccountNo: null,
        paymentCode: " FAKEPAYCODE1 " },
    )).toEqual([
      { key: "paymentCode", label: "nội dung chuyển khoản",
        value: "FAKEPAYCODE1" },
    ]);
  });

  it("copy fields: no/blank/invalid provider values -> nothing to copy", () => {
    expect(awaitingPaymentQrCopyFields(
      awaitingPaymentPanelView(draft, now))).toEqual([]);
    expect(awaitingPaymentQrCopyFields(
      { qrAmountVnd: null, bankAccountNo: "  ", paymentCode: "" },
    )).toEqual([]);
    // Non-positive/non-finite QR amounts are never copyable — the
    // page must not offer to copy an amount it does not show.
    for (const qrAmountVnd of [0, -1, Number.NaN,
      Number.POSITIVE_INFINITY]) {
      expect(awaitingPaymentQrCopyFields(
        { qrAmountVnd, bankAccountNo: null, paymentCode: null },
      )).toEqual([]);
    }
    // Fractional provider amounts round to whole VND digits.
    expect(awaitingPaymentQrCopyFields(
      { qrAmountVnd: 1_890_362.4, bankAccountNo: null,
        paymentCode: null },
    )).toEqual([
      { key: "qrAmount", label: "số tiền trên mã QR",
        value: "1890362" },
    ]);
    // Invalid QR instructions null the panel fields, so no copy
    // buttons can appear for unvalidated provider data.
    expect(awaitingPaymentQrCopyFields(awaitingPaymentPanelView(
      { ...draft, providerPaymentInstructions:
        { ...instructions, qrCodeUrl: "http://example.invalid/qr.png" } },
      now))).toEqual([]);
  });

  it("copy notice: success confirms, failure guides manual copy", () => {
    const ok = awaitingPaymentQrCopyNotice("số tài khoản", true);
    expect(ok).toContain("Đã sao chép số tài khoản");
    expect(ok).toContain("kiểm tra lại");
    const failed = awaitingPaymentQrCopyNotice(
      "nội dung chuyển khoản", false);
    expect(failed).toContain("Chưa sao chép được nội dung chuyển khoản");
    expect(failed).toContain("sao chép thủ công");
    expect(failed).toContain("trên trang này");
    // The notice never echoes the copied value itself.
    expect(ok).not.toContain("000111222333");
    expect(failed).not.toContain("FAKEPAYCODE1");
  });

  it("App wires copy buttons to clipboard with aria-live fallback", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("awaitingPaymentQrCopyFields(awaitingPanel)");
    expect(app).toContain("navigator.clipboard.writeText(field.value)");
    expect(app).toContain("awaitingPaymentQrCopyNotice(field.label, true)");
    expect(app).toContain("awaitingPaymentQrCopyNotice(field.label, false)");
    expect(app).toContain('aria-live="polite"');
    expect(app).toContain("Sao chép");
    expect(app).toContain('f.key === "qrAmount"');
  });

  it("deadline watch: only AWAITING_PAYMENT with a future provider deadline ticks", () => {
    const awaiting = { status: "AWAITING_PAYMENT" };
    // Future payBy (preferred) or holdUntil (fallback) -> watch.
    expect(awaitingPaymentDeadlinePending(
      { ...awaiting, payBy: "2026-12-16T01:10:00+07:00" }, now)).toBe(true);
    expect(awaitingPaymentDeadlinePending(
      { ...awaiting, payBy: null,
        holdUntil: "2026-12-16T01:10:00+07:00" }, now)).toBe(true);
    // payBy wins over a later holdUntil: an expired payBy stops the
    // watch even when holdUntil is still in the future.
    expect(awaitingPaymentDeadlinePending(
      { ...awaiting, payBy: "2026-12-16T00:05:00+07:00",
        holdUntil: "2026-12-16T02:10:00+07:00" }, now)).toBe(false);
    // At the deadline itself the panel already reads "passed".
    expect(awaitingPaymentDeadlinePending(
      { ...awaiting, payBy: "2026-12-16T00:10:00+07:00" }, now)).toBe(false);
    // Missing/invalid deadline is never invented -> no watch.
    expect(awaitingPaymentDeadlinePending(awaiting, now)).toBe(false);
    expect(awaitingPaymentDeadlinePending(
      { ...awaiting, payBy: "not-a-date" }, now)).toBe(false);
    // Other statuses never tick for this panel.
    expect(awaitingPaymentDeadlinePending(
      { status: "HELD", payBy: "2026-12-16T01:10:00+07:00" }, now),
    ).toBe(false);
    // One second before the deadline the panel is still pending;
    // one second after, the same order reads passed (QR hides).
    const order = { ...draft, providerPaymentInstructions: instructions,
      payBy: "2026-12-16T00:10:00+07:00" };
    expect(awaitingPaymentPanelView(
      order, new Date(now.getTime() - 1000)).deadlineState).toBe("pending");
    expect(awaitingPaymentPanelView(
      order, new Date(now.getTime() + 1000)).deadlineState).toBe("passed");
  });

  it("App ticks a clock only while the provider deadline is pending", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain(
      "awaitingPaymentDeadlinePending(order, new Date(nowMs))");
    expect(app).toContain(
      "awaitingPaymentPanelView(order, new Date(nowMs))");
    expect(app).toContain("if (!deadlinePending) return;");
  });

  it("recheck label: scanned-QR wording only while a QR is scannable", () => {
    const withQr = { ...draft, providerPaymentInstructions: instructions };
    // QR shown and deadline still pending (or none reported): the
    // traveller may really have just scanned it.
    expect(awaitingPaymentRecheckLabel(awaitingPaymentPanelView(
      { ...withQr, payBy: "2026-12-16T01:10:00+07:00" }, now,
    ))).toBe("Tôi đã quét QR — kiểm tra lại");
    expect(awaitingPaymentRecheckLabel(
      awaitingPaymentPanelView(withQr, now),
    )).toBe("Tôi đã quét QR — kiểm tra lại");
    // Deadline passed: QR is hidden and the traveller is told not to
    // pay — the button must not read as "scan the expired QR".
    const passed = awaitingPaymentRecheckLabel(awaitingPaymentPanelView(
      { ...withQr, payBy: "2026-12-15T23:10:00+07:00" }, now));
    expect(passed).toBe("Kiểm tra lại trạng thái với hãng");
    expect(passed).not.toContain("quét QR");
    // No QR at all (none issued or invalid): nothing was scanned.
    expect(awaitingPaymentRecheckLabel(
      awaitingPaymentPanelView(draft, now),
    )).toBe("Kiểm tra lại trạng thái với hãng");
    expect(awaitingPaymentRecheckLabel(awaitingPaymentPanelView(
      { ...draft, providerPaymentInstructions:
        { ...instructions, qrCodeUrl: "http://example.invalid/qr.png" } },
      now))).toBe("Kiểm tra lại trạng thái với hãng");
  });

  it("App labels the recheck button via awaitingPaymentRecheckLabel", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("awaitingPaymentRecheckLabel(awaitingPanel)");
    // Busy state and retrieve behaviour stay as they were.
    expect(app).toContain('"Đang kiểm tra lại…"');
    expect(app).toContain("onClick={() => void requestRetrieve()}");
    // The old unconditional scanned-QR label is gone from App.tsx.
    expect(app).not.toContain("Tôi đã quét QR — kiểm tra lại");
  });

  it("QR notice says no QR is shown here and warns off other sources", () => {
    expect(AWAITING_PAYMENT_QR_NOTICE).toContain("chưa được hiển thị");
    expect(AWAITING_PAYMENT_QR_NOTICE).toContain("kênh chính thức");
    expect(AWAITING_PAYMENT_QR_NOTICE).toContain("nguồn khác");
  });

  it("remaining-time label derives only from a pending provider deadline", () => {
    const at = (payBy?: string) => awaitingPaymentDeadlineRemainingLabel(
      awaitingPaymentPanelView({ ...draft, payBy }, now), now);
    // now = 2026-12-16T00:10+07:00
    expect(at("2026-12-16T00:10:30+07:00"))
      .toBe("còn dưới 1 phút để thanh toán");
    expect(at("2026-12-16T00:25:00+07:00"))
      .toBe("còn khoảng 15 phút để thanh toán");
    // Partial minutes round up, never understating the time left.
    expect(at("2026-12-16T00:25:30+07:00"))
      .toBe("còn khoảng 16 phút để thanh toán");
    expect(at("2026-12-16T02:10:00+07:00"))
      .toBe("còn khoảng 2 giờ để thanh toán");
    expect(at("2026-12-16T02:40:00+07:00"))
      .toBe("còn khoảng 2 giờ 30 phút để thanh toán");
    expect(at("2026-12-18T00:10:00+07:00"))
      .toBe("còn khoảng 2 ngày để thanh toán");
    expect(at("2026-12-18T03:10:00+07:00"))
      .toBe("còn khoảng 2 ngày 3 giờ để thanh toán");
    // No deadline, invalid deadline, exactly at and past the
    // deadline: no label is invented.
    expect(at()).toBeNull();
    expect(at("not-a-date")).toBeNull();
    expect(at("2026-12-16T00:10:00+07:00")).toBeNull();
    expect(at("2026-12-15T23:10:00+07:00")).toBeNull();
  });

  it("urgent notice only within 5 minutes of a QR deadline", () => {
    const withQr = { ...draft, providerPaymentInstructions: instructions };
    const at = (payBy?: string, order = withQr) =>
      awaitingPaymentDeadlineUrgentNotice(
        awaitingPaymentPanelView({ ...order, payBy }, now), now);
    // now = 2026-12-16T00:10+07:00; exactly 5 minutes and under a
    // minute left both warn.
    expect(at("2026-12-16T00:15:00+07:00")).toContain("Sắp hết hạn");
    expect(at("2026-12-16T00:15:00+07:00"))
      .toContain("đừng thanh toán sau khi hết hạn");
    expect(at("2026-12-16T00:10:30+07:00")).toContain("Sắp hết hạn");
    // More than 5 minutes left: remaining-time label is enough.
    expect(at("2026-12-16T00:15:01+07:00")).toBeNull();
    expect(at("2026-12-16T01:10:00+07:00")).toBeNull();
    // At/past the deadline the do-not-pay alert owns the message.
    expect(at("2026-12-16T00:10:00+07:00")).toBeNull();
    expect(at("2026-12-15T23:10:00+07:00")).toBeNull();
    // No/invalid deadline is never invented; no QR, no warning.
    expect(at()).toBeNull();
    expect(at("not-a-date")).toBeNull();
    expect(at("2026-12-16T00:12:00+07:00", draft)).toBeNull();
  });

  it("#335: gateway-recorded money suppresses QR/bank like provider-paid", () => {
    for (const stage of [
      "payment-received", "ticketing", "refund-processing",
      "refunded", "late-payment-support",
    ]) {
      const v = awaitingPaymentPanelView({
        ...draft, providerPaymentInstructions: instructions,
        providerPaymentStatus: "PENDING_PAYMENT",
        confirmation: { stage },
      }, now);
      expect(v.providerPaid, stage).toBe(false);
      expect(v.recordedPayment, stage).toBe(true);
      expect(v.qrCodeUrl, stage).toBeNull();
      expect(v.bankAccountNo, stage).toBeNull();
      expect(v.paymentCode, stage).toBeNull();
      expect(v.qrAmountVnd, stage).toBeNull();
      expect(awaitingPaymentQrCopyFields(v), stage).toEqual([]);
    }
    // Unpaid / ticketed stages keep the ordinary panel behaviour.
    for (const stage of ["awaiting-payment", "ticketed"]) {
      const v = awaitingPaymentPanelView({
        ...draft, providerPaymentInstructions: instructions,
        confirmation: { stage },
      }, now);
      expect(v.recordedPayment, stage).toBe(false);
      expect(v.qrCodeUrl, stage).toBe(instructions.qrCodeUrl);
    }
    // Provider-paid still records through its own channel flag.
    const provider = awaitingPaymentPanelView({
      ...draft, providerPaymentInstructions: instructions,
      providerPaymentStatus: "PAID",
    }, now);
    expect(provider.providerPaid).toBe(true);
    expect(provider.recordedPayment).toBe(true);
    expect(provider.qrCodeUrl).toBeNull();
  });

  it("#335: App panel gates on recordedPayment, notice by channel", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("awaitingPanel.recordedPayment");
    expect(app).not.toContain("!awaitingPanel.providerPaid");
    expect(app).toContain("RECORDED_PAYMENT_NOT_TICKETED_NOTICE");
  });

  it("App shows the urgent notice as an alert with support channel", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("awaitingPaymentDeadlineUrgentNotice(");
    expect(app).toContain("awaitingPanel, new Date(nowMs))");
  });

  it("App shows the remaining-time label beside the deadline", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain(
      "awaitingPaymentDeadlineRemainingLabel(\n                    awaitingPanel, new Date(nowMs))");
  });
});
