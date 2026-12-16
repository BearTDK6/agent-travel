import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { awaitingAmountLabel, supportTotalLabel } from "../src/logic.js";

/** #477: after #475 the awaiting-payment panel and the support
 *  detail still printed bare total labels next to the amount once a
 *  refund was recorded — readable as an amount still due. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const support = readFileSync(
  new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");

describe("#477 remaining total labels follow recorded refund", () => {
  it("awaiting panel: recorded refund is reference-only either way", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      for (const recordedOrQr of [true, false]) {
        expect(awaitingAmountLabel(
          { confirmation: { stage } }, recordedOrQr))
          .toBe("Tổng tiền đơn hàng (chỉ để đối chiếu)");
      }
    }
  });

  it("awaiting panel: no recorded refund keeps the prior label", () => {
    expect(awaitingAmountLabel({}, true)).toBe("Tổng tiền đơn hàng");
    expect(awaitingAmountLabel({}, false)).toBe("Số tiền cần thanh toán");
    expect(awaitingAmountLabel({ confirmation: null }, false))
      .toBe("Số tiền cần thanh toán");
    for (const stage of ["ticketed", "payment-received", "held"]) {
      expect(awaitingAmountLabel({ confirmation: { stage } }, true))
        .toBe("Tổng tiền đơn hàng");
      expect(awaitingAmountLabel({ confirmation: { stage } }, false))
        .toBe("Số tiền cần thanh toán");
    }
  });

  it("support detail: any recorded refund is reference-only", () => {
    expect(supportTotalLabel({ refundedTotalVnd: 1 }, "Tổng tiền"))
      .toBe("Tổng tiền (chỉ để đối chiếu)");
    expect(supportTotalLabel(
      { refundedTotalVnd: 1_940_362 }, "Tổng hãng xác nhận"))
      .toBe("Tổng hãng xác nhận (chỉ để đối chiếu)");
  });

  it("support detail: no recorded refund keeps the prior label", () => {
    expect(supportTotalLabel({ refundedTotalVnd: 0 }, "Tổng tiền"))
      .toBe("Tổng tiền");
    expect(supportTotalLabel({}, "Tổng hãng xác nhận"))
      .toBe("Tổng hãng xác nhận");
    expect(supportTotalLabel(undefined, "Tổng tiền")).toBe("Tổng tiền");
  });

  it("awaiting panel and support detail use the helpers", () => {
    expect(app).toContain("awaitingAmountLabel(order,");
    expect(app).not.toContain('? "Tổng tiền đơn hàng" : "Số tiền cần thanh toán"');
    expect(support).toContain(
      'supportTotalLabel(detail.operations.payment, "Tổng tiền")');
    expect(support).toContain(
      'supportTotalLabel(detail.operations.payment, "Tổng hãng xác nhận")');
    expect(support).not.toContain("<dt>Tổng tiền</dt>");
    expect(support).not.toContain("<dt>Tổng hãng xác nhận</dt>");
  });
});
