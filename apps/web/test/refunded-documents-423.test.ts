import { describe, expect, it } from "vitest";
import {
  confirmationDocumentRefundNote, confirmationDocumentRows,
} from "../src/logic.js";
import type { OrderConfirmationSummary } from "../src/types.js";

/** #423: a refund recorded after ticketing moves the stage to
 *  refund-processing/refunded; the masked documents must stay
 *  listed for reference (panel step still reads "Đã có vé") with a
 *  not-to-fly note, instead of vanishing. No ticket issued = no
 *  rows and no note, whatever the stage claims. */

const docs = [
  { passengerIndex: 0, direction: "outbound" as const, documentMasked: "***1111", status: "ISSUED" as const },
  { passengerIndex: 0, direction: "return" as const, documentMasked: "***2222", status: "ISSUED" as const },
];
const summary = (
  overrides: Partial<OrderConfirmationSummary> = {},
): OrderConfirmationSummary => ({
  stage: "ticketed",
  payment: null,
  refundedTotalVnd: 0,
  ticketingStatus: "ticketed",
  documents: docs,
  ...overrides,
});
const legs = [{ direction: "outbound" }, { direction: "return" }];

describe("#423 documents after a recorded refund", () => {
  it("full refund after ticketing: rows stay, note allows a new trip", () => {
    const c = summary({ stage: "refunded", refundedTotalVnd: 1_040_000 });
    expect(confirmationDocumentRows(legs, 1, c)).toEqual([
      { direction: "outbound", passengerIndex: 0, documentMasked: "***1111" },
      { direction: "return", passengerIndex: 0, documentMasked: "***2222" },
    ]);
    const note = confirmationDocumentRefundNote(c);
    expect(note).toContain("chỉ còn để đối chiếu");
    expect(note).toContain("không dựa vào chứng từ/vé này để làm thủ tục bay");
    expect(note).toContain("đặt chuyến mới");
  });

  it("partial refund after ticketing: rows stay, guard until support confirms", () => {
    const c = summary({ stage: "refund-processing", refundedTotalVnd: 400_000 });
    expect(confirmationDocumentRows(legs, 1, c)).toHaveLength(2);
    const note = confirmationDocumentRefundNote(c);
    expect(note).toContain("chỉ để đối chiếu");
    expect(note).toContain("chưa dựa vào chứng từ/vé này để làm thủ tục bay");
    expect(note).toContain("chưa đặt lại");
    expect(note).not.toContain("đặt chuyến mới");
  });

  it("refund with no ticket issued: no rows, no note", () => {
    for (const stage of ["refunded", "refund-processing"] as const) {
      const c = summary({ stage, ticketingStatus: "not-started", documents: docs });
      expect(confirmationDocumentRows(legs, 1, c)).toEqual([]);
      expect(confirmationDocumentRefundNote(c)).toBeNull();
    }
  });

  it("ticketed stage unchanged: rows, no refund note", () => {
    const c = summary();
    expect(confirmationDocumentRows(legs, 1, c)).toHaveLength(2);
    expect(confirmationDocumentRefundNote(c)).toBeNull();
  });

  it("pre-ticketing stages still list nothing", () => {
    for (const stage of ["ticketing", "payment-received"] as const) {
      const c = summary({ stage, ticketingStatus: "unknown" });
      expect(confirmationDocumentRows(legs, 1, c)).toEqual([]);
      expect(confirmationDocumentRefundNote(c)).toBeNull();
    }
    expect(confirmationDocumentRows(legs, 1, undefined)).toEqual([]);
    expect(confirmationDocumentRefundNote(undefined)).toBeNull();
  });
});
