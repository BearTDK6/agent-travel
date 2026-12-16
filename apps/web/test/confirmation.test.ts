import { describe, expect, it } from "vitest";
import {
  confirmationDocumentRows, confirmationView,
} from "../src/logic.js";
import type { OrderConfirmationSummary } from "../src/types.js";

/** OTA-059 (#60): confirmation screen decisions. The stage is the
 *  server's; these helpers only word it. Four states must never
 *  blur: money received, ticketing in progress, ticketed (documents
 *  per leg x passenger), refund in progress. */

const summary = (
  overrides: Partial<OrderConfirmationSummary> = {},
): OrderConfirmationSummary => ({
  stage: "awaiting-payment",
  payment: null,
  refundedTotalVnd: 0,
  ticketingStatus: "not-started",
  documents: [],
  ...overrides,
});
const paid = {
  status: "PAID" as const, amountVnd: 1_040_000, currency: "VND" as const,
  expiresAt: "2026-12-12T06:00:00.000Z", resultAt: "2026-12-12T05:30:00.000Z",
};

describe("confirmationView (OTA-059)", () => {
  it("missing summary (older payload) hides the panel", () => {
    expect(confirmationView(undefined)).toBeNull();
    expect(confirmationView(null)).toBeNull();
  });

  it("awaiting-payment stays with the payment box, no polling here", () => {
    const view = confirmationView(summary());
    expect(view?.visible).toBe(false);
    expect(view?.shouldPoll).toBe(false);
    expect(view?.label).toContain("Chờ thanh toán");
  });

  it("payment-received: tiền về, chờ xuất vé, poll, never pay again", () => {
    const view = confirmationView(summary({
      stage: "payment-received", payment: paid,
    }));
    expect(view?.visible).toBe(true);
    expect(view?.shouldPoll).toBe(true);
    expect(view?.label).toContain("Đã nhận tiền");
    expect(view?.detail).toContain("không thanh toán lại");
    expect(view?.steps.map((s) => [s.id, s.state])).toEqual([
      ["held", "done"], ["paid", "done"],
      ["ticketing", "current"], ["ticketed", "todo"],
    ]);
  });

  it("ticketing: distinct from paid and from ticketed, polls", () => {
    const view = confirmationView(summary({
      stage: "ticketing", payment: paid, ticketingStatus: "unknown",
    }));
    expect(view?.label).toContain("Đang xuất vé");
    expect(view?.shouldPoll).toBe(true);
    expect(view?.steps.find((s) => s.id === "ticketed")?.state).toBe("todo");
  });

  it("ticketed: terminal, no polling, no public link promised", () => {
    const view = confirmationView(summary({
      stage: "ticketed", payment: paid, ticketingStatus: "ticketed",
      documents: [{
        passengerIndex: 0, direction: "outbound",
        documentMasked: "***4821", status: "ISSUED",
      }],
    }));
    expect(view?.label).toContain("Đã có vé");
    expect(view?.shouldPoll).toBe(false);
    expect(view?.detail).toContain("không tạo liên kết công khai");
    expect(view?.steps.every((s) => s.state === "done")).toBe(true);
  });

  it("refund-processing vs refunded: recorded is not 'money arrived'", () => {
    const partial = confirmationView(summary({
      stage: "refund-processing", payment: paid, refundedTotalVnd: 400_000,
    }));
    expect(partial?.label).toContain("Đang xử lý hoàn");
    expect(partial?.shouldPoll).toBe(true);
    expect(partial?.steps.at(-1)).toMatchObject({ id: "refund", state: "current" });
    const full = confirmationView(summary({
      stage: "refunded",
      payment: { ...paid, status: "REFUNDED" },
      refundedTotalVnd: paid.amountVnd,
    }));
    expect(full?.label).toContain("hoàn toàn bộ");
    expect(full?.shouldPoll).toBe(false);
    expect(full?.steps.at(-1)).toMatchObject({ id: "refund", state: "done" });
    for (const view of [partial, full]) {
      expect(view?.detail).not.toContain("đã về tài khoản");
    }
  });

  it("late payment: support owns it, attention step, polls", () => {
    const view = confirmationView(summary({
      stage: "late-payment-support",
      payment: { ...paid, status: "LATE_PAID" },
    }));
    expect(view?.visible).toBe(true);
    expect(view?.shouldPoll).toBe(true);
    expect(view?.steps.find((s) => s.id === "paid")?.state).toBe("attention");
    expect(view?.detail).toContain("không thanh toán lại");
  });
});

