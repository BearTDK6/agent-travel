import { describe, expect, it } from "vitest";
import {
  DEMO_MODE_CLICK_WINDOW_MS, registerLogoClick,
} from "../src/logic.js";

describe("demo mode logo toggle (#163)", () => {
  it("toggles on the 5th quick logo click and resets the counter", () => {
    let clicks: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = registerLogoClick(clicks, 1000 + i * 200);
      expect(r.toggle).toBe(false);
      clicks = r.clicks;
    }
    const fifth = registerLogoClick(clicks, 1800);
    expect(fifth.toggle).toBe(true);
    expect(fifth.clicks).toEqual([]);
  });

  it("slow clicks never accumulate into a toggle", () => {
    let clicks: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = registerLogoClick(clicks, i * DEMO_MODE_CLICK_WINDOW_MS);
      expect(r.toggle).toBe(false);
      clicks = r.clicks;
    }
    expect(clicks).toHaveLength(1);
  });
});
