/**
 * OTA-006 (#7): the worker executes the FakeFlightProvider hold
 * scenarios, so it carries the same fail-closed mode guard as the
 * API — production refuses fake without the explicit demo opt-in,
 * and an unsupported PROVIDER_MODE never masquerades as a real
 * source in workerStatus.
 */
import { afterEach, describe, expect, it } from "vitest";
import { workerStatus } from "../src/index.js";
import { resolveProviderMode } from "../src/provider-mode.js";

describe("resolveProviderMode (worker, OTA-006)", () => {
  it("unset/empty/fake resolve to fake outside production", () => {
    expect(resolveProviderMode({})).toBe("fake");
    expect(resolveProviderMode({ PROVIDER_MODE: "" })).toBe("fake");
    expect(resolveProviderMode({ PROVIDER_MODE: "fake" })).toBe("fake");
  });

  it("unsupported values refuse", () => {
    expect(() => resolveProviderMode({ PROVIDER_MODE: "airdata-dev" })).toThrow(/AIRDATA_API_KEY/);
    expect(resolveProviderMode({
      NODE_ENV: "production", PROVIDER_MODE: "airdata-dev", AIRDATA_API_KEY: "test-key",
    })).toBe("airdata-dev");
    expect(() => resolveProviderMode({
      PROVIDER_MODE: "airdata-dev", AIRDATA_API_KEY: "test-key",
      AIRDATA_BASE_URL: "https://api.airdata.site/retail/api",
    })).toThrow(/AIRDATA_BASE_URL/);
    expect(() => resolveProviderMode({ PROVIDER_MODE: "bgt" })).toThrow(/not supported/);
  });

  it("production refuses fake without the exact demo opt-in", () => {
    expect(() => resolveProviderMode({ NODE_ENV: "production" })).toThrow(/refused/);
    expect(() => resolveProviderMode({
      NODE_ENV: "production", PROVIDER_MODE: "fake",
      ALLOW_FAKE_FLIGHT_PROVIDER_DEMO: "yes",
    })).toThrow(/refused/);
    expect(resolveProviderMode({
      NODE_ENV: "production", PROVIDER_MODE: "fake",
      ALLOW_FAKE_FLIGHT_PROVIDER_DEMO: "true",
    })).toBe("fake");
    // QA #142: spelling variants of production still refuse fake.
    for (const nodeEnv of ["Production", "PRODUCTION", " production "]) {
      expect(() => resolveProviderMode({ NODE_ENV: nodeEnv, PROVIDER_MODE: "fake" }))
        .toThrow(/refused/);
    }
  });
});

describe("workerStatus provider label (OTA-006)", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ["NODE_ENV", "PROVIDER_MODE", "ALLOW_FAKE_FLIGHT_PROVIDER_DEMO", "AIRDATA_API_KEY"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("reports the resolved mode and refuses a bogus label", () => {
    delete process.env.NODE_ENV;
    delete process.env.PROVIDER_MODE;
    expect(workerStatus()).toEqual({ status: "polling", providerMode: "fake" });
    process.env.PROVIDER_MODE = "airdata-dev";
    delete process.env.AIRDATA_API_KEY;
    expect(() => workerStatus()).toThrow(/AIRDATA_API_KEY/);
    process.env.AIRDATA_API_KEY = "test-key";
    expect(workerStatus()).toEqual({ status: "polling", providerMode: "airdata-dev" });
  });
});
