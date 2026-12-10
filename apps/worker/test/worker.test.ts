import { describe, expect, it } from "vitest";
import { workerStatus } from "../src/index.js";

describe("worker scaffold", () => {
  it("reports idle in fake provider mode by default", () => {
    expect(workerStatus()).toEqual({ status: "idle", providerMode: "fake" });
  });
});
