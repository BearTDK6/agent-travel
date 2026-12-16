import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel } from "../src/logic.js";

/** #507: after #475–#505 the money/code/deadline/document and
 *  panel-heading labels gained "(chỉ để đối chiếu)" once a refund
 *  was recorded, but the OTP lookup order-facts block still printed
 *  bare "Thanh toán" / "Hạn giữ / thanh toán" labels — readable as
 *  a payment/deadline still in force next to the refund banner. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#507 lookup fact labels follow recorded refund", () => {
  it("fact labels are reference-only after refund", () => {
    expect(orderTotalLabel(
      { confirmation: { stage: "refunded" } }, "Thanh toán"))
      .toBe("Thanh toán (chỉ để đối chiếu)");
    expect(orderTotalLabel(
      { confirmation: { stage: "refund-processing" } },
      "Hạn giữ / thanh toán"))
      .toBe("Hạn giữ / thanh toán (chỉ để đối chiếu)");
    expect(orderTotalLabel(
      { confirmation: { stage: "ticketed" } }, "Thanh toán"))
      .toBe("Thanh toán");
    expect(orderTotalLabel({ confirmation: null },
      "Hạn giữ / thanh toán"))
      .toBe("Hạn giữ / thanh toán");
  });

  it("lookup facts route labels via the helper, none bare", () => {
    expect(app).toContain(
      '<dt>{orderTotalLabel(order, "Thanh toán")}</dt>');
    expect(app.match(
      /<dt>\{orderTotalLabel\(order, "Hạn giữ \/ thanh toán"\)\}<\/dt>/g))
      .toHaveLength(2);
    expect(app).not.toContain("<dt>Thanh toán</dt>");
    expect(app).not.toContain("<dt>Hạn giữ / thanh toán</dt>");
  });
});
