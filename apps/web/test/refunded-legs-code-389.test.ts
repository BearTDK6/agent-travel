import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recordedRefundLegsCodeNote } from "../src/logic.js";

/** #389: the per-leg panel (order + OTP lookup) prints PNR/hold
 *  codes far below the refund banner; under a recorded refund the
 *  codes must read as reference-only, channel-true. */
describe("#389 per-leg PNR/hold codes follow recorded refund", () => {
  it("fully refunded via agency: codes reference-only, may rebook", () => {
    const note = recordedRefundLegsCodeNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    });
    expect(note).toContain("Agency đã ghi nhận hoàn thủ công đủ");
    expect(note).toContain("chỉ còn để đối chiếu");
    expect(note).toContain("không dựa vào các mã này để làm thủ tục bay");
    expect(note).toContain("đặt chuyến mới");
  });

  it("fully refunded via gateway: no agency claim", () => {
    const note = recordedRefundLegsCodeNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(note).toContain("ghi nhận hoàn tiền đầy đủ");
    expect(note).not.toContain("agency");
    expect(note).toContain("đặt chuyến mới");
  });

  it("partial refund keeps the do-not-pay/rebook guard", () => {
    const agency = recordedRefundLegsCodeNote({
      confirmation: {
        stage: "refund-processing", agencyRefundedTotalVnd: 500_000,
      },
    });
    expect(agency).toContain("hoàn thủ công một phần");
    expect(agency).toContain("phần còn lại");
    expect(agency).toContain("chưa thanh toán thêm và không đặt lại");
    const gateway = recordedRefundLegsCodeNote({
      confirmation: { stage: "refund-processing" },
    });
    expect(gateway).toContain("Một phần tiền");
    expect(gateway).not.toContain("agency");
    expect(gateway).toContain("không đặt lại");
  });

  it("no refund stage returns null (panel unchanged)", () => {
    expect(recordedRefundLegsCodeNote({})).toBeNull();
    expect(recordedRefundLegsCodeNote({
      confirmation: { stage: "ticketed" },
    })).toBeNull();
    expect(recordedRefundLegsCodeNote({
      confirmation: { stage: "payment-received" },
    })).toBeNull();
    expect(recordedRefundLegsCodeNote({ confirmation: null })).toBeNull();
  });

  it("App wires the note into both legs-panel call sites", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain("refundCodeNote={recordedRefundLegsCodeNote(order)}");
    expect(app.split("recordedRefundLegsCodeNote(order)").length - 1)
      .toBe(2);
    expect(app).toContain("rows.some((r) => r.pnr?.trim() || r.holdCode)");
  });
});
