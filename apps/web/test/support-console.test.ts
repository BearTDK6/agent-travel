import { describe, expect, it } from "vitest";
import {
  DEFAULT_SUPPORT_FILTERS, SUPPORT_ACTIONS, allowedSupportActions,
  buildSupportQuery, sortSupportCasesByDeadline, supportDeadline,
  supportDeadlineState, supportErrorMessage, supportLastCheckedAt,
  supportStatusLabel, supportTimeline, validateSupportFilters,
  validateSupportNote, type SupportFilters,
} from "../src/logic.js";
import type { SupportOrder, SupportOrderDetail } from "../src/types.js";

/** OTA-047: support console FE rules — deadline queue, allowed filters,
 *  timeline from real timestamps, error copy, and above all NO
 *  collect-payment / issue-ticket / re-book action. */

function makeCase(patch: Partial<SupportOrder>): SupportOrder {
  return {
    orderId: "00000000-0000-4000-8000-000000000001",
    orderCode: "OTA-AAAAAA", status: "HELD",
    route: { origin: "HAN", destination: "SGN" },
    departureDate: "2026-12-20",
    totalPriceVnd: 1_000_000, bookedTotalPriceVnd: null,
    holdUntil: null, payBy: null, lastRetrievedAt: null,
    pnrMasked: null, contactMasked: "a***@example.com",
    passengers: [], legs: [],
    paymentBlocked: false, scheduleChanged: false, priceMismatch: false,
    priceDeltaVnd: null, assignee: null,
    createdAt: "2026-12-12T00:00:00.000Z", supportEscalatedAt: null,
    actions: ["claim", "note", "sync", "release"],
    ...patch,
  };
}

describe("no money/ticket action (OTA-047 acceptance)", () => {
  it("only claim/note/sync/release ever survive, in canonical order", () => {
    expect(SUPPORT_ACTIONS).toEqual(["claim", "note", "sync", "release"]);
    expect(allowedSupportActions(["claim", "note", "sync", "release"]))
      .toEqual(["claim", "note", "sync", "release"]);
    // Even a hostile/buggy payload cannot surface a money/ticket action.
    expect(allowedSupportActions(
      ["pay", "collect", "book", "ticket", "issue", "refund", "claim", "sync"],
    )).toEqual(["claim", "sync"]);
    expect(allowedSupportActions([])).toEqual([]);
    expect(allowedSupportActions(undefined)).toEqual([]);
    expect(allowedSupportActions(["release", "release", "note"]))
      .toEqual(["note", "release"]);
  });
});

describe("filters -> query (only the five API criteria)", () => {
  it("default queue is unassigned, so the first load always has a criterion", () => {
    expect(DEFAULT_SUPPORT_FILTERS.assignee).toBe("unassigned");
    expect(buildSupportQuery(DEFAULT_SUPPORT_FILTERS)).toBe("assignee=unassigned");
    expect(validateSupportFilters(DEFAULT_SUPPORT_FILTERS)).toBeNull();
  });

  it("builds code/status/assignee/date range, omitting empties", () => {
    const f: SupportFilters = {
      code: " ota-7k2p9 ", status: "SUPPORT_REVIEW", assignee: "me",
      createdFrom: "2026-12-01", createdTo: "2026-12-12",
    };
    const params = new URLSearchParams(buildSupportQuery(f));
    expect(params.get("code")).toBe("ota-7k2p9");
    expect(params.get("status")).toBe("SUPPORT_REVIEW");
    expect(params.get("assignee")).toBe("me");
    expect(params.get("createdFrom")).toBe("2026-12-01");
    expect(params.get("createdTo")).toBe("2026-12-12");
    expect([...params.keys()].sort())
      .toEqual(["assignee", "code", "createdFrom", "createdTo", "status"]);
    expect(validateSupportFilters(f)).toBeNull();
  });

  it("rejects no criterion, overlong code and reversed date range", () => {
    expect(validateSupportFilters(
      { code: " ", status: "", assignee: "", createdFrom: "", createdTo: "" },
    )).toContain("ít nhất một tiêu chí");
    expect(validateSupportFilters(
      { ...DEFAULT_SUPPORT_FILTERS, code: "X".repeat(65) },
    )).toContain("64");
    expect(validateSupportFilters({
      ...DEFAULT_SUPPORT_FILTERS,
      createdFrom: "2026-12-12", createdTo: "2026-12-01",
    })).toContain("không được sau");
  });
});

