import { describe, expect, it, vi } from "vitest";
import { fetchSystemConfig } from "../src/systemConfig.js";

function fetchReturning(body: unknown, ok = true): typeof fetch {
  return vi.fn(async () => ({
    ok,
    json: async () => body,
  })) as unknown as typeof fetch;
}

describe("fetchSystemConfig", () => {
  it("falls back to Muse defaults when the API is unreachable", async () => {
    const failing = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const config = await fetchSystemConfig(failing);
    expect(config.brandName).toBe("Muse Travel");
    // API down = seed defaults wholesale, demo hold stays on.
    expect(config.featureFlags).toEqual(
      { hold: true, payment: false, ticketing: false });
  });

  it("falls back to seed defaults on a non-OK response", async () => {
    const config = await fetchSystemConfig(fetchReturning({}, false));
    expect(config.brandName).toBe("Muse Travel");
    expect(config.featureFlags.hold).toBe(true);
  });

  it("OTA-071: malformed payload is normalized, flags fail closed", async () => {
    const config = await fetchSystemConfig(fetchReturning({
      brandName: 42,
      featureFlags: { hold: "true", payment: 1 },
    }));
    expect(config.brandName).toBe("Muse Travel");
    expect(config.featureFlags).toEqual(
      { hold: false, payment: false, ticketing: false });
  });

  it("OTA-071: payload without featureFlags never switches a flag on", async () => {
    const config = await fetchSystemConfig(
      fetchReturning({ brandName: "Thương Hiệu Giả" }));
    expect(config.brandName).toBe("Thương Hiệu Giả");
    expect(config.featureFlags).toEqual(
      { hold: false, payment: false, ticketing: false });
  });

  it("OTA-071: unreadable JSON body fails closed instead of crashing", async () => {
    const broken = vi.fn(async () => ({
      ok: true,
      json: async () => { throw new Error("not json"); },
    })) as unknown as typeof fetch;
    const config = await fetchSystemConfig(broken);
    expect(config.brandName).toBe("Muse Travel");
    expect(config.featureFlags).toEqual(
      { hold: false, payment: false, ticketing: false });
  });

  it("valid payload passes through, explicit flags preserved", async () => {
    const config = await fetchSystemConfig(fetchReturning({
      brandName: "Thương Hiệu Giả",
      featureFlags: { hold: false, payment: false, ticketing: false },
    }));
    expect(config.brandName).toBe("Thương Hiệu Giả");
    expect(config.featureFlags.hold).toBe(false);
  });
});
