import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  confirmationSupportVisible, lookupRefundFooterWording,
} from "../src/logic.js";

/** #387: a fully recorded refund must keep the support channel
 *  reachable (confirmation panel) and the lookup footer must read
 *  as refunded, not as money awaiting ticketing. */
describe("#387 support line + lookup footer follow recorded refund", () => {
  it("support line shows for refunded, partial and late stages only", () => {
    expect(confirmationSupportVisible("refunded")).toBe(true);
    expect(confirmationSupportVisible("refund-processing")).toBe(true);
    expect(confirmationSupportVisible("late-payment-support")).toBe(true);
    for (const stage of [
      "awaiting-payment", "payment-received", "ticketing", "ticketed",
    ]) {
      expect(confirmationSupportVisible(stage)).toBe(false);
    }
    expect(confirmationSupportVisible(undefined)).toBe(false);
    expect(confirmationSupportVisible(null)).toBe(false);
  });

  it("fully refunded via agency: footer allows a new booking", () => {
    const footer = lookupRefundFooterWording({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    });
    expect(footer).toContain("agency đã ghi nhận hoàn thủ công đủ");
    expect(footer).toContain("không thanh toán lại");
    expect(footer).toContain("đặt chuyến mới");
    expect(footer).not.toContain("thanh toán đã được ghi nhận");
  });

  it("fully refunded via gateway: no agency claim", () => {
    const footer = lookupRefundFooterWording({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(footer).toContain("khoản hoàn đã được ghi nhận đầy đủ");
    expect(footer).not.toContain("agency");
    expect(footer).toContain("đặt chuyến mới");
  });

  it("partial refund keeps the do-not-rebook guard", () => {
    const agency = lookupRefundFooterWording({
      confirmation: {
        stage: "refund-processing", agencyRefundedTotalVnd: 500_000,
      },
    });
    expect(agency).toContain("hoàn thủ công một phần");
    expect(agency).toContain("phần còn lại");
    expect(agency).toContain("chưa đặt lại");
    const gateway = lookupRefundFooterWording({
      confirmation: { stage: "refund-processing" },
    });
    expect(gateway).toContain("một phần tiền đã được ghi nhận hoàn");
    expect(gateway).not.toContain("agency");
    expect(gateway).toContain("chưa đặt lại");
  });

  it("no refund stage returns null (prior footer unchanged)", () => {
    expect(lookupRefundFooterWording({})).toBeNull();
    expect(lookupRefundFooterWording({
      confirmation: { stage: "ticketed" },
    })).toBeNull();
    expect(lookupRefundFooterWording({
      confirmation: null,
    })).toBeNull();
  });

  it("App wires both helpers (panel shared by order + lookup)", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("confirmationSupportVisible(view.stage)");
    expect(app).toContain("lookupRefundFooterWording(order) ??");
  });
});
