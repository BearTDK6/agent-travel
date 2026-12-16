import { describe, expect, it } from "vitest";
import {
  SUPPORT_PROVIDER_PAID_NOTICE, supportAgencyMoneyView,
} from "../src/logic.js";

/** #443: the support-console notice carried a customer guard for
 *  agency refunds (#367/#431) but gateway money returned
 *  notice=null — staff saw no warning against guiding the
 *  traveller onto the old order/ticket or a rebook while a
 *  partial gateway refund's remainder is unsettled. */
describe("#443 support gateway-refund notice", () => {
  it("partial gateway refund: guard, no agency claim, no promise", () => {
    const view = supportAgencyMoneyView({
      state: "partially-refunded", providerPaidAmountVnd: 0,
      refundedTotalVnd: 400_000, refundableVnd: 640_000,
    });
    expect(view.notice).toContain("ghi nhận hoàn qua cổng thanh toán");
    expect(view.notice).toContain("phần còn lại bộ phận hỗ trợ đang xử lý");
    expect(view.notice).toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(view.notice).toContain("Không thu lại tiền");
    expect(view.notice).toContain(
      "chưa hướng dẫn khách dựa vào đơn/vé này để làm thủ tục bay");
    expect(view.notice).toContain(
      "đặt lại cho tới khi phần còn lại được xác nhận");
    expect(view.notice).not.toContain("agency");
    expect(view.notice).not.toContain("đặt chuyến mới");
    expect(view.listSuffix).toBeNull();
    expect(view.heldLabel).toBe("Còn có thể ghi hoàn");
  });

  it("fully refunded gateway money: guard plus new-trip allowance", () => {
    const view = supportAgencyMoneyView({
      state: "refunded", providerPaidAmountVnd: 0,
      refundedTotalVnd: 1_040_000, refundableVnd: 0,
    });
    expect(view.notice).toContain("ghi nhận hoàn đủ qua cổng thanh toán");
    expect(view.notice).toContain("Không thu lại tiền");
    expect(view.notice).toContain(
      "không hướng dẫn khách dựa vào đơn/vé này để làm thủ tục bay");
    expect(view.notice).toContain("khách có thể đặt chuyến mới");
    expect(view.notice).not.toContain("agency");
    expect(view.notice).not.toContain("phần còn lại được xác nhận");
  });

  it("unrefunded gateway / unknown refundable / agency unchanged", () => {
    const unrefunded = supportAgencyMoneyView({
      state: "paid", providerPaidAmountVnd: 0,
      refundedTotalVnd: 0, refundableVnd: 1_040_000,
    });
    expect(unrefunded.notice).toBeNull();
    const unknown = supportAgencyMoneyView({
      state: "partially-refunded", providerPaidAmountVnd: 0,
      refundedTotalVnd: 400_000,
    });
    expect(unknown.notice).toBeNull();
    const agency = supportAgencyMoneyView({
      state: "paid", providerPaidAmountVnd: 1_940_362,
      refundedTotalVnd: 0, refundableVnd: 1_940_362,
    });
    expect(agency.notice).toBe(SUPPORT_PROVIDER_PAID_NOTICE);
  });
});
