import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderLegRows } from "../src/logic.js";

/** #369: a recorded refund must not leave a per-leg "hạn giữ"
 *  deadline next to the refund notice (order + lookup screens). */
describe("#369 per-leg hold deadline follows recorded refund", () => {
  const legs = [{
    direction: "outbound", status: "HELD", passengerCount: 1,
    pnr: "FAKEPN", holdCode: "FAKEPN", totalPriceVnd: 1_940_362,
    holdUntil: "2026-12-20T00:00:00.000Z",
    payBy: "2026-12-20T00:00:00.000Z",
    departureAt: "2026-12-25T01:00:00.000Z",
    previousDepartureAt: null, scheduleChanged: false,
  }] as never;

  it("unrefunded keeps the hold and pay deadlines", () => {
    const rows = orderLegRows({ legs, offer: null } as never);
    expect(rows[0].holdUntil).toBe("2026-12-20T00:00:00.000Z");
    expect(rows[0].payBy).toBe("2026-12-20T00:00:00.000Z");
  });

  it("recorded refund hides hold/pay deadlines, keeps leg facts", () => {
    const rows = orderLegRows(
      { legs, offer: null } as never, { hideHoldUntil: true });
    expect(rows[0].holdUntil).toBeNull();
    // #375: a stale leg payBy must not print "hạn thanh toán"
    // next to the refund notice either.
    expect(rows[0].payBy).toBeNull();
    expect(rows[0].pnr).toBe("FAKEPN");
    expect(rows[0].totalPriceVnd).toBe(1_940_362);
    expect(rows[0].status).toBe("HELD");
  });

  it("both screens pass the refund gate to the legs panel", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("hideHoldUntil={Boolean(refundBanner)}");
    expect(app).toContain(
      "hideHoldUntil={Boolean(recordedRefundBanner(order))}");
  });
});
