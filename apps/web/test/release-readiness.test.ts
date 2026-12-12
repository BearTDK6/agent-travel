import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";
import {
  buildIdLabel, holdGate, normalizeSystemConfig, safeExternalUrl,
} from "../src/logic.js";

/** OTA-071 (#72): cờ mở bán, link hỗ trợ/điều khoản an toàn, payload
 *  SystemConfig hỏng không crash/không tự bật cờ, trang tĩnh trung
 *  thực và sẵn sàng rollback. Dữ liệu test là dữ liệu giả. */

describe("holdGate — kill-switch cờ mở bán giữ chỗ (OTA-071)", () => {
  it("mặc định demo hold=true: mở bán, không thông báo", () => {
    expect(holdGate(DEFAULT_SYSTEM_CONFIG)).toEqual({ enabled: true, message: null });
  });

  it("hold=false: khóa giữ chỗ, thông báo chưa mở bán kèm kênh hỗ trợ từ config", () => {
    const gate = holdGate({
      featureFlags: { hold: false, payment: false, ticketing: false },
      supportChannelLabel: "Hỗ trợ giả lập",
      supportPhone: "0900000000",
      supportEmail: "ho-tro@example.com",
    });
    expect(gate.enabled).toBe(false);
    expect(gate.message).toContain("Chưa mở bán giữ chỗ trực tuyến");
    expect(gate.message).toContain("Hỗ trợ giả lập");
    expect(gate.message).toContain("0900000000");
    expect(gate.message).toContain("ho-tro@example.com");
  });

  it("hold=false và không có phone/email: vẫn nêu nhãn kênh hỗ trợ", () => {
    const gate = holdGate({
      featureFlags: { hold: false, payment: true, ticketing: true },
      supportChannelLabel: "Hỗ trợ Muse",
      supportPhone: null,
      supportEmail: null,
    });
    expect(gate.enabled).toBe(false);
    expect(gate.message).toContain("Hỗ trợ Muse");
    expect(gate.message).not.toContain("null");
  });
});

describe("safeExternalUrl — chỉ link https sạch (OTA-071)", () => {
  it("chấp nhận https hợp lệ, trả href đã chuẩn hóa", () => {
    expect(safeExternalUrl("https://example.com/ho-tro"))
      .toBe("https://example.com/ho-tro");
    expect(safeExternalUrl("  https://example.com/dieu-khoan?v=1  "))
      .toBe("https://example.com/dieu-khoan?v=1");
  });

  it.each([
    ["javascript:alert(1)", "javascript:"],
    ["http://example.com/ho-tro", "http:"],
    ["data:text/html;base64,AAAA", "data:"],
    ["https://user:pass@example.com/ho-tro", "credentials"],
    ["https://user@example.com/ho-tro", "credentials"],
    ["https://support.example.invalid/ho-tro", ".invalid"],
    ["https://example.invalid/dieu-khoan", ".invalid"],
    ["/ho-tro", "relative"],
    ["example.com/ho-tro", "thiếu scheme"],
    ["https://exa mple.com/ho-tro", "khoảng trắng"],
    ["", "rỗng"],
    ["   ", "toàn khoảng trắng"],
  ])("từ chối %s (%s) → hiện text thường, không link", (value) => {
    expect(safeExternalUrl(value)).toBeNull();
  });

  it.each([null, undefined, 42, true, {}, []])(
    "từ chối giá trị không phải chuỗi: %s", (value) => {
      expect(safeExternalUrl(value)).toBeNull();
    });
});

