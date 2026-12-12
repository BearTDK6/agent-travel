import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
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

describe("OTA-038 approval record (docs/exception-handling.md)", () => {
  const doc = readFileSync(
    new URL("../../../docs/exception-handling.md", import.meta.url),
    "utf8",
  );

  it("is the approved v1.0, decided under PO delegation, not a forged sign-off", () => {
    expect(doc).toContain("bản chốt v1.0, theo ủy quyền PO");
    expect(doc).toContain("Biên bản chốt");
    expect(doc).toContain("không phải chữ ký duyệt trực tiếp của PO");
    expect(doc).not.toContain("BẢN NHÁP");
    expect(doc).not.toContain("chờ PO duyệt");
    expect(doc).not.toContain("SLA đề xuất");
  });

  it("approved SLA defaults and support window are pinned", () => {
    expect(doc).toContain("08:00–22:00");
    expect(doc).toContain("≤ 15 phút");
    expect(doc).toContain("≤ 30 phút");
    expect(doc).toContain("Mỗi ≤ 2 giờ");
    expect(doc).toContain("Trong ngày làm việc");
    expect(doc).toContain("mặc định chờ thay số thật");
  });

  it("external limits stay explicit: partner lookup/cancel, round-trip, real payment", () => {
    expect(doc).toContain("Chờ đối tác / số thật");
    expect(doc).toContain("OTA-002/sandbox Airdata, #3");
    expect(doc).toContain("chờ mở bán khứ hồi (#98)");
    expect(doc).toContain("Thanh toán thật chưa bật");
    expect(doc).toContain("không tự mở thu tiền/xuất vé thật");
  });
});
