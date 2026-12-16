import { describe, expect, it } from "vitest";
import {
  DEFAULT_SUPPORT_FILTERS, SUPPORT_ACTIONS, SupportIdempotencyKeeper,
  allowedSupportActions, buildSupportQuery, parseSupportRefundAmount,
  sortSupportCasesByDeadline, supportDeadline, supportDeadlineState,
  supportDiscrepancyReasonLabel, supportErrorMessage,
  supportLastCheckedAt, supportPaymentStateLabel, supportRefundFingerprint,
  supportStatusLabel, supportTicketingFingerprint,
  supportTicketingStateLabel, supportTimeline, validateSupportFilters,
  validateSupportNote, validateSupportRefund, type SupportFilters,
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
    operations: {
      queues: [], discrepancyReasons: [],
      payment: {
        state: "none", paidAmountVnd: 0, refundedTotalVnd: 0,
        refundableVnd: 0, resultAt: null,
      },
      ticketing: { state: "not-started", documents: [] },
    },
    actions: ["claim", "note", "sync", "release"],
    ...patch,
  };
}

describe("server-offered actions only (OTA-047 + OTA-060)", () => {
  it("allowlist is claim/note/sync/release + refund-record/fake-ticket ops", () => {
    expect(SUPPORT_ACTIONS).toEqual([
      "claim", "note", "sync", "release",
      "record-refund", "issue-ticket", "reconcile-ticketing",
      "record-agency-refund",
    ]);
    expect(allowedSupportActions([
      "record-agency-refund", "reconcile-ticketing", "issue-ticket",
      "record-refund", "release", "sync", "note", "claim",
    ])).toEqual([
      "claim", "note", "sync", "release",
      "record-refund", "issue-ticket", "reconcile-ticketing",
      "record-agency-refund",
    ]);
    // Even a hostile/buggy payload cannot surface a collect/re-book
    // or real-money action; only the exact server action names pass.
    expect(allowedSupportActions(
      ["pay", "collect", "book", "ticket", "issue", "refund",
       "refund-money", "claim", "sync"],
    )).toEqual(["claim", "sync"]);
    expect(allowedSupportActions([])).toEqual([]);
    expect(allowedSupportActions(undefined)).toEqual([]);
    expect(allowedSupportActions(["release", "release", "note"]))
      .toEqual(["note", "release"]);
  });
});

