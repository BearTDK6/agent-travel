import { describe, expect, it } from "vitest";
import { DEFAULT_SYSTEM_CONFIG } from "../src/index.js";

describe("DEFAULT_SYSTEM_CONFIG", () => {
  it("seeds Muse branding with payment/ticketing off for the S0 fake demo", () => {
    expect(DEFAULT_SYSTEM_CONFIG.brandName).toBe("Muse Travel");
    expect(DEFAULT_SYSTEM_CONFIG.serviceFeeDisplay).toBe("separate");
    expect(DEFAULT_SYSTEM_CONFIG.featureFlags).toEqual({
      hold: true,
      payment: false,
      ticketing: false,
    });
    expect(DEFAULT_SYSTEM_CONFIG.featuredRoutes[0]).toEqual({
      origin: "HAN",
      destination: "SGN",
      roundTrip: false,
    });
  });
});
