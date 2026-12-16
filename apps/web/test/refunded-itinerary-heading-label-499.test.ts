import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel } from "../src/logic.js";

/** #499: after #475–#497 the money/code/deadline/document labels
 *  gained "(chỉ để đối chiếu)" once a refund was recorded, but the
 *  itinerary headings still printed bare — "Hành trình" /
 *  "Hành khách" on the order and OTP-lookup screens and the
 *  per-leg panel title — readable as a trip still flyable. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#499 itinerary headings follow recorded refund", () => {
  it("heading labels are reference-only after refund", () => {
    expect(orderTotalLabel(
      { confirmation: { stage: "refunded" } }, "Hành trình"))
      .toBe("Hành trình (chỉ để đối chiếu)");
    expect(orderTotalLabel(
      { confirmation: { stage: "refund-processing" } }, "Hành khách"))
      .toBe("Hành khách (chỉ để đối chiếu)");
    expect(orderTotalLabel(
      { confirmation: { stage: "ticketed" } }, "Hành trình"))
      .toBe("Hành trình");
    expect(orderTotalLabel({ confirmation: null }, "Hành khách"))
      .toBe("Hành khách");
  });

  it("order and lookup screens route headings via the helper", () => {
    expect(app.match(/orderTotalLabel\(order, "Hành trình"\)/g))
      .toHaveLength(2);
    expect(app.match(/orderTotalLabel\(order, "Hành khách"\)/g))
      .toHaveLength(2);
    expect(app).not.toContain("<h3>Hành trình</h3>");
    expect(app).not.toContain("<h3>Hành khách</h3>");
  });

  it("per-leg panel title follows refundReferenceOnly", () => {
    expect(app).toContain(
      'p.refundReferenceOnly ? " (chỉ để đối chiếu)" : ""}</h3>');
    expect(app).not.toContain(
      '"Chi tiết chiều bay"}</h3>');
  });
});