describe("filters -> query (only the six API criteria)", () => {
  it("default queue is unassigned, so the first load always has a criterion", () => {
    expect(DEFAULT_SUPPORT_FILTERS.assignee).toBe("unassigned");
    expect(buildSupportQuery(DEFAULT_SUPPORT_FILTERS)).toBe("assignee=unassigned");
    expect(validateSupportFilters(DEFAULT_SUPPORT_FILTERS)).toBeNull();
  });

  it("builds code/status/assignee/date range, omitting empties", () => {
    const f: SupportFilters = {
      code: " ota-7k2p9 ", status: "SUPPORT_REVIEW", assignee: "me",
      createdFrom: "2026-12-01", createdTo: "2026-12-12", queue: "",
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

  it("operations queue combines with assignee and is a criterion itself", () => {
    const f: SupportFilters = {
      ...DEFAULT_SUPPORT_FILTERS, queue: "paid-not-ticketed",
    };
    const params = new URLSearchParams(buildSupportQuery(f));
    expect(params.get("queue")).toBe("paid-not-ticketed");
    expect(params.get("assignee")).toBe("unassigned");
    expect(validateSupportFilters(f)).toBeNull();
    // Queue alone satisfies the >=1 criterion rule.
    expect(validateSupportFilters({
      code: "", status: "", assignee: "", createdFrom: "", createdTo: "",
      queue: "discrepancy",
    })).toBeNull();
    expect(buildSupportQuery({
      code: "", status: "", assignee: "", createdFrom: "", createdTo: "",
      queue: "discrepancy",
    })).toBe("queue=discrepancy");
    // Unknown queue values are rejected client-side too.
    expect(validateSupportFilters({
      ...DEFAULT_SUPPORT_FILTERS,
      queue: "everything" as SupportFilters["queue"],
    })).toContain("Hàng chờ");
  });

  it("rejects no criterion, overlong code and reversed date range", () => {
    expect(validateSupportFilters(
      { code: " ", status: "", assignee: "", createdFrom: "", createdTo: "", queue: "" },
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

describe("OTA-060 operations labels", () => {
  it("payment/ticketing/discrepancy labels are Vietnamese, unknown passes through", () => {
    expect(supportPaymentStateLabel("paid")).toContain("Đã thu");
    expect(supportPaymentStateLabel("late-paid")).toContain("muộn");
    expect(supportPaymentStateLabel("partially-refunded")).toContain("một phần");
    expect(supportPaymentStateLabel("refunded")).toContain("hoàn đủ");
    expect(supportPaymentStateLabel("none")).toContain("Chưa thu");
    expect(supportPaymentStateLabel("provider-paid-not-held"))
      .toContain("Đã thu qua hãng/agency");
    expect(supportTicketingStateLabel("not-started")).toContain("Chưa xuất");
    expect(supportTicketingStateLabel("unknown")).toContain("chưa rõ");
    expect(supportTicketingStateLabel("ticketed")).toContain("Đã xuất");
    expect(supportDiscrepancyReasonLabel("LATE_PAID")).toContain("muộn");
    expect(supportDiscrepancyReasonLabel("TICKETING_UNKNOWN")).toContain("đối soát");
    expect(supportDiscrepancyReasonLabel("PAID_NOT_TICKETABLE")).toContain("điều kiện");
    expect(supportDiscrepancyReasonLabel("AWAITING_PAYMENT_EXPIRED"))
      .toContain("quá hạn");
    expect(supportDiscrepancyReasonLabel("PROVIDER_PAID_NOT_HELD"))
      .toContain("chưa giữ chỗ");
    expect(supportPaymentStateLabel("SOMETHING_NEW")).toBe("SOMETHING_NEW");
    expect(supportDiscrepancyReasonLabel("SOMETHING_NEW")).toBe("SOMETHING_NEW");
  });

  it("timeline includes the recorded collection time from the API", () => {
    const detail: SupportOrderDetail = {
      ...makeCase({
        createdAt: "2026-12-12T01:00:00.000Z",
        operations: {
          queues: ["paid-not-ticketed"], discrepancyReasons: [],
          payment: {
            state: "paid", paidAmountVnd: 1_000_000, refundedTotalVnd: 0,
            refundableVnd: 1_000_000, resultAt: "2026-12-12T02:00:00.000Z",
          },
          ticketing: { state: "not-started", documents: [] },
        },
      }),
      notes: [],
    };
    expect(supportTimeline(detail).map((e) => e.label))
      .toEqual(["Tạo đơn", "Đã ghi nhận thu tiền"]);
  });
});

describe("OTA-060 refund-evidence validation", () => {
  const ok = { amountVnd: "500000", reason: "CUSTOMER_REQUEST", evidenceRef: "EV-2026-001" };
  it("accepts a valid recording within the refundable remainder", () => {
    expect(validateSupportRefund(ok, 1_000_000)).toBeNull();
    expect(parseSupportRefundAmount(" 500000 ")).toBe(500000);
  });
  it("rejects non-digit, zero, negative and over-cap amounts", () => {
    for (const amountVnd of ["", "0", "-5", "1.000.000", "500,5", "abc", "5e5"]) {
      expect(validateSupportRefund({ ...ok, amountVnd }, 1_000_000))
        .toContain("nguyên dương");
      expect(parseSupportRefundAmount(amountVnd)).toBeNull();
    }
    expect(validateSupportRefund({ ...ok, amountVnd: "1000001" }, 1_000_000))
      .toContain("vượt quá");
  });
  it("rejects unknown reason and unsafe/empty evidence codes", () => {
    expect(validateSupportRefund({ ...ok, reason: "WHATEVER" }, 1_000_000))
      .toContain("lý do");
    for (const evidenceRef of ["", "có dấu cách", "a@example.com", "x".repeat(129)]) {
      expect(validateSupportRefund({ ...ok, evidenceRef }, 1_000_000))
        .toContain("Mã bằng chứng");
    }
  });
});

describe("OTA-060 idempotency keeper", () => {
  it("same content reuses the key, edited content mints a new one", () => {
    let seq = 0;
    const keeper = new SupportIdempotencyKeeper(() => `key-${++seq}`);
    const fp1 = supportRefundFingerprint("o1", "tx1", 500000, "OTHER", "EV-1");
    const fp2 = supportRefundFingerprint("o1", "tx1", 600000, "OTHER", "EV-1");
    expect(keeper.keyFor(fp1)).toBe("key-1");
    // Retry after an unclear failure: same content, same key.
    expect(keeper.keyFor(fp1)).toBe("key-1");
    // Edited amount: a different deliberate recording, fresh key.
    expect(keeper.keyFor(fp2)).toBe("key-2");
    expect(keeper.keyFor(fp2)).toBe("key-2");
  });
  it("clear() after success makes an identical repeat a new recording", () => {
    let seq = 0;
    const keeper = new SupportIdempotencyKeeper(() => `key-${++seq}`);
    const fp = supportTicketingFingerprint("o1", "tx1");
    expect(keeper.keyFor(fp)).toBe("key-1");
    keeper.clear();
    expect(keeper.keyFor(fp)).toBe("key-2");
    // Different order/transaction never shares a key.
    expect(keeper.keyFor(supportTicketingFingerprint("o2", "tx1"))).toBe("key-3");
  });
});

describe("OTA-060 operations error copy", () => {
  it("403/409/422 operations failures map to clear Vietnamese", () => {
    expect(supportErrorMessage(403, "SUPPORT_FORBIDDEN", "x")).toContain("ghi hoàn/xuất vé");
    expect(supportErrorMessage(409, "TICKETING_ALREADY_INITIATED", "x"))
      .toContain("đối soát");
    expect(supportErrorMessage(409, "IDEMPOTENCY_CONFLICT", "x")).toContain("tải lại");
    expect(supportErrorMessage(422, "PAYMENT_REFUND_EXCEEDS_PAID", "x"))
      .toContain("vượt quá");
    expect(supportErrorMessage(422, "PAYMENT_REFUND_NOT_ALLOWED", "x"))
      .toContain("không ghi hoàn được");
    expect(supportErrorMessage(422, "TICKETING_NOT_ALLOWED", "x"))
      .toContain("điều kiện xuất vé");
    expect(supportErrorMessage(404, "NOT_FOUND", "x")).toContain("chưa được bật");
  });
});
