/**
 * OTA-006 (#7): FakeFlightProvider acceptance — the same fake data set
 * replays deterministically, and a production configuration refuses
 * the fake provider (explicit demo opt-in only). Scenario behaviour
 * itself (price-change/sold-out/lost-response/read-back) is covered
 * by app.test.ts and the worker hold tests; this file pins the mode
 * guard and determinism.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { fakeOffers, increasedPrice } from "../src/domain.js";
import { resolveProviderMode } from "../src/provider-mode.js";
import { InMemoryStore } from "../src/store.js";

describe("resolveProviderMode (OTA-006)", () => {
  it("unset, empty and fake all resolve to fake outside production", () => {
    expect(resolveProviderMode({})).toBe("fake");
    expect(resolveProviderMode({ PROVIDER_MODE: "" })).toBe("fake");
    expect(resolveProviderMode({ PROVIDER_MODE: "  " })).toBe("fake");
    expect(resolveProviderMode({ PROVIDER_MODE: "fake" })).toBe("fake");
    expect(resolveProviderMode({ NODE_ENV: "development", PROVIDER_MODE: "fake" })).toBe("fake");
  });

  it("unsupported values refuse instead of labelling fake data as a real source", () => {
    for (const mode of ["bgt", "FAKE", "real", "fake "]) {
      // "fake " trims to fake and is accepted; the rest must throw.
      if (mode === "fake ") {
        expect(resolveProviderMode({ PROVIDER_MODE: mode })).toBe("fake");
      } else {
        expect(() => resolveProviderMode({ PROVIDER_MODE: mode })).toThrow(/not supported/);
      }
    }
  });

  it("airdata-dev requires a key and a dev host (#162)", () => {
    expect(() => resolveProviderMode({ PROVIDER_MODE: "airdata-dev" }))
      .toThrow(/AIRDATA_API_KEY/);
    expect(resolveProviderMode({
      PROVIDER_MODE: "airdata-dev", AIRDATA_API_KEY: "test-key",
    })).toBe("airdata-dev");
    // Production + airdata-dev is the compose-server case: allowed
    // with a key because the base URL is still the DEV api.
    expect(resolveProviderMode({
      NODE_ENV: "production", PROVIDER_MODE: "airdata-dev",
      AIRDATA_API_KEY: "test-key",
    })).toBe("airdata-dev");
    // Non-dev hosts are refused even with a key.
    for (const base of [
      "https://api.airdata.site/retail/api",
      "https://example.com/retail/api",
      "http://api-dev.airdata.site/retail/api",
      "not-a-url",
    ]) {
      expect(() => resolveProviderMode({
        PROVIDER_MODE: "airdata-dev", AIRDATA_API_KEY: "test-key",
        AIRDATA_BASE_URL: base,
      })).toThrow(/AIRDATA_BASE_URL/);
    }
  });

  it("production refuses fake without the explicit demo opt-in", () => {
    expect(() => resolveProviderMode({ NODE_ENV: "production" })).toThrow(/refused/);
    expect(() => resolveProviderMode({
      NODE_ENV: "production", PROVIDER_MODE: "fake",
    })).toThrow(/ALLOW_FAKE_FLIGHT_PROVIDER_DEMO/);
    for (const ack of ["1", "yes", "TRUE", " true", ""]) {
      expect(() => resolveProviderMode({
        NODE_ENV: "production", PROVIDER_MODE: "fake",
        ALLOW_FAKE_FLIGHT_PROVIDER_DEMO: ack,
      })).toThrow(/refused/);
    }
  });

  it("production spelling variants still refuse fake (QA #142)", () => {
    for (const nodeEnv of ["Production", "PRODUCTION", " production "]) {
      expect(() => resolveProviderMode({ NODE_ENV: nodeEnv, PROVIDER_MODE: "fake" }))
        .toThrow(/refused/);
    }
  });

  it("production with the exact demo opt-in resolves to fake (compose demo)", () => {
    expect(resolveProviderMode({
      NODE_ENV: "production", PROVIDER_MODE: "fake",
      ALLOW_FAKE_FLIGHT_PROVIDER_DEMO: "true",
    })).toBe("fake");
  });
});

describe("createApp startup guard (OTA-006)", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ["NODE_ENV", "PROVIDER_MODE", "ALLOW_FAKE_FLIGHT_PROVIDER_DEMO",
      "SESSION_SECRET", "PII_ENCRYPTION_KEY", "AIRDATA_API_KEY", "AIRDATA_BASE_URL"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("production + fake fails fast at createApp; demo opt-in starts", () => {
    process.env.NODE_ENV = "production";
    process.env.PROVIDER_MODE = "fake";
    delete process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO;
    process.env.SESSION_SECRET = "fake-session-secret-for-test";
    process.env.PII_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    expect(() => createApp(new InMemoryStore())).toThrow(/PROVIDER_MODE=fake is refused/);
    process.env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO = "true";
    expect(() => createApp(new InMemoryStore())).not.toThrow();
  });

  it("unsupported PROVIDER_MODE fails fast at createApp", () => {
    delete process.env.NODE_ENV;
    process.env.PROVIDER_MODE = "bgt";
    expect(() => createApp(new InMemoryStore())).toThrow(/not supported/);
  });

  it("airdata-dev without key fails fast at createApp (#162)", () => {
    delete process.env.NODE_ENV;
    process.env.PROVIDER_MODE = "airdata-dev";
    delete process.env.AIRDATA_API_KEY;
    expect(() => createApp(new InMemoryStore())).toThrow(/AIRDATA_API_KEY/);
  });
});

describe("FakeFlightProvider determinism (OTA-006)", () => {
  const pax = { adults: 2, children: 1, infants: 1 };

  it("same inputs replay byte-identical offers across repeated runs", () => {
    const first = JSON.stringify(fakeOffers("HAN", "SGN", "2026-12-20", pax));
    for (let i = 0; i < 5; i++) {
      expect(JSON.stringify(fakeOffers("HAN", "SGN", "2026-12-20", pax))).toBe(first);
    }
  });

  it("different route/date/passengers change the data set deterministically", () => {
    const base = JSON.stringify(fakeOffers("HAN", "SGN", "2026-12-20", pax));
    expect(JSON.stringify(fakeOffers("SGN", "HAN", "2026-12-20", pax))).not.toBe(base);
    expect(JSON.stringify(fakeOffers("HAN", "SGN", "2026-12-21", pax))).not.toBe(base);
    expect(JSON.stringify(fakeOffers("HAN", "SGN", "2026-12-20",
      { adults: 1, children: 0, infants: 0 }))).not.toBe(base);
  });

  it("price-change scenario math is stable (+8% rounded to 1,000 VND)", () => {
    expect(increasedPrice(4_283_000)).toBe(4_626_000);
    expect(increasedPrice(1_000_000)).toBe(1_080_000);
    expect(increasedPrice(increasedPrice(1_000_000))).toBe(1_166_000);
  });
});