describe("deadline queue order", () => {
  it("nearest payBy/holdUntil first, no deadline last, input untouched", () => {
    const later = makeCase({
      orderCode: "OTA-LATER", holdUntil: "2026-12-13T10:00:00.000Z",
    });
    const sooner = makeCase({
      orderCode: "OTA-SOONER",
      holdUntil: "2026-12-13T10:00:00.000Z",
      payBy: "2026-12-12T18:00:00.000Z", // earlier of the two drives it
    });
    const none = makeCase({ orderCode: "OTA-NONE" });
    const overdue = makeCase({
      orderCode: "OTA-OVERDUE", payBy: "2026-12-11T09:00:00.000Z",
    });
    const input = [none, later, sooner, overdue];
    expect(sortSupportCasesByDeadline(input).map((c) => c.orderCode))
      .toEqual(["OTA-OVERDUE", "OTA-SOONER", "OTA-LATER", "OTA-NONE"]);
    expect(input.map((c) => c.orderCode))
      .toEqual(["OTA-NONE", "OTA-LATER", "OTA-SOONER", "OTA-OVERDUE"]);
  });

  it("ties break by oldest created, then order code", () => {
    const at = "2026-12-13T10:00:00.000Z";
    const b = makeCase({ orderCode: "OTA-B", holdUntil: at, createdAt: "2026-12-12T02:00:00.000Z" });
    const a = makeCase({ orderCode: "OTA-A", holdUntil: at, createdAt: "2026-12-12T01:00:00.000Z" });
    const c = makeCase({ orderCode: "OTA-C", createdAt: "2026-12-12T03:00:00.000Z" });
    const d = makeCase({ orderCode: "OTA-D", createdAt: "2026-12-12T00:30:00.000Z" });
    expect(sortSupportCasesByDeadline([b, c, a, d]).map((x) => x.orderCode))
      .toEqual(["OTA-A", "OTA-B", "OTA-D", "OTA-C"]);
  });

  it("supportDeadline picks the earlier field and tolerates bad dates", () => {
    expect(supportDeadline({ payBy: null, holdUntil: null })).toBeNull();
    expect(supportDeadline({ payBy: "không-phải-ngày", holdUntil: null })).toBeNull();
    expect(supportDeadline({
      payBy: "2026-12-12T18:00:00.000Z", holdUntil: "2026-12-13T10:00:00.000Z",
    })).toEqual({ at: "2026-12-12T18:00:00.000Z", kind: "payBy" });
    expect(supportDeadline({
      payBy: null, holdUntil: "2026-12-13T10:00:00.000Z",
    })).toEqual({ at: "2026-12-13T10:00:00.000Z", kind: "holdUntil" });
  });

  it("urgency: overdue / within 2h / later / none", () => {
    const now = Date.parse("2026-12-12T10:00:00.000Z");
    expect(supportDeadlineState({ payBy: "2026-12-12T09:59:00.000Z", holdUntil: null }, now))
      .toBe("overdue");
    expect(supportDeadlineState({ payBy: "2026-12-12T12:00:00.000Z", holdUntil: null }, now))
      .toBe("soon");
    expect(supportDeadlineState({ payBy: "2026-12-12T12:00:01.000Z", holdUntil: null }, now))
      .toBe("ok");
    expect(supportDeadlineState({ payBy: null, holdUntil: null }, now)).toBe("none");
  });
});

