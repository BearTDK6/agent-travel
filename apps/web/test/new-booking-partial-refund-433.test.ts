import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { newBookingActionVisible } from "../src/logic.js";

/** #433: the order screen ("Đặt chuyến khác") and the OTP lookup
 *  order step ("Đặt chuyến mới") rendered the new-booking button
 *  unconditionally — a partially refunded traveller read "chưa đặt
 *  lại cho tới khi bộ phận hỗ trợ xác nhận" (#409/#413/#419) next to
 *  a button inviting exactly that rebook. Full refund may book a
 *  new trip (#395/#397); no refund keeps the prior button. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#433 new-booking button follows recorded refund", () => {
  it("partial recorded refund (agency or gateway) hides the button", () => {
    expect(newBookingActionVisible({
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 900_000 },
    })).toBe(false);
    expect(newBookingActionVisible({
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 0 },
    })).toBe(false);
  });

  it("fully recorded refund (agency or gateway) keeps the button", () => {
    expect(newBookingActionVisible({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    })).toBe(true);
    expect(newBookingActionVisible({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    })).toBe(true);
  });

  it("no recorded refund keeps the prior button", () => {
    expect(newBookingActionVisible({})).toBe(true);
    expect(newBookingActionVisible({ confirmation: null })).toBe(true);
    expect(newBookingActionVisible({
      confirmation: { stage: "payment-received" },
    })).toBe(true);
    expect(newBookingActionVisible({
      confirmation: { stage: "ticketed" },
    })).toBe(true);
  });

  it("both order surfaces gate the button on the helper", () => {
    const gated = app.match(/newBookingActionVisible\(order\)/g) ?? [];
    expect(gated.length).toBe(2);
  });
});
