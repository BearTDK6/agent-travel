import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { orderTotalLabel } from "../src/logic.js";

/** #501: after #475–#499 the money/code/deadline/document and
 *  itinerary headings gained "(chỉ để đối chiếu)" once a refund
 *  was recorded, but three panel titles still printed bare —
 *  "Xác nhận thanh toán & vé" (confirmation panel, order + OTP
 *  lookup), "Đối chiếu với hãng (Retrieve)" and the lookup
 *  "Thanh toán (chỉ xem)" — readable as a ticket/payment still
 *  in force next to the refund banner. */
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("#501 panel headings follow recorded refund", () => {
  it("heading labels are reference-only after refund", () => {
    expect(orderTotalLabel(
      { confirmation: { stage: "refunded" } },
      "Xác nhận thanh toán & vé"))
      .toBe("Xác nhận thanh toán & vé (chỉ để đối chiếu)");
    expect(orderTotalLabel(
      { confirmation: { stage: "refund-processing" } },
      "Đối chiếu với hãng (Retrieve)"))
      .toBe("Đối chiếu với hãng (Retrieve) (chỉ để đối chiếu)");
    expect(orderTotalLabel(
      { confirmation: { stage: "ticketed" } },
      "Thanh toán (chỉ xem)"))
      .toBe("Thanh toán (chỉ xem)");
    expect(orderTotalLabel({ confirmation: null },
      "Xác nhận thanh toán & vé"))
      .toBe("Xác nhận thanh toán & vé");
  });

  it("panels route headings via the helper, none bare", () => {
    expect(app).toContain(
      'orderTotalLabel({ confirmation: c }, "Xác nhận thanh toán & vé")');
    expect(app).toContain(
      'orderTotalLabel(p.order, "Đối chiếu với hãng (Retrieve)")');
    expect(app).toContain(
      'orderTotalLabel(order, "Thanh toán (chỉ xem)")');
    expect(app).not.toContain("<h3>Xác nhận thanh toán &amp; vé</h3>");
    expect(app).not.toContain("<h3>Đối chiếu với hãng (Retrieve)</h3>");
    expect(app).not.toContain("<h3>Thanh toán (chỉ xem)</h3>");
  });
});
