import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  sortSupportCasesByDeadline, supportDeadline, supportDeadlineState,
  supportFullyRefunded, supportTimeline,
} from "../src/logic.js";
import type { SupportOrderDetail } from "../src/types.js";

/** #371: a fully recorded refund ends the support hold/pay story —
 *  no queue urgency/badge/deadline facts. Partial keeps them. */
const PAST = "2026-12-12T09:00:00.000Z";
const FUTURE = "2026-12-13T10:00:00.000Z";
const ops = (state: string) => ({
  queues: [], discrepancyReasons: [],
  payment: {
    state, paidAmountVnd: 1_940_362, providerPaidAmountVnd: 1_940_362,
    refundedTotalVnd: state === "refunded" ? 1_940_362 : 900_000,
    refundableVnd: state === "refunded" ? 0 : 1_040_362, resultAt: null,
  },
  ticketing: { state: "not-started", documents: [] },
}) as SupportOrderDetail["operations"];

describe("#371 support deadlines follow a fully recorded refund", () => {
  it("fully refunded: no deadline, no urgency badge", () => {
    const order = {
      payBy: PAST, holdUntil: FUTURE, operations: ops("refunded"),
    };
    expect(supportFullyRefunded(order.operations.payment)).toBe(true);
    expect(supportDeadline(order)).toBeNull();
    expect(supportDeadlineState(
      order, Date.parse("2026-12-12T10:00:00.000Z"))).toBe("none");
  });

  it("partial / unrefunded / legacy payload keep the deadline", () => {
    for (const state of ["partially-refunded", "paid",
      "provider-paid-not-held"]) {
      expect(supportDeadline({
        payBy: PAST, holdUntil: FUTURE, operations: ops(state),
      })).toEqual({ at: PAST, kind: "payBy" });
    }
    expect(supportDeadline({ payBy: PAST, holdUntil: FUTURE }))
      .toEqual({ at: PAST, kind: "payBy" });
    expect(supportFullyRefunded(undefined)).toBe(false);
  });

  it("fully refunded sorts behind cases still carrying a deadline", () => {
    const refunded = {
      orderCode: "OTA-REFUNDED", payBy: PAST, holdUntil: PAST,
      createdAt: "2026-12-12T00:00:00.000Z",
      operations: ops("refunded"),
    };
    const partial = {
      orderCode: "OTA-PARTIAL", payBy: FUTURE, holdUntil: FUTURE,
      createdAt: "2026-12-12T01:00:00.000Z",
      operations: ops("partially-refunded"),
    };
    expect(sortSupportCasesByDeadline([refunded, partial])
      .map((c) => c.orderCode)).toEqual(["OTA-PARTIAL", "OTA-REFUNDED"]);
  });

  it("timeline drops deadline events only when fully refunded", () => {
    const base = {
      createdAt: "2026-12-12T01:00:00.000Z",
      supportEscalatedAt: null, lastRetrievedAt: null,
      holdUntil: FUTURE, payBy: PAST, notes: [],
    } as unknown as SupportOrderDetail;
    const full = { ...base, operations: ops("refunded") };
    expect(supportTimeline(full).map((e) => e.label))
      .toEqual(["Tạo đơn"]);
    const partial = { ...base, operations: ops("partially-refunded") };
    // #491: partial recorded refund keeps the events but their
    // labels are reference-only.
    expect(supportTimeline(partial).map((e) => e.label))
      .toEqual(["Tạo đơn", "Hạn thanh toán (chỉ để đối chiếu)",
        "Hạn giữ chỗ (chỉ để đối chiếu)"]);
  });

  it("detail facts gate both deadlines through the helper", () => {
    const screen = readFileSync(
      new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
    expect(screen.match(/supportFullyRefunded\(/g)?.length)
      .toBeGreaterThanOrEqual(2);
  });
});
