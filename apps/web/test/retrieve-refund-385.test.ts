import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { retrieveComparisonRefundNote } from "../src/logic.js";

/** #385: the Retrieve panel must follow a recorded refund instead
 *  of printing a live-looking PNR plus "không đặt lại". */
describe("#385 retrieve panel note follows recorded refund", () => {
  it("fully refunded via agency: PNR is reference-only, rebook ok", () => {
    const note = retrieveComparisonRefundNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    });
    expect(note).toContain("Agency đã ghi nhận hoàn thủ công đủ");
    expect(note).toContain("chỉ còn để đối chiếu");
    expect(note).toContain("không dựa vào đơn này để làm thủ tục bay");
    expect(note).toContain("đặt chuyến khác");
    expect(note).not.toContain("không đặt lại");
  });

  it("fully refunded via gateway: no agency claim", () => {
    const note = retrieveComparisonRefundNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(note).toContain("ghi nhận hoàn tiền đầy đủ");
    expect(note).not.toContain("Agency");
    expect(note).not.toContain("không đặt lại");
  });

  it("partial agency refund keeps the guard, remainder manual", () => {
    const note = retrieveComparisonRefundNote({
      confirmation: {
        stage: "refund-processing", agencyRefundedTotalVnd: 500_000,
      },
    });
    expect(note).toContain("hoàn thủ công một phần");
    expect(note).toContain("phần còn lại");
    expect(note).toContain("chưa thanh toán thêm và không đặt lại");
  });

  it("partial gateway refund: no agency claim, guard kept", () => {
    const note = retrieveComparisonRefundNote({
      confirmation: { stage: "refund-processing" },
    });
    expect(note).toContain("Một phần tiền");
    expect(note).not.toContain("agency");
    expect(note).toContain("không đặt lại");
  });

  it("no refund stage returns null (prior note unchanged)", () => {
    expect(retrieveComparisonRefundNote({})).toBeNull();
    expect(retrieveComparisonRefundNote({
      confirmation: { stage: "ticketed" },
    })).toBeNull();
    expect(retrieveComparisonRefundNote({
      confirmation: null,
    })).toBeNull();
  });

  it("panel renders the refund note ahead of the mismatch note", () => {
    const app = readFileSync(
      new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).toContain(
      "const refundNote = retrieveComparisonRefundNote(p.order);");
    expect(app).toContain("{refundNote ? (");
  });
});
