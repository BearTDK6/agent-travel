import { describe, expect, it } from "vitest";
import {
  isFakeGatewayRedirect, parseOrderIdFromHash, parsePaymentReturnHint,
  paymentCountdownSeconds, paymentScreenState, paymentStatusLabel,
  validateGatewayRedirect, type PaymentScreenInput,
} from "../src/logic.js";
import type { PaymentStatusSummary } from "../src/types.js";

/** OTA-058 (#59): payment screen decisions. The core safety rule:
 *  only a server-reported PAID may read as paid — a gateway return
 *  URL (?payment=success) is a reconciliation hint, never a result.
 *  The flag gates opening a session, never hides a recorded result. */

const NOW = new Date("2026-12-12T05:00:00.000Z").getTime();
const inMinutes = (m: number) => new Date(NOW + m * 60_000).toISOString();

const summary = (
  status: PaymentStatusSummary["status"], expiresAt = inMinutes(10),
): PaymentStatusSummary => ({
  status, amountVnd: 1_040_000, currency: "VND", expiresAt,
  resultAt: status === "OPEN" || status === "EXPIRED" ? null : inMinutes(-1),
});

const base: PaymentScreenInput = {
  paymentFlagEnabled: true, payable: true, paymentStatus: null, nowMs: NOW,
};

describe("paymentScreenState (OTA-058)", () => {
  it("flag off + no transaction: disabled demo state, nothing opens", () => {
    expect(paymentScreenState({ ...base, paymentFlagEnabled: false }))
      .toBe("disabled-flag-off");
    expect(paymentScreenState({
      ...base, paymentFlagEnabled: false, paymentStatus: summary("EXPIRED"),
    })).toBe("disabled-flag-off");
    expect(paymentScreenState({
      ...base, paymentFlagEnabled: false, paymentStatus: summary("FAILED"),
    })).toBe("disabled-flag-off");
  });

  it("flag on + payable + no transaction: ready to open", () => {
    expect(paymentScreenState(base)).toBe("ready");
  });

  it("OPEN session counts down; past expiry it reads expired", () => {
    expect(paymentScreenState({ ...base, paymentStatus: summary("OPEN") }))
      .toBe("open-countdown");
    expect(paymentScreenState({
      ...base, paymentStatus: summary("OPEN", inMinutes(-1)),
    })).toBe("expired");
    expect(paymentScreenState({ ...base, paymentStatus: summary("EXPIRED") }))
      .toBe("expired");
  });

  it("waiting reconciliation wins over the countdown, never over a result", () => {
    expect(paymentScreenState({
      ...base, paymentStatus: summary("OPEN"), waitingReconciliation: true,
    })).toBe("waiting-reconciliation");
    // Return hint but no transaction on record yet: still waiting.
    expect(paymentScreenState({ ...base, waitingReconciliation: true }))
      .toBe("waiting-reconciliation");
    expect(paymentScreenState({
      ...base, paymentStatus: summary("PAID"), waitingReconciliation: true,
    })).toBe("paid");
    expect(paymentScreenState({
      ...base, paymentStatus: summary("FAILED"), waitingReconciliation: true,
    })).toBe("failed-retry");
  });

  it("recorded results stay visible with the flag off", () => {
    for (const [status, expected] of [
      ["PAID", "paid"],
      ["LATE_PAID", "late-refunded-support"],
      ["REFUNDED", "late-refunded-support"],
      ["OPEN", "open-countdown"],
    ] as const) {
      expect(paymentScreenState({
        ...base, paymentFlagEnabled: false, paymentStatus: summary(status),
      })).toBe(expected);
    }
  });

  it("FAILED allows a fresh session; LATE_PAID/REFUNDED go to support", () => {
    expect(paymentScreenState({ ...base, paymentStatus: summary("FAILED") }))
      .toBe("failed-retry");
    expect(paymentScreenState({ ...base, paymentStatus: summary("LATE_PAID") }))
      .toBe("late-refunded-support");
    expect(paymentScreenState({ ...base, paymentStatus: summary("REFUNDED") }))
      .toBe("late-refunded-support");
  });

  it("blocked / non-payable orders never get a pay action", () => {
    expect(paymentScreenState({ ...base, payable: false })).toBe("blocked");
    expect(paymentScreenState({ ...base, paymentBlocked: true })).toBe("blocked");
    expect(paymentScreenState({ ...base, scheduleChanged: true })).toBe("blocked");
    expect(paymentScreenState({ ...base, priceMismatch: true })).toBe("blocked");
    expect(paymentScreenState({
      ...base, paymentBlocked: true, paymentStatus: summary("OPEN"),
    })).toBe("blocked");
    // …but a recorded PAID is never hidden by a later block.
    expect(paymentScreenState({
      ...base, paymentBlocked: true, paymentStatus: summary("PAID"),
    })).toBe("paid");
  });

  it("an unrecognised status is blocked, never payable", () => {
    expect(paymentScreenState({
      ...base,
      paymentStatus: { ...summary("OPEN"), status: "SOMETHING" as never },
    })).toBe("blocked");
  });
});

