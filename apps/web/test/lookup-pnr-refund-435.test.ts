import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lookupPnrRefundNote } from "../src/logic.js";

/** #435: the OTP lookup facts table printed the order PNR bare.
 *  The reference-only code note (#389/#417) lives in the per-leg
 *  panel, which does not render for a one-way payload without leg
 *  detail; the footer warning (#419) sits at the screen's foot.
 *  The note must sit next to the PNR itself. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#435 lookup PNR note follows recorded refund", () => {
  it("fully recorded refund: reference-only, channel-true", () => {
    const agency = lookupPnrRefundNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    });
    expect(agency).toContain("Agency đã ghi nhận hoàn thủ công đủ");
    expect(agency).toContain("chỉ còn để đối chiếu");
    expect(agency).toContain("không dựa vào mã này để làm thủ tục bay");
    const gateway = lookupPnrRefundNote({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(gateway).toContain("Khoản hoàn đã được ghi nhận đầy đủ");
    expect(gateway).not.toContain("Agency");
    expect(gateway).toContain("không dựa vào mã này để làm thủ tục bay");
  });

  it("partial recorded refund keeps the not-yet guard", () => {
    const agency = lookupPnrRefundNote({
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 900_000 },
    });
    expect(agency).toContain("Agency đã ghi nhận hoàn thủ công một phần");
    expect(agency).toContain("chưa dựa vào mã này để làm thủ tục bay");
    expect(agency).toContain("cho tới khi bộ phận hỗ trợ xác nhận");
    const gateway = lookupPnrRefundNote({
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 0 },
    });
    expect(gateway).toContain("Một phần tiền đã được ghi nhận hoàn");
    expect(gateway).not.toContain("Agency");
    expect(gateway).toContain("chưa dựa vào mã này để làm thủ tục bay");
  });

  it("no recorded refund keeps the bare PNR row", () => {
    expect(lookupPnrRefundNote({})).toBeNull();
    expect(lookupPnrRefundNote({ confirmation: null })).toBeNull();
    expect(lookupPnrRefundNote({
      confirmation: { stage: "ticketed" },
    })).toBeNull();
    expect(lookupPnrRefundNote({
      confirmation: { stage: "payment-received" },
    })).toBeNull();
  });

  it("no money-arrival or timing promise", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      for (const agencyRefundedTotalVnd of [0, 900_000]) {
        const note = lookupPnrRefundNote({
          confirmation: { stage, agencyRefundedTotalVnd },
        }) ?? "";
        expect(note).not.toMatch(/đã về tài khoản|trong \d+ ngày|ngày làm việc/);
      }
    }
  });

  it("lookup facts row renders the note next to the PNR", () => {
    expect(app).toContain("lookupPnrRefundNote(order)");
    const pnrRow = app.lastIndexOf("Mã đặt chỗ (PNR)");
    const noteUse = app.indexOf("lookupPnrRefundNote(order)", pnrRow);
    expect(pnrRow).toBeGreaterThan(-1);
    expect(noteUse).toBeGreaterThan(pnrRow);
    expect(noteUse - pnrRow).toBeLessThan(600);
  });
});