describe("confirmationDocumentRows (OTA-059)", () => {
  const ticketed = summary({
    stage: "ticketed", payment: paid, ticketingStatus: "ticketed",
    documents: [
      { passengerIndex: 1, direction: "return", documentMasked: "***2222", status: "ISSUED" },
      { passengerIndex: 0, direction: "outbound", documentMasked: "***1111", status: "ISSUED" },
      { passengerIndex: 0, direction: "return", documentMasked: "***3333", status: "ISSUED" },
      { passengerIndex: 1, direction: "outbound", documentMasked: "***4444", status: "ISSUED" },
    ],
  });

  it("groups by leg, passenger order inside each leg", () => {
    const rows = confirmationDocumentRows(
      [{ direction: "outbound" }, { direction: "return" }], 2, ticketed);
    expect(rows).toEqual([
      { direction: "outbound", passengerIndex: 0, documentMasked: "***1111" },
      { direction: "outbound", passengerIndex: 1, documentMasked: "***4444" },
      { direction: "return", passengerIndex: 0, documentMasked: "***3333" },
      { direction: "return", passengerIndex: 1, documentMasked: "***2222" },
    ]);
  });

  it("a missing document reads null, never fabricated", () => {
    const rows = confirmationDocumentRows(
      [{ direction: "outbound" }], 2,
      summary({
        stage: "ticketed", ticketingStatus: "ticketed",
        documents: [ticketed.documents[1]],
      }));
    expect(rows[1].documentMasked).toBeNull();
  });

  it("no rows before ticketed, whatever documents claim", () => {
    expect(confirmationDocumentRows(
      [{ direction: "outbound" }], 1,
      summary({ stage: "ticketing", documents: ticketed.documents }),
    )).toEqual([]);
    expect(confirmationDocumentRows(undefined, 1, undefined)).toEqual([]);
  });

  it("falls back to document directions when legs are absent", () => {
    const rows = confirmationDocumentRows(undefined, 1, summary({
      stage: "ticketed", ticketingStatus: "ticketed",
      documents: [ticketed.documents[1]],
    }));
    expect(rows).toEqual([
      { direction: "outbound", passengerIndex: 0, documentMasked: "***1111" },
    ]);
  });
});

describe("confirmationView agency refund (#349)", () => {
  it("full agency refund words the manual agency channel, not bank/gateway", () => {
    const view = confirmationView(summary({
      stage: "refunded", refundedTotalVnd: 1_940_362,
      agencyRefundedTotalVnd: 1_940_362,
    }));
    expect(view?.label).toContain("hoàn toàn bộ");
    expect(view?.detail).toContain("thủ công qua agency");
    expect(view?.detail).not.toContain("ngân hàng/cổng thanh toán");
    expect(view?.detail).toContain("không thanh toán lại");
  });

  it("partial agency refund reads processing via agency", () => {
    const view = confirmationView(summary({
      stage: "refund-processing", refundedTotalVnd: 900_000,
      agencyRefundedTotalVnd: 900_000,
    }));
    expect(view?.detail).toContain("thủ công qua agency");
    expect(view?.detail).not.toContain("ngân hàng/cổng thanh toán");
  });

  it("gateway refund keeps the bank/gateway wording", () => {
    const view = confirmationView(summary({
      stage: "refunded", payment: paid, refundedTotalVnd: 1_040_000,
      agencyRefundedTotalVnd: 0,
    }));
    expect(view?.detail).toContain("ngân hàng/cổng thanh toán");
  });
});

describe("confirmationView steps follow hold/ticketing facts (#381)", () => {
  const step = (
    view: ReturnType<typeof confirmationView>, id: string,
  ) => view?.steps.find((s) => s.id === id)?.state;

  it("full agency refund never held: hold step is not done", () => {
    const refunded = summary({
      stage: "refunded", refundedTotalVnd: 1_940_362,
      agencyRefundedTotalVnd: 1_940_362,
    });
    expect(step(confirmationView(refunded, "EXPIRED"), "held")).toBe("todo");
    expect(step(confirmationView(refunded, "REJECTED"), "held")).toBe("todo");
    expect(step(confirmationView(refunded, "AWAITING_PAYMENT"), "held"))
      .toBe("attention");
    expect(step(confirmationView(refunded, "HELD"), "held")).toBe("done");
    // Older payload without the order status keeps the prior reading.
    expect(step(confirmationView(refunded), "held")).toBe("done");
    expect(step(confirmationView(refunded, "EXPIRED"), "refund")).toBe("done");
  });

  it("refund after ticketing keeps the ticketed steps done", () => {
    const view = confirmationView(summary({
      stage: "refund-processing", payment: paid,
      refundedTotalVnd: 400_000, ticketingStatus: "ticketed",
    }), "TICKETED");
    expect(step(view, "held")).toBe("done");
    expect(step(view, "ticketing")).toBe("done");
    expect(step(view, "ticketed")).toBe("done");
    expect(step(view, "refund")).toBe("current");
  });

  it("unticketed refund does not read as ticketing in progress", () => {
    const partial = confirmationView(summary({
      stage: "refund-processing", refundedTotalVnd: 900_000,
      agencyRefundedTotalVnd: 900_000,
    }), "HELD");
    expect(step(partial, "ticketing")).toBe("todo");
    expect(step(partial, "ticketed")).toBe("todo");
    const failed = confirmationView(summary({
      stage: "refunded", refundedTotalVnd: 1_940_362,
      agencyRefundedTotalVnd: 1_940_362, ticketingStatus: "failed",
    }), "HELD");
    expect(step(failed, "ticketing")).toBe("attention");
    expect(step(failed, "ticketed")).toBe("todo");
  });

  it("partial hold reads attention, payment-received steps unchanged", () => {
    const view = confirmationView(summary({
      stage: "payment-received", payment: paid,
    }), "PARTIAL");
    expect(step(view, "held")).toBe("attention");
    expect(step(view, "ticketing")).toBe("current");
  });
});