describe("normalizeSystemConfig — payload hỏng không crash, không tự bật cờ (OTA-071)", () => {
  it.each([null, undefined, "hỏng", 42, true, [1, 2, 3]])(
    "payload không phải object (%s): mặc định seed nhưng mọi cờ tắt", (payload) => {
      const config = normalizeSystemConfig(payload);
      expect(config.brandName).toBe(DEFAULT_SYSTEM_CONFIG.brandName);
      expect(config.featureFlags).toEqual(
        { hold: false, payment: false, ticketing: false });
    });

  it("thiếu featureFlags: cờ fail-closed, trường hợp lệ khác vẫn giữ", () => {
    const config = normalizeSystemConfig({
      brandName: "Thương Hiệu Giả", supportPhone: "0900000000",
    });
    expect(config.brandName).toBe("Thương Hiệu Giả");
    expect(config.supportPhone).toBe("0900000000");
    expect(config.featureFlags).toEqual(
      { hold: false, payment: false, ticketing: false });
  });

  it.each([
    [{ featureFlags: "bật hết" }],
    [{ featureFlags: [true, true, true] }],
    [{ featureFlags: null }],
    [{ featureFlags: { hold: "true", payment: 1, ticketing: "yes" } }],
    [{ featureFlags: { payment: true } }], // thiếu hold/ticketing
  ])("featureFlags hỏng/thiếu một phần %j: chỉ true tường minh mới bật", (payload) => {
    const config = normalizeSystemConfig(payload);
    expect(config.featureFlags.hold).toBe(false);
    expect(config.featureFlags.ticketing).toBe(false);
    if (payload.featureFlags && typeof payload.featureFlags === "object" &&
        !Array.isArray(payload.featureFlags) &&
        (payload.featureFlags as { payment?: unknown }).payment === true) {
      expect(config.featureFlags.payment).toBe(true);
    } else {
      expect(config.featureFlags.payment).toBe(false);
    }
  });

  it("payload hợp lệ đầy đủ: giữ nguyên mọi trường, kể cả cờ bật tường minh", () => {
    const config = normalizeSystemConfig({
      ...DEFAULT_SYSTEM_CONFIG,
      brandName: "Thương Hiệu Giả",
      featureFlags: { hold: true, payment: true, ticketing: false },
      supportContactUrl: "https://example.com/ho-tro",
      termsUrl: "https://example.com/dieu-khoan",
    });
    expect(config.brandName).toBe("Thương Hiệu Giả");
    expect(config.featureFlags).toEqual(
      { hold: true, payment: true, ticketing: false });
    expect(config.supportContactUrl).toBe("https://example.com/ho-tro");
    expect(config.termsUrl).toBe("https://example.com/dieu-khoan");
  });

  it("trường sai kiểu về mặc định từng trường, không kéo theo trường khác", () => {
    const config = normalizeSystemConfig({
      version: "một",
      brandName: 42,
      brandTagline: "",
      primaryColor: "red; background:url(x)",
      accentColor: "#123abc",
      serviceFeeDisplay: "miễn phí",
      supportChannelLabel: null,
      supportContactUrl: 123,
      supportPhone: "",
      termsVersion: ["2026"],
      termsUrl: { href: "https://example.com" },
      featureFlags: { hold: true, payment: false, ticketing: false },
    });
    expect(config.version).toBe(DEFAULT_SYSTEM_CONFIG.version);
    expect(config.brandName).toBe(DEFAULT_SYSTEM_CONFIG.brandName);
    expect(config.brandTagline).toBe(DEFAULT_SYSTEM_CONFIG.brandTagline);
    expect(config.primaryColor).toBe(DEFAULT_SYSTEM_CONFIG.primaryColor);
    expect(config.accentColor).toBe("#123abc");
    expect(config.serviceFeeDisplay).toBe(DEFAULT_SYSTEM_CONFIG.serviceFeeDisplay);
    expect(config.supportChannelLabel).toBe(DEFAULT_SYSTEM_CONFIG.supportChannelLabel);
    expect(config.supportContactUrl).toBeNull();
    expect(config.supportPhone).toBeNull();
    expect(config.termsVersion).toBe(DEFAULT_SYSTEM_CONFIG.termsVersion);
    expect(config.termsUrl).toBeNull();
    expect(config.featureFlags.hold).toBe(true);
  });

  it("passengerTypesEnabled/featuredRoutes: giữ phần hợp lệ, lọc phần hỏng", () => {
    const config = normalizeSystemConfig({
      passengerTypesEnabled: { ADT: true, CHD: "có", INF: false },
      featuredRoutes: [
        { origin: "HAN", destination: "SGN", roundTrip: false },
        { origin: "HAN" },
        "HAN-SGN",
        { origin: "", destination: "DAD", roundTrip: true },
      ],
      featureFlags: { hold: true, payment: false, ticketing: false },
    });
    expect(config.passengerTypesEnabled).toEqual({
      ADT: true,
      CHD: DEFAULT_SYSTEM_CONFIG.passengerTypesEnabled.CHD,
      INF: false,
    });
    expect(config.featuredRoutes).toEqual([
      { origin: "HAN", destination: "SGN", roundTrip: false },
    ]);
    const broken = normalizeSystemConfig({ featuredRoutes: "HAN-SGN" });
    expect(broken.featuredRoutes).toEqual(DEFAULT_SYSTEM_CONFIG.featuredRoutes);
  });
});

