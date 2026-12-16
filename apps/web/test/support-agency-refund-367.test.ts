import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  SUPPORT_PROVIDER_PAID_NOTICE, supportAgencyMoneyView,
} from "../src/logic.js";

/** #367: a recorded manual agency refund (#349/#355) must change the
 *  support-console wording — fully refunded no longer reads "agency
 *  đang giữ tiền" or invites another manual cancel/refund. */
describe("#367 support console agency-refund wording", () => {
  it("fully refunded agency money: no longer held, no re-refund invite", () => {
    const view = supportAgencyMoneyView({
      state: "refunded", providerPaidAmountVnd: 1_940_362,
      refundedTotalVnd: 1_940_362, refundableVnd: 0,
    });
    expect(view.fullyRefunded).toBe(true);
    expect(view.listSuffix).toContain("agency đã hoàn thủ công đủ");
    expect(view.listSuffix).not.toContain("giữ tiền");
    expect(view.heldLabel).toBe("Agency còn giữ (đã hoàn đủ)");
    expect(view.notice).toContain("hoàn thủ công đủ");
    expect(view.notice).toContain("không còn giữ tiền");
    expect(view.notice).toContain("không xử lý hủy/hoàn lại");
    expect(view.notice).not.toContain("cần hủy/hoàn thì xử lý");
    expect(view.agencyHeldAmountVnd).toBe(0);
  });

  it("partial agency refund: remainder still held, manual flow stays", () => {
    const view = supportAgencyMoneyView({
      state: "partially-refunded", providerPaidAmountVnd: 1_940_362,
      refundedTotalVnd: 900_000, refundableVnd: 1_040_362,
    });
    expect(view.partiallyRefunded).toBe(true);
    expect(view.listSuffix).toContain("còn giữ phần còn lại");
    expect(view.heldLabel).toContain("còn giữ phần còn lại");
    expect(view.notice).toContain("hoàn thủ công một phần");
    expect(view.notice).toContain("phần còn lại");
    expect(view.notice).toContain("thủ công qua agency");
    expect(view.notice).toContain("không hứa khách hoàn tự động");
    // QA #368: the record-refund form shows the remainder still held,
    // not the full provider-paid amount.
    expect(view.agencyHeldAmountVnd).toBe(1_040_362);
  });

  it("unrefunded agency money keeps the prior wording", () => {
    const view = supportAgencyMoneyView({
      state: "paid", providerPaidAmountVnd: 1_940_362,
      refundedTotalVnd: 0, refundableVnd: 1_940_362,
    });
    expect(view.fullyRefunded).toBe(false);
    expect(view.partiallyRefunded).toBe(false);
    expect(view.listSuffix).toBe(" · agency giữ tiền (hoàn thủ công)");
    expect(view.heldLabel).toBe("Agency đang giữ (hoàn thủ công)");
    expect(view.notice).toBe(SUPPORT_PROVIDER_PAID_NOTICE);
    expect(view.agencyHeldAmountVnd).toBe(1_940_362);
  });

  it("provider-paid-not-held keeps notice, asserts no amount label change", () => {
    const view = supportAgencyMoneyView({
      state: "provider-paid-not-held", providerPaidAmountVnd: 0,
      refundedTotalVnd: 0, refundableVnd: 0,
    });
    expect(view.listSuffix).toBeNull();
    expect(view.heldLabel).toBe("Agency đang giữ (hoàn thủ công)");
    expect(view.notice).toBe(SUPPORT_PROVIDER_PAID_NOTICE);
    expect(view.agencyHeldAmountVnd).toBe(0);
  });

  it("gateway money (incl. gateway refund) gets no agency wording", () => {
    for (const payment of [
      { state: "paid", providerPaidAmountVnd: 0,
        refundedTotalVnd: 0, refundableVnd: 1_040_000 },
      { state: "refunded", providerPaidAmountVnd: 0,
        refundedTotalVnd: 1_040_000, refundableVnd: 0 },
      undefined,
    ]) {
      const view = supportAgencyMoneyView(payment);
      expect(view.listSuffix).toBeNull();
      expect(view.heldLabel).toBe("Còn có thể ghi hoàn");
      // #443: a recorded gateway refund now carries its own guard
      // notice — still never any agency wording.
      if (payment && payment.refundedTotalVnd > 0) {
        expect(view.notice).toContain("qua cổng thanh toán");
        expect(view.notice).not.toContain("agency");
      } else {
        expect(view.notice).toBeNull();
      }
      expect(view.agencyHeldAmountVnd).toBe(0);
    }
  });

  it("console renders list/detail/notice through the helper", () => {
    const screen = readFileSync(
      new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
    expect(screen.match(/supportAgencyMoneyView\(/g)?.length)
      .toBeGreaterThanOrEqual(3);
    expect(screen).toContain(".listSuffix");
    expect(screen).toContain(".heldLabel");
    expect(screen).toContain(".notice");
    expect(screen).toContain(".agencyHeldAmountVnd");
    // The stale unconditional claims are gone from the screen.
    expect(screen).not.toContain("agency giữ tiền (hoàn thủ công)");
    expect(screen).not.toContain("SUPPORT_PROVIDER_PAID_NOTICE");
  });
});