describe("parsePaymentReturnHint (OTA-058)", () => {
  it("any payment* return value is a hint — success included", () => {
    expect(parsePaymentReturnHint("#/don-hang/abc?payment=success")).toBe(true);
    expect(parsePaymentReturnHint("#/don-hang/abc?payment=failed")).toBe(true);
    expect(parsePaymentReturnHint("?paymentStatus=cancel")).toBe(true);
    expect(parsePaymentReturnHint("?payment_status=PAID")).toBe(true);
  });

  it("no payment parameter, no hint", () => {
    expect(parsePaymentReturnHint("#/don-hang/abc")).toBe(false);
    expect(parsePaymentReturnHint("#/don-hang/abc?status=success")).toBe(false);
    expect(parsePaymentReturnHint("")).toBe(false);
  });

  it("a success hint with an OPEN session still waits — never paid", () => {
    const hint = parsePaymentReturnHint("#/don-hang/abc?payment=success");
    expect(paymentScreenState({
      ...base, paymentStatus: summary("OPEN"), waitingReconciliation: hint,
    })).toBe("waiting-reconciliation");
  });
});

describe("parseOrderIdFromHash (OTA-058)", () => {
  it("strips a gateway-return query after the id", () => {
    expect(parseOrderIdFromHash("#/don-hang/abc-123?payment=success")).toBe("abc-123");
    expect(parseOrderIdFromHash("#/don-hang/abc-123")).toBe("abc-123");
    expect(parseOrderIdFromHash("#/tra-cuu")).toBeNull();
    expect(parseOrderIdFromHash("#/don-hang/")).toBeNull();
    expect(parseOrderIdFromHash("")).toBeNull();
  });
});

describe("validateGatewayRedirect (OTA-058)", () => {
  it("allows a plain https gateway URL", () => {
    expect(validateGatewayRedirect("https://pay.example.com/checkout/abc")).toBe(true);
  });

  it("refuses the fake .invalid gateway, http, credentials and junk", () => {
    expect(validateGatewayRedirect("https://fake-gateway.invalid/pay/abc")).toBe(false);
    expect(validateGatewayRedirect("https://invalid/pay")).toBe(false);
    expect(validateGatewayRedirect("http://pay.example.com/checkout")).toBe(false);
    expect(validateGatewayRedirect("https://user:pass@pay.example.com/")).toBe(false);
    expect(validateGatewayRedirect("javascript:alert(1)")).toBe(false);
    expect(validateGatewayRedirect("not a url")).toBe(false);
    expect(validateGatewayRedirect("")).toBe(false);
    expect(validateGatewayRedirect(null)).toBe(false);
    expect(validateGatewayRedirect(undefined)).toBe(false);
  });

  it("recognises the fake gateway for the demo explanation", () => {
    expect(isFakeGatewayRedirect("https://fake-gateway.invalid/pay/abc")).toBe(true);
    expect(isFakeGatewayRedirect("https://pay.example.com/")).toBe(false);
    expect(isFakeGatewayRedirect(null)).toBe(false);
  });
});

describe("paymentCountdownSeconds + labels (OTA-058)", () => {
  it("counts down on the server clock value it is given", () => {
    // Device clock 5 minutes fast would say 5:00; the server-clock
    // value says the session really has 10:00 left.
    expect(paymentCountdownSeconds(inMinutes(10), NOW)).toBe(600);
    expect(paymentCountdownSeconds(inMinutes(10), NOW + 5 * 60_000)).toBe(300);
    expect(paymentCountdownSeconds(inMinutes(-1), NOW)).toBe(0);
    expect(paymentCountdownSeconds(null, NOW)).toBe(0);
    expect(paymentCountdownSeconds("junk", NOW)).toBe(0);
  });

  it("labels every server status, echoes the unknown", () => {
    expect(paymentStatusLabel("PAID")).toContain("Đã ghi nhận");
    expect(paymentStatusLabel("OPEN")).toContain("chờ thanh toán");
    expect(paymentStatusLabel(null)).toContain("Chưa mở");
    expect(paymentStatusLabel("SOMETHING")).toBe("SOMETHING");
  });
});
