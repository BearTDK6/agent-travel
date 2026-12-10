import { describe, expect, it, vi } from "vitest";
import { fetchSystemConfig } from "../src/systemConfig.js";

describe("fetchSystemConfig", () => {
  it("falls back to Muse defaults when the API is unreachable", async () => {
    const failing = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const config = await fetchSystemConfig(failing);
    expect(config.brandName).toBe("Muse Travel");
  });
});
