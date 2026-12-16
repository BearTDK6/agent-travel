/**
 * #365: the remaining order banners (partial, SUPPORT_REVIEW,
 * EXPIRED, UNKNOWN, processing, not-sent, failed, awaiting-payment,
 * unknown-category) follow a recorded refund like HELD/TICKETED
 * (#363) — they only gated recorded payment, so a refunded order in
 * those states still read "đã ghi nhận thanh toán — không đặt lại /
 * chờ hãng xác nhận" instead of the refund state.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recordedRefundBanner } from "../src/logic.js";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#365 remaining banners follow recorded refund", () => {
  it("every remaining banner heading uses the refund label first", () => {
    for (const prior of [
      "Đã giữ chỗ một phần — đang chờ xác nhận đầy đủ",
      "Đang chuyển bộ phận hỗ trợ kiểm tra",
      "Đang xử lý giữ chỗ…",
      "Đơn chưa gửi yêu cầu giữ chỗ",
      "Giữ chỗ không thành công",
      "Đang kiểm tra đặt chỗ",
    ]) {
      expect(app).toContain(
        `refundBanner ? refundBanner.label : "${prior}"`);
    }
    // EXPIRED + awaiting-payment headings chain after the refund.
    expect(app).toContain(
      "refundBanner ? refundBanner.label : paidNotHeld");
    expect(app).toContain(
      "refundBanner ? refundBanner.label : awaitingPanel.recordedPayment");
  });

  it("refund notice replaces the paid/not-held wording, not added to it", () => {
    // One notice branch per remaining banner (8) plus HELD/TICKETED.
    const branches = app.match(/refundBanner\.notice/g) ?? [];
    expect(branches.length).toBeGreaterThanOrEqual(10);
    // Non-refund wording stays reachable when the helper is null.
    expect(app).toContain("Hạn giữ chỗ đã hết");
    expect(app).toContain("Đang chờ thanh toán — chưa có mã đặt chỗ");
  });

  it("awaiting-payment hides QR, deadline copy and recheck after refund", () => {
    expect(app).toContain("!refundBanner && awaitingPanel.qrCodeUrl");
    expect(app).toContain(
      "refundBanner || awaitingPanel.recordedPayment ? null");
    expect(app).toContain(
      "!refundBanner && !awaitingPanel.recordedPayment && order.nextStep");
  });

  it("helper semantics unchanged: partial keeps remainder, null otherwise", () => {
    expect(recordedRefundBanner({
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 1 },
    })?.notice).toContain("phần còn lại");
    expect(recordedRefundBanner({
      confirmation: { stage: "payment-received" },
    })).toBeNull();
  });
});
