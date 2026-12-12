import { describe, expect, it } from "vitest";
import {
  HOLD_DURATION_MS,
  MAX_RECONCILE_ATTEMPTS,
  PRICE_CHANGE_FACTOR,
  RECONCILE_AFTER_MS,
  STALE_DISPATCHING_MS,
  reconcileBackoffMs,
} from "../src/hold.js";

// OTA-038 (#39): docs/exception-handling.md cites these automatic limits.
// If a threshold changes, the runbook must be updated in the same change.
describe("OTA-038 exception-handling runbook thresholds", () => {
  it("reconciles UNKNOWN by reference after ~5s, never re-sending Book", () => {
    expect(RECONCILE_AFTER_MS).toBe(5_000);
    expect(STALE_DISPATCHING_MS).toBe(30_000);
  });

  it("backs off inconclusive lookups 5s/10s/20s/40s, max 5 attempts", () => {
    expect(MAX_RECONCILE_ATTEMPTS).toBe(5);
    expect([1, 2, 3, 4].map(reconcileBackoffMs)).toEqual([
      5_000, 10_000, 20_000, 40_000,
    ]);
  });

  it("holds and payment lock last 2 hours", () => {
    expect(HOLD_DURATION_MS).toBe(2 * 60 * 60 * 1000);
  });

  it("price-change factor cited in the runbook is 1.08", () => {
    expect(PRICE_CHANGE_FACTOR).toBe(1.08);
  });
});
