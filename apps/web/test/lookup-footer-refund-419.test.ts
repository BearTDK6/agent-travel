import { describe, expect, it } from "vitest";
import { lookupRefundFooterWording } from "../src/logic.js";

/** #419: lookup footer under a recorded refund warns not to fly
 *  on the printed codes/order (full) or not yet (partial). */
describe("#419 lookup footer refund do-not-fly warning", () => {
  it("fully refunded agency: do-not-fly + may book new trip", () => {
    const f = lookupRefundFooterWording({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_000_000 },
    });
    expect(f).toContain("hoàn thủ công đủ");
    expect(f).toContain("không dựa vào các mã/đơn này để làm thủ tục bay");
    expect(f).toContain("đặt chuyến mới");
  });
  it("fully refunded gateway: no agency claim", () => {
    const f = lookupRefundFooterWording({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(f).toContain("không dựa vào các mã/đơn này để làm thủ tục bay");
    expect(f).not.toContain("agency");
    expect(f).toContain("đặt chuyến mới");
  });
  it("partial agency: not-yet-fly + do-not-rebook guard", () => {
    const f = lookupRefundFooterWording({
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 400_000 },
    });
    expect(f).toContain("hoàn thủ công một phần");
    expect(f).toContain("chưa dựa vào các mã/đơn này để làm thủ tục bay");
    expect(f).toContain("chưa đặt lại");
  });
  it("partial gateway: no agency claim, guard kept", () => {
    const f = lookupRefundFooterWording({
      confirmation: { stage: "refund-processing" },
    });
    expect(f).toContain("chưa dựa vào các mã/đơn này để làm thủ tục bay");
    expect(f).not.toContain("agency");
    expect(f).toContain("chưa đặt lại");
  });
  it("no refund stage returns null", () => {
    expect(lookupRefundFooterWording({})).toBeNull();
    expect(lookupRefundFooterWording({
      confirmation: { stage: "ticketed" },
    })).toBeNull();
  });
});
