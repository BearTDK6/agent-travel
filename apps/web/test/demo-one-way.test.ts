import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseHashRoute } from "../src/logic.js";

/** OTA-010 (#11) — phía FE của demo một chiều HAN→SGN: mặc định
 *  HAN→SGN, checkout chống tạo trùng khi double-submit/retry, và tải
 *  lại trang ở hash đơn hàng khôi phục đúng đơn trong cùng phiên mà
 *  không gửi lại Book. Hành trình API end-to-end nằm ở
 *  apps/api/test/demo-one-way.test.ts; ở đây route parser được test
 *  trực tiếp, phần nối dây React là source assertion (suite không có
 *  trình duyệt, cùng phong cách OTA-008/048). */

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

describe("OTA-010 demo một chiều HAN→SGN (FE)", () => {
  it("mặc định tìm HAN → SGN", () => {
    const hanAt = app.indexOf('code: "HAN"');
    const sgnAt = app.indexOf('code: "SGN"');
    expect(hanAt).toBeGreaterThan(-1);
    expect(sgnAt).toBeGreaterThan(hanAt);
    expect(app).toContain("useState<Airport>(FALLBACK_AIRPORTS[0])");
    expect(app).toContain("useState<Airport>(FALLBACK_AIRPORTS[1])");
  });

  it("checkout tái dùng Idempotency-Key + orderId đã tạo khi retry", () => {
    // Key ổn định theo mount checkout: double-click/retry gửi cùng key,
    // server replay đúng một đơn (chứng minh ở test API OTA-010).
    expect(app).toContain("const orderKey = useRef(newIdempotencyKey())");
    expect(app).toContain("const bookKey = useRef(newIdempotencyKey())");
    expect(app).toContain("const createdOrderId = useRef<string | null>(null)");
    expect(app).toContain("let orderId = createdOrderId.current");
    expect(app).toContain("createdOrderId.current = orderId");
    // Nút giữ chỗ khóa trong lúc gửi, hold() tự chặn khi đang gửi.
    expect(app).toContain("if (submitting) return;");
    expect(app).toContain("disabled={submitting || !consentValid || !holdSales.enabled}");
  });

  it("tải lại ở hash đơn hàng khôi phục đúng đơn, màn đơn chỉ đọc", () => {
    expect(parseHashRoute("#/don-hang/ord-1")).toEqual({ kind: "order", orderId: "ord-1" });
    // Sau giữ chỗ FE ghi orderId vào hash; khởi tạo app đọc lại hash đó
    // nên reload mở thẳng màn đơn trong cùng phiên cookie.
    expect(app).toContain("window.location.hash = `/don-hang/${encodeURIComponent(id)}`");
    expect(app).toContain('return route.kind === "order" ? route.orderId : null');
    // Màn đơn chỉ GET: reload/poll không bao giờ gửi lại create/book.
    const orderScreen = app.slice(app.indexOf("function OrderScreen"));
    expect(orderScreen).toContain("api.getOrder(p.orderId)");
    expect(orderScreen).not.toContain("api.createOrder");
    expect(orderScreen).not.toContain("api.bookOrder");
  });
});
