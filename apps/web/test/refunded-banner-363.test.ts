/**
 * #363: HELD/TICKETED/lookup banners follow a recorded refund —
 * guidance (#359) alone left "✓ Đã có vé" / "chứng từ sẽ gửi" /
 * "đang chờ đối soát" on the visible banner after a manual agency
 * refund was recorded.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recordedRefundBanner } from "../src/logic.js";

describe("#363 recorded refund banner", () => {
  it("fully agency-refunded: agency label, do-not-fly notice", () => {
    const b = recordedRefundBanner({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 1_940_362 },
    });
    expect(b?.label).toBe("Agency đã ghi nhận hoàn thủ công đủ");
    expect(b?.notice).toContain("hoàn thủ công đủ");
    expect(b?.notice).toContain("không dựa vào đơn này để làm thủ tục bay");
    expect(b?.notice).not.toContain("chứng từ sẽ gửi");
  });

  it("partially agency-refunded: remainder stays manual, no promise", () => {
    const b = recordedRefundBanner({
      confirmation: { stage: "refund-processing", agencyRefundedTotalVnd: 900_000 },
    });
    expect(b?.label).toBe("Agency đã ghi nhận hoàn thủ công một phần");
    expect(b?.notice).toContain("phần còn lại");
    expect(b?.notice).toContain("không cam kết trước số tiền/thời gian hoàn");
  });

  it("gateway refund never claims the agency channel", () => {
    const full = recordedRefundBanner({
      confirmation: { stage: "refunded", agencyRefundedTotalVnd: 0 },
    });
    expect(full?.label).toBe("Đã ghi nhận hoàn tiền đầy đủ");
    expect(full?.notice).not.toContain("Agency");
    const partial = recordedRefundBanner({
      confirmation: { stage: "refund-processing" },
    });
    // #437: gateway partial label now names the partial refund.
    expect(partial?.label).toContain("hoàn một phần");
    expect(partial?.notice).not.toContain("Agency");
  });

  it("non-refund stages keep prior banners (null)", () => {
    for (const stage of ["awaiting-payment", "payment-received",
      "ticketing", "ticketed", "late-payment-support"]) {
      expect(recordedRefundBanner({ confirmation: { stage } })).toBeNull();
    }
    expect(recordedRefundBanner({})).toBeNull();
    expect(recordedRefundBanner({ confirmation: null })).toBeNull();
  });

  it("App banners and lookup sub-notice consume the helper", () => {
    const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    // HELD + TICKETED headings/notices and the lookup HELD notice.
    expect(app).toContain("refundBanner ? refundBanner.label");
    expect(app).toContain("refundBanner.notice");
    expect(app).toContain("recordedRefundBanner(order)?.notice");
    // Ticketed success copy only when no recorded refund.
    expect(app).toContain('{refundBanner ? refundBanner.label : "✓ Đã có vé"}');
  });
});
