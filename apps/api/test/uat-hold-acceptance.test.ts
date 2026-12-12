/**
 * OTA-050 (#51): hold acceptance record (docs/uat-hold-acceptance.md).
 *
 * The record was approved for the fake/mock scope under PO delegation
 * on 2026-12-12. These tests pin that approval wording (never a forged
 * PO sign-off), keep the real-BGT gaps explicit, and re-check the
 * acceptance rule "no collection enabled" against the capability
 * guard that ships today.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SYSTEM_CONFIG, type SystemConfig } from "@ota/contracts";
import {
  applyPaymentCapabilityGuard,
  paymentCapabilityFromEnv,
} from "../src/payment-capability.js";

const doc = readFileSync(
  new URL("../../../docs/uat-hold-acceptance.md", import.meta.url),
  "utf8",
);

describe("OTA-050 hold acceptance record", () => {
  it("records P0 fake/mock acceptance with sanitized evidence", () => {
    expect(doc).toContain("đạt toàn bộ 7/7 kịch bản (a–g)");
    expect(doc).toContain("33/33 PASS");
    expect(doc).toContain("dữ liệu giả");
  });

  it("is approved under PO delegation, not a forged PO sign-off", () => {
    expect(doc).toContain("Biên bản chốt (2026-12-12 tối, theo ủy quyền PO)");
    expect(doc).toContain("không phải chữ ký\n  duyệt trực tiếp của PO");
    expect(doc).not.toContain("để trống chờ PO ký");
  });

  it("keeps real-BGT verification explicitly unmet and tracked externally", () => {
    expect(doc).toContain("Chưa kiểm chứng (thiếu BGT-Airdata thật)");
    expect(doc).toContain("issue #3 (sandbox/quyền BGT-Airdata) và #98");
    expect(doc).toContain("không mở quyền đặt vé/thu tiền/xuất vé thật");
  });

  it("collection stays off: capability disabled by default, flags forced off", () => {
    const capability = paymentCapabilityFromEnv({});
    expect(capability.mode).toBe("disabled");
    expect(capability.paymentEnabled).toBe(false);
    expect(capability.ticketingEnabled).toBe(false);

    const flagsOn: SystemConfig = {
      ...DEFAULT_SYSTEM_CONFIG,
      featureFlags: { hold: true, payment: true, ticketing: true },
    };
    const advertised = applyPaymentCapabilityGuard(flagsOn, capability);
    expect(advertised.featureFlags.payment).toBe(false);
    expect(advertised.featureFlags.ticketing).toBe(false);
    expect(advertised.featureFlags.hold).toBe(true);
  });
});
