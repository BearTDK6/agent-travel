import { describe, expect, it } from "vitest";
import {
  DEFAULT_POOL_CONFIG,
  fakeProviderLatencyMsFromEnv,
  percentile,
  poolConfigFromEnv,
  summarizeLatencies,
} from "../src/perf.js";

describe("OTA-067 percentile / summarizeLatencies", () => {
  it("nearest-rank percentiles on 1..100", () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(samples, 50)).toBe(50);
    expect(percentile(samples, 95)).toBe(95);
    expect(percentile(samples, 99)).toBe(99);
    expect(percentile(samples, 100)).toBe(100);
  });

  it("does not mutate input and handles unsorted/empty/single", () => {
    const samples = [30, 10, 20];
    expect(percentile(samples, 50)).toBe(20);
    expect(samples).toEqual([30, 10, 20]);
    expect(percentile([], 95)).toBe(0);
    expect(percentile([7], 95)).toBe(7);
  });

  it("summarize reports count/min/mean/max alongside percentiles", () => {
    const s = summarizeLatencies([10, 20, 30, 40]);
    expect(s).toMatchObject({ count: 4, minMs: 10, maxMs: 40, meanMs: 25, p50Ms: 20 });
    expect(summarizeLatencies([]).count).toBe(0);
  });
});

describe("OTA-067 poolConfigFromEnv", () => {
  it("defaults make pg defaults explicit with a bounded acquire wait", () => {
    expect(poolConfigFromEnv({})).toEqual(DEFAULT_POOL_CONFIG);
    expect(DEFAULT_POOL_CONFIG).toEqual({
      max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000,
    });
  });

  it("honours valid overrides and clamps out-of-range values", () => {
    expect(poolConfigFromEnv({
      DB_POOL_MAX: "20",
      DB_POOL_IDLE_TIMEOUT_MS: "10000",
      DB_POOL_CONNECTION_TIMEOUT_MS: "2000",
    })).toEqual({ max: 20, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 2_000 });
    expect(poolConfigFromEnv({ DB_POOL_MAX: "999" }).max).toBe(50);
    expect(poolConfigFromEnv({ DB_POOL_MAX: "0" }).max).toBe(1);
    expect(poolConfigFromEnv({ DB_POOL_CONNECTION_TIMEOUT_MS: "0" })
      .connectionTimeoutMillis).toBe(100);
  });

  it("invalid values fall back instead of breaking startup", () => {
    expect(poolConfigFromEnv({
      DB_POOL_MAX: "abc", DB_POOL_IDLE_TIMEOUT_MS: "1.5",
      DB_POOL_CONNECTION_TIMEOUT_MS: "",
    })).toEqual(DEFAULT_POOL_CONFIG);
  });
});

describe("OTA-067 fakeProviderLatencyMsFromEnv", () => {
  it("off by default, clamped when set, invalid means off", () => {
    expect(fakeProviderLatencyMsFromEnv({})).toBe(0);
    expect(fakeProviderLatencyMsFromEnv({ FAKE_PROVIDER_LATENCY_MS: "250" })).toBe(250);
    expect(fakeProviderLatencyMsFromEnv({ FAKE_PROVIDER_LATENCY_MS: "99999" })).toBe(10_000);
    expect(fakeProviderLatencyMsFromEnv({ FAKE_PROVIDER_LATENCY_MS: "-5" })).toBe(0);
    expect(fakeProviderLatencyMsFromEnv({ FAKE_PROVIDER_LATENCY_MS: "x" })).toBe(0);
  });
});