describe("buildIdLabel — mã bản dựng hiển thị khi có (OTA-071)", () => {
  it("chấp nhận token ngắn an toàn", () => {
    expect(buildIdLabel("2026.12.12-abc123")).toBe("2026.12.12-abc123");
    expect(buildIdLabel("  v1_2 ")).toBe("v1_2");
  });

  it.each([undefined, null, "", "   ", "<script>", "a b", "-dẫn đầu",
    "x".repeat(65), 42])("từ chối %s → không hiển thị", (value) => {
    expect(buildIdLabel(value)).toBeNull();
  });
});

describe("trang tĩnh trung thực + wiring App (OTA-071)", () => {
  const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const robotsTxt = readFileSync(new URL("../public/robots.txt", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  it("index.html: title không hard-code thương hiệu, meta không hứa thanh toán/vé điện tử", () => {
    expect(indexHtml).toContain("<title>Vé máy bay nội địa</title>");
    expect(indexHtml).not.toContain("Muse Travel");
    expect(indexHtml).not.toContain("thanh toán và nhận vé điện tử");
    expect(indexHtml).not.toContain("vé điện tử");
    expect(indexHtml).toContain("vé máy bay nội địa");
    expect(indexHtml).toContain('<meta name="robots" content="index, follow" />');
  });

  it("robots.txt nhất quán: chặn /api/ + /health, không sitemap bịa", () => {
    expect(robotsTxt).toContain("Disallow: /api/");
    expect(robotsTxt).toContain("Disallow: /health");
    expect(robotsTxt).not.toMatch(/^Sitemap:/m);
  });

  it("App: cổng hold khóa cả nút lẫn hold() trước khi tạo đơn", () => {
    expect(app).toContain("holdGate(p.config)");
    expect(app).toContain("disabled={submitting || !consentValid || !holdSales.enabled}");
    const guardAt = app.indexOf("if (!holdSales.enabled)");
    const createAt = app.indexOf("api.createOrder");
    expect(guardAt).toBeGreaterThan(-1);
    expect(createAt).toBeGreaterThan(guardAt);
    expect(app).toContain("Chưa mở bán giữ chỗ");
  });

  it("App: link hỗ trợ/điều khoản qua safeExternalUrl, title từ brandName, build id tùy chọn", () => {
    expect(app).toContain("safeExternalUrl(config.supportContactUrl)");
    expect(app).toContain("safeExternalUrl(config.termsUrl)");
    expect(app).toContain("safeExternalUrl(p.config.supportContactUrl)");
    expect(app).toContain("safeExternalUrl(p.config.termsUrl)");
    expect(app).toContain('rel="noopener noreferrer"');
    expect(app).toContain("document.title = `${config.brandName} — Vé máy bay nội địa`");
    expect(app).toContain("buildIdLabel(import.meta.env.VITE_BUILD_ID)");
  });

  it("docs/release-rollback.md: kill-switch, cache, migration, kiểm tra sau rollback", () => {
    const docs = readFileSync(
      new URL("../../../docs/release-rollback.md", import.meta.url), "utf8");
    expect(docs).toContain("payment");
    expect(docs).toContain("ticketing");
    expect(docs).toContain("hold");
    expect(docs).toContain("no-store");
    expect(docs).toContain("immutable");
    expect(docs).toContain("VITE_BUILD_ID");
    expect(docs).toContain("migration");
  });
});