describe("last check + timeline (real API timestamps only)", () => {
  it("lastRetrievedAt is the last check; null/bad date means never", () => {
    expect(supportLastCheckedAt({ lastRetrievedAt: "2026-12-12T08:00:00.000Z" }))
      .toBe("2026-12-12T08:00:00.000Z");
    expect(supportLastCheckedAt({ lastRetrievedAt: null })).toBeNull();
    expect(supportLastCheckedAt({ lastRetrievedAt: "hỏng" })).toBeNull();
  });

  it("timeline merges created/escalated/last-check/deadlines/notes, oldest first", () => {
    const detail: SupportOrderDetail = {
      ...makeCase({
        createdAt: "2026-12-12T01:00:00.000Z",
        supportEscalatedAt: "2026-12-12T03:00:00.000Z",
        lastRetrievedAt: "2026-12-12T05:00:00.000Z",
        holdUntil: "2026-12-13T10:00:00.000Z",
        payBy: "2026-12-12T18:00:00.000Z",
      }),
      notes: [
        { id: "n2", author: "agent1", body: "Đã gọi hãng", createdAt: "2026-12-12T04:00:00.000Z" },
        { id: "n1", author: "lead1", body: "Nhận ca", createdAt: "2026-12-12T02:00:00.000Z" },
      ],
    };
    expect(supportTimeline(detail).map((e) => e.label)).toEqual([
      "Tạo đơn",
      "Ghi chú của lead1",
      "Chuyển bộ phận hỗ trợ",
      "Ghi chú của agent1",
      "Kiểm tra cuối với hãng",
      "Hạn thanh toán",
      "Hạn giữ chỗ",
    ]);
  });

  it("missing timestamps produce no invented events; equal payBy/holdUntil once", () => {
    const detail: SupportOrderDetail = {
      ...makeCase({
        createdAt: "2026-12-12T01:00:00.000Z",
        holdUntil: "2026-12-13T10:00:00.000Z",
        payBy: "2026-12-13T10:00:00.000Z",
      }),
      notes: [],
    };
    expect(supportTimeline(detail).map((e) => e.label))
      .toEqual(["Tạo đơn", "Hạn giữ chỗ"]);
  });
});

describe("error copy + note + status labels", () => {
  it("401/403/409/503/422/404/400/offline map to clear Vietnamese", () => {
    expect(supportErrorMessage(401, "SUPPORT_UNAUTHORIZED", "x")).toContain("đăng nhập lại");
    expect(supportErrorMessage(403, "SUPPORT_FORBIDDEN", "x")).toContain("trưởng ca");
    expect(supportErrorMessage(409, "SUPPORT_CASE_CLAIMED", "x")).toContain("nhân viên khác nhận");
    expect(supportErrorMessage(503, "SUPPORT_NOT_CONFIGURED", "x")).toContain("chưa được cấu hình");
    expect(supportErrorMessage(422, "NOT_BOOKED", "x")).toContain("chưa gửi yêu cầu giữ chỗ");
    expect(supportErrorMessage(404, "NOT_FOUND", "x")).toContain("Không tìm thấy đơn");
    expect(supportErrorMessage(400, "VALIDATION_ERROR", "x")).toContain("chưa hợp lệ");
    expect(supportErrorMessage(0, undefined, "x")).toContain("Không kết nối được");
    expect(supportErrorMessage(500, undefined, "Lỗi máy chủ")).toBe("Lỗi máy chủ");
  });

  it("note must be 1..2000 chars after trim (API rule)", () => {
    expect(validateSupportNote("  Đã kiểm tra với hãng  ")).toBeNull();
    expect(validateSupportNote("   ")).toContain("nhập nội dung");
    expect(validateSupportNote("x".repeat(2000))).toBeNull();
    expect(validateSupportNote("x".repeat(2001))).toContain("2000");
  });

  it("status labels cover the API statuses, unknown passes through", () => {
    expect(supportStatusLabel("SUPPORT_REVIEW")).toContain("hỗ trợ");
    expect(supportStatusLabel("PARTIAL")).toContain("một phần");
    expect(supportStatusLabel("SOMETHING_NEW")).toBe("SOMETHING_NEW");
  });
});
