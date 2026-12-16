import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel } from "../src/logic.js";

/** #475: the web order/lookup screens printed a bare "Tổng tiền"
 *  label next to the amount after a recorded refund — readable as
 *  an amount still due, contradicting the do-not-pay guard (the
 *  email total line was fixed in #473). */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#475 web total label follows recorded refund", () => {
  it("fully/partially recorded refund: reference-only label", () => {
    for (const stage of ["refunded", "refund-processing"]) {
      expect(orderTotalLabel({ confirmation: { stage } }, "Tổng tiền"))
        .toBe("Tổng tiền (chỉ để đối chiếu)");
      expect(orderTotalLabel(
        { confirmation: { stage } }, "Tổng tiền hãng xác nhận"))
        .toBe("Tổng tiền hãng xác nhận (chỉ để đối chiếu)");
    }
  });

  it("no recorded refund keeps the prior label", () => {
    expect(orderTotalLabel({}, "Tổng tiền")).toBe("Tổng tiền");
    expect(orderTotalLabel({ confirmation: null }, "Tổng tiền"))
      .toBe("Tổng tiền");
    for (const stage of ["ticketed", "payment-received", "held"]) {
      expect(orderTotalLabel({ confirmation: { stage } }, "Tổng tiền"))
        .toBe("Tổng tiền");
    }
  });

  it("order screen, lookup screen and held banner use the helper", () => {
    expect(app).toContain('orderTotalLabel(order, "Tổng tiền")');
    expect(app).toContain('orderTotalLabel(order, "Tổng tiền hãng xác nhận")');
    // No bare total label left in the facts tables.
    expect(app).not.toContain("<dt>Tổng tiền</dt>");
    expect(app).not.toContain("<dt>Tổng tiền hãng xác nhận</dt>");
    expect(app).not.toContain("<p>Tổng tiền hãng xác nhận:");
  });
});
