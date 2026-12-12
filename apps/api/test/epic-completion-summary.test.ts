/**
 * OTA-000 (#1) — Epic completion summary. Locks
 * docs/epic-completion-summary.md: honest PO-delegation record,
 * fake/mock scope only (no real booking/payment/ticketing), backlog
 * status 74/75 with OTA-002 external, and the external gates that
 * remain before real sales. If the summary changes, doc + this file
 * change together.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const doc = readFileSync(
  new URL("../../../docs/epic-completion-summary.md", import.meta.url),
  "utf8",
);

describe("OTA-000 epic completion summary", () => {
  it("record is honest about PO delegation", () => {
    expect(doc).toContain("theo ủy quyền PO");
    expect(doc).toContain("không phải chữ ký duyệt trực tiếp");
    expect(doc).toContain("hoàn thiện theo plan");
  });

  it("scope stays fake/mock with the capability guard off", () => {
    expect(doc).toContain("không mở quyền đặt vé thật");
    expect(doc).toContain("không thu tiền thật");
    expect(doc).toContain("không xuất");
    expect(doc).toContain("OTA-045");
    expect(doc).toContain("Chưa duyệt pilot bán thật");
  });

  it("backlog status is 74/75 with OTA-002 as the only exception", () => {
    expect(doc).toContain("74/75 đã đóng");
    expect(doc).toContain("OTA-002 (#3)");
    expect(doc).toContain("#98");
  });

  it("external gates are listed as not yet met", () => {
    expect(doc).toContain("chưa đạt");
    expect(doc).toContain("sandbox/UAT");
    expect(doc).toContain("docker compose up");
    expect(doc).toContain("có giấy phép");
  });

  it("milestones S0-S5 are all accounted for", () => {
    for (const milestone of ["S0", "S1", "S2", "S3", "S4", "S5"]) {
      expect(doc).toContain(milestone);
    }
    expect(doc).toContain("4066c40");
    expect(doc).toContain("recordedOnly:true");
  });
});
