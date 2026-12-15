import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AGENCY_REFUND_OUTCOMES, EMPTY_AGENCY_REFUND_FORM,
  allowedSupportActions, validateAgencyRefund,
} from "../src/logic.js";

/**
 * #171: manual agency refund recording on the support console. The
 * agency holds the money and has no cancel/refund API — the form
 * only records the reported outcome, capped at the agency-held sum.
 */
describe("#171 agency refund form logic", () => {
  it("allowlist carries record-agency-refund, nothing money-moving", () => {
    expect(allowedSupportActions(["record-agency-refund", "refund", "pay"]))
      .toEqual(["record-agency-refund"]);
    expect(AGENCY_REFUND_OUTCOMES.map((o) => o.id)).toEqual([
      "REQUESTED", "APPROVED", "REFUNDED", "REJECTED",
    ]);
    expect(EMPTY_AGENCY_REFUND_FORM.outcome).toBe("REQUESTED");
  });

  it("validates outcome, amount cap and evidence charset", () => {
    const held = 1_940_362;
    expect(validateAgencyRefund(
      { outcome: "REFUNDED", amountVnd: "1900000", evidenceRef: "AG-2026-001" },
      held)).toBeNull();
    expect(validateAgencyRefund(
      { outcome: "REFUNDED", amountVnd: "1940363", evidenceRef: "AG-1" },
      held)).toContain("vượt quá");
    expect(validateAgencyRefund(
      { outcome: "DONE", amountVnd: "1000", evidenceRef: "AG-1" },
      held)).toContain("kết quả");
    expect(validateAgencyRefund(
      { outcome: "APPROVED", amountVnd: "1.000", evidenceRef: "AG-1" },
      held)).toContain("nguyên dương");
    expect(validateAgencyRefund(
      { outcome: "APPROVED", amountVnd: "1000", evidenceRef: "a b@c" },
      held)).toContain("Mã bằng chứng");
  });

  it("console renders the form only from the server action, no CSS change", () => {
    const screen = readFileSync(
      new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
    expect(screen).toContain(
      'actions.includes("record-agency-refund")');
    expect(screen).toContain("Ghi nhận hoàn thủ công qua agency");
    expect(screen).toContain("không chuyển tiền");
    expect(screen).toContain("recordAgencyRefund");
  });
});
