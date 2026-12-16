import { useCallback, useRef, useState } from "react";
import { ApiError, supportApi } from "./api.js";
import { PASSENGER_LABEL, formatDateTimeVi, formatDateVi, formatVnd } from "./format.js";
import {
  AGENCY_REFUND_OUTCOMES, DEFAULT_SUPPORT_FILTERS, EMPTY_AGENCY_REFUND_FORM,
  EMPTY_SUPPORT_REFUND_FORM, SUPPORT_NOTE_MAX_CHARS,
  SUPPORT_QUEUES, SUPPORT_REFUND_REASONS,
  SUPPORT_STATUSES,
  SupportIdempotencyKeeper, allowedSupportActions, buildSupportQuery,
  parseSupportRefundAmount, sortSupportCasesByDeadline, supportDeadline,
  supportDeadlineState, supportDiscrepancyReasonLabel, supportErrorMessage,
  supportAgencyMoneyView, supportAgencyRefundSummary, supportFullyRefunded,
  supportLastCheckedAt,
  supportPaymentStateLabel,
  paymentBlockedException, supportPayByLabel,
  supportProviderPaidAmountVnd,
  supportProviderPaidNotHeld,
  supportRefundFingerprint,
  supportStatusLabel, supportTicketingFingerprint, supportTicketingStateLabel,
  supportTotalLabel,
  supportTimeline, validateAgencyRefund, validateSupportFilters,
  validateSupportNote, validateSupportRefund,
  type AgencyRefundForm, type SupportFilters, type SupportRefundForm,
} from "./logic.js";
import type {
  AgencyRefundOutcome, SupportOrder, SupportOrderDetail, SupportQueue,
  SupportRefundReason,
} from "./types.js";

/** OTA-047 (#48): minimal internal support console over the OTA-042 API
 *  (docs/support-console.md). The staff token is kept ONLY in this
 *  component's memory — never localStorage/sessionStorage/cookie/URL —
 *  so leaving the screen or reloading drops it. Cases are listed by
 *  nearest deadline, with filters, a timeline from real API timestamps,
 *  notes, claim/release and provider sync.
 *
 *  OTA-060 (#61): operations queues (đã thu chưa xuất / chênh lệch),
 *  server-derived money/ticket state, refund-evidence recording and
 *  fake-ticket issue/reconcile — rendered ONLY from the `actions` the
 *  server offers (allowedSupportActions allowlist), which exist only
 *  while the matching fake mode is enabled. Recording a refund moves
 *  no money and issuing is the fake provider; there is still no
 *  collect-payment or re-book action anywhere here. */
export default function SupportScreen(p: { onExit: () => void }) {
  const [tokenInput, setTokenInput] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [filters, setFilters] = useState<SupportFilters>(DEFAULT_SUPPORT_FILTERS);
  const [cases, setCases] = useState<SupportOrder[] | null>(null);
  const [detail, setDetail] = useState<SupportOrderDetail | null>(null);
  const [noteBody, setNoteBody] = useState("");
  const [refundForm, setRefundForm] =
    useState<SupportRefundForm>(EMPTY_SUPPORT_REFUND_FORM);
  const [agencyRefundForm, setAgencyRefundForm] =
    useState<AgencyRefundForm>(EMPTY_AGENCY_REFUND_FORM);
  /** Inline confirmation for fake-ticket issue/reconcile (OTA-060). */
  const [confirmOps, setConfirmOps] = useState<"issue" | "reconcile" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // OTA-060: one Idempotency-Key per deliberate form content — a retry
  // of the same content reuses it (server replays), an edit mints a
  // new one, success clears it. Memory only, like the token.
  const refundKeys = useRef(new SupportIdempotencyKeeper());
  const issueKeys = useRef(new SupportIdempotencyKeeper());

  const logout = useCallback((message?: string) => {
    setToken(null); setTokenInput("");
    setCases(null); setDetail(null); setNoteBody("");
    setRefundForm(EMPTY_SUPPORT_REFUND_FORM);
    setAgencyRefundForm(EMPTY_AGENCY_REFUND_FORM); setConfirmOps(null);
    refundKeys.current.clear(); issueKeys.current.clear();
    setFilters(DEFAULT_SUPPORT_FILTERS);
    setNotice(null);
    setError(message ?? null);
  }, []);

  /** Map + show an API failure; a 401 means the token is dead, so drop
   *  it and return to the login form (message kept, token never shown). */
  const fail = useCallback((e: unknown, fallback: string) => {
    const message = e instanceof ApiError
      ? supportErrorMessage(e.status, e.code, fallback)
      : fallback;
    if (e instanceof ApiError && e.status === 401) logout(message);
    else setError(message);
  }, [logout]);

  const loadCases = useCallback(async (
    activeToken: string, activeFilters: SupportFilters,
  ): Promise<boolean> => {
    const invalid = validateSupportFilters(activeFilters);
    if (invalid) { setError(invalid); return false; }
    const res = await supportApi.search(activeToken, buildSupportQuery(activeFilters));
    setCases(sortSupportCasesByDeadline(res.orders));
    return true;
  }, []);

  async function login() {
    const candidate = tokenInput.trim();
    if (!candidate) { setError("Vui lòng nhập mã xác thực nhân viên hỗ trợ."); return; }
    if (busy) return;
    setBusy("login"); setError(null); setNotice(null);
    try {
      // First load doubles as the credential check (default queue:
      // unassigned cases). Only keep the token once the API accepts it.
      await loadCases(candidate, DEFAULT_SUPPORT_FILTERS);
      setToken(candidate);
      setTokenInput("");
      setFilters(DEFAULT_SUPPORT_FILTERS);
    } catch (e) {
      fail(e, "Chưa đăng nhập được bàn hỗ trợ. Vui lòng thử lại.");
    } finally { setBusy(null); }
  }

  async function applyFilters() {
    if (!token || busy) return;
    setBusy("search"); setError(null); setNotice(null);
    try { await loadCases(token, filters); }
    catch (e) { fail(e, "Chưa tải được danh sách ca. Vui lòng thử lại."); }
    finally { setBusy(null); }
  }

  /** OTA-060 queue tab: switch queue, keep the other criteria
   *  (assignee/code/status/dates), reload immediately. */
  async function applyQueue(queue: "" | SupportQueue) {
    if (!token || busy) return;
    const next = { ...filters, queue };
    setFilters(next);
    setBusy("search"); setError(null); setNotice(null);
    try { await loadCases(token, next); }
    catch (e) { fail(e, "Chưa tải được danh sách ca. Vui lòng thử lại."); }
    finally { setBusy(null); }
  }

  async function openCase(orderId: string) {
    if (!token || busy) return;
    setBusy(`open:${orderId}`); setError(null); setNotice(null);
    try {
      setDetail(await supportApi.get(token, orderId));
      setNoteBody("");
      setRefundForm(EMPTY_SUPPORT_REFUND_FORM);
      setAgencyRefundForm(EMPTY_AGENCY_REFUND_FORM);
      setConfirmOps(null);
      refundKeys.current.clear(); issueKeys.current.clear();
    } catch (e) { fail(e, "Chưa mở được chi tiết ca. Vui lòng thử lại."); }
    finally { setBusy(null); }
  }

  /** claim/release/sync/note plus OTA-060 record-refund / issue-ticket /
   *  reconcile-ticketing, then re-read detail + list so assignee,
   *  notes, operations state and "lần kiểm tra cuối" always show
   *  server truth. Writes stay assignee-or-lead server-side; a 403/409
   *  surfaces through supportErrorMessage. */
  async function act(
    kind: "claim" | "release" | "sync" | "note" | "refund" | "issue" | "reconcile" | "agency-refund",
  ) {
    if (!token || !detail || busy) return;
    if (kind === "note") {
      const invalid = validateSupportNote(noteBody);
      if (invalid) { setError(invalid); return; }
    }
    if (kind === "refund") {
      const invalid = validateSupportRefund(
        refundForm, detail.operations.payment.refundableVnd);
      if (invalid) { setError(invalid); return; }
      if (!detail.operations.payment.paymentTransactionId) {
        setError("Máy chủ chưa mở ghi nhận hoàn cho ca này. Vui lòng tải lại chi tiết.");
        return;
      }
    }
    if (kind === "agency-refund") {
      const invalid = validateAgencyRefund(
        agencyRefundForm,
        supportProviderPaidAmountVnd(detail.operations.payment),
        supportAgencyRefundSummary(detail.operations.payment)
          .recordedRefundedVnd);
      if (invalid) { setError(invalid); return; }
    }
    if (kind === "issue" && !detail.operations.ticketing.paymentTransactionId) {
      setError("Máy chủ chưa mở xuất vé giả cho ca này. Vui lòng tải lại chi tiết.");
      return;
    }
    if (kind === "reconcile" && !detail.operations.ticketing.attemptId) {
      setError("Máy chủ chưa mở đối soát xuất vé cho ca này. Vui lòng tải lại chi tiết.");
      return;
    }
    setBusy(kind); setError(null); setNotice(null);
    try {
      if (kind === "claim") {
        const r = await supportApi.claim(token, detail.orderId);
        setNotice(r.previousAssignee && r.previousAssignee !== r.assignee
          ? `Đã chuyển ca ${detail.orderCode} cho bạn (trước đó: ${r.previousAssignee}).`
          : `Bạn đã nhận ca ${detail.orderCode}.`);
      } else if (kind === "release") {
        await supportApi.release(token, detail.orderId);
        setNotice(`Đã trả ca ${detail.orderCode} về hàng chờ chưa ai nhận.`);
      } else if (kind === "sync") {
        const r = await supportApi.sync(token, detail.orderId);
        setNotice(`Đã xếp hàng đồng bộ ca ${detail.orderCode} với hãng (trạng thái: ${r.status}). `
          + "Bấm “Tải lại chi tiết” sau ít phút để xem lần kiểm tra cuối mới.");
      } else if (kind === "note") {
        await supportApi.addNote(token, detail.orderId, noteBody.trim());
        setNoteBody("");
        setNotice(`Đã thêm ghi chú vào ca ${detail.orderCode}.`);
      } else if (kind === "refund") {
        const paymentTransactionId =
          detail.operations.payment.paymentTransactionId as string;
        const amountVnd = parseSupportRefundAmount(refundForm.amountVnd) as number;
        const key = refundKeys.current.keyFor(supportRefundFingerprint(
          detail.orderId, paymentTransactionId, amountVnd,
          refundForm.reason, refundForm.evidenceRef));
        const r = await supportApi.recordRefund(token, detail.orderId, {
          paymentTransactionId, amountVnd,
          reason: refundForm.reason as SupportRefundReason,
          evidenceRef: refundForm.evidenceRef.trim(),
        }, key);
        refundKeys.current.clear();
        setRefundForm(EMPTY_SUPPORT_REFUND_FORM);
        setNotice(r.duplicate
          ? `Bằng chứng hoàn ca ${detail.orderCode} đã được ghi trước đó (không ghi trùng). Chỉ ghi nhận — hệ thống không chuyển tiền.`
          : `Đã ghi nhận bằng chứng hoàn ${formatVnd(amountVnd)} cho ca ${detail.orderCode} (tổng đã ghi hoàn: ${formatVnd(r.refundedTotalVnd)}). Chỉ ghi nhận — hệ thống không chuyển tiền.`);
      } else if (kind === "agency-refund") {
        const amountVnd =
          parseSupportRefundAmount(agencyRefundForm.amountVnd) as number;
        await supportApi.recordAgencyRefund(token, detail.orderId, {
          outcome: agencyRefundForm.outcome as AgencyRefundOutcome,
          amountVnd,
          evidenceRef: agencyRefundForm.evidenceRef.trim(),
        });
        setAgencyRefundForm(EMPTY_AGENCY_REFUND_FORM);
        setNotice(
          `Đã ghi nhận kết quả hoàn thủ công agency cho ca ${detail.orderCode} ` +
          `(${formatVnd(amountVnd)}). Chỉ ghi nhận — hệ thống không chuyển tiền, ` +
          "agency xử lý hoàn ngoài hệ thống.");
      } else if (kind === "issue") {
        const paymentTransactionId =
          detail.operations.ticketing.paymentTransactionId as string;
        const key = issueKeys.current.keyFor(supportTicketingFingerprint(
          detail.orderId, paymentTransactionId));
        const r = await supportApi.issueTicket(
          token, detail.orderId, paymentTransactionId, key);
        issueKeys.current.clear();
        setConfirmOps(null);
        setNotice(r.status === "TICKETED"
          ? `Đã xuất vé giả cho ca ${detail.orderCode} (chứng từ đã che ở chi tiết). Đây là vé giả của môi trường thử, không phải vé thật.`
          : r.status === "UNKNOWN"
            ? `Xuất vé giả ca ${detail.orderCode} chưa rõ kết quả. Không xuất lại — hãy đối soát lượt này trước.`
            : `Xuất vé giả ca ${detail.orderCode} chưa thành công (chưa xuất). Kiểm tra lại điều kiện rồi mới thử lượt mới.`);
      } else {
        const r = await supportApi.reconcileTicketing(
          token, detail.orderId,
          detail.operations.ticketing.attemptId as string);
        setConfirmOps(null);
        setNotice(r.status === "TICKETED"
          ? `Đối soát xong: ca ${detail.orderCode} đã có vé giả (chứng từ đã che ở chi tiết).`
          : r.status === "FAILED"
            ? `Đối soát xong: ca ${detail.orderCode} chưa được xuất vé, có thể khởi tạo lượt xuất vé giả mới.`
            : `Đối soát ca ${detail.orderCode} vẫn chưa rõ kết quả. Không xuất lại — đối soát lại sau.`);
      }
      setDetail(await supportApi.get(token, detail.orderId));
      await loadCases(token, filters).catch(() => { /* list refresh is best-effort */ });
    } catch (e) {
      fail(e, "Thao tác chưa thực hiện được. Vui lòng thử lại.");
    } finally { setBusy(null); }
  }

  if (!token) {
    return (
      <section className="card support-login-card">
        <h2>Bàn hỗ trợ nội bộ</h2>
        <p className="muted">Dành cho nhân viên hỗ trợ: xem ca theo hạn chót, hàng chờ
          đã thu chưa xuất / chênh lệch, nhận việc, ghi chú, đồng bộ với hãng,
          ghi bằng chứng hoàn và xuất vé giả khi máy chủ mở thao tác. Bàn hỗ trợ
          không thu tiền thật, không hoàn tiền thật, không xuất vé thật và không
          đặt lại vé.</p>
        {error && <p className="alert error" role="alert">{error}</p>}
        <form onSubmit={(e) => { e.preventDefault(); void login(); }} noValidate>
          <div className="field">
            <label htmlFor="support-token">Mã xác thực nhân viên</label>
            <input id="support-token" type="password" value={tokenInput}
              autoComplete="off" autoCapitalize="off" spellCheck={false}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Nhập mã được cấp qua kho bí mật" />
            <small className="muted">Mã chỉ giữ trong bộ nhớ của trang này — không lưu
              vào trình duyệt, không nằm trên đường dẫn. Tải lại trang sẽ cần nhập lại.</small>
          </div>
          <div className="modal-actions">
            <button type="submit" className="btn primary" disabled={busy === "login"}>
              {busy === "login" ? "Đang đăng nhập…" : "Đăng nhập bàn hỗ trợ"}
            </button>
            <button type="button" className="btn ghost" onClick={p.onExit}>
              Về trang đặt vé
            </button>
          </div>
        </form>
      </section>
    );
  }

  const actions = detail ? allowedSupportActions(detail.actions) : [];
  return (
    <section>
      <div className="card summary-bar">
        <div>
          <strong>Bàn hỗ trợ nội bộ</strong>
          <small>Ca sắp xếp theo hạn chót gần nhất trước · chỉ ghi nhận hoàn + xuất vé giả khi máy chủ mở · không thu/hoàn/xuất vé thật, không đặt lại vé</small>
        </div>
        <button type="button" className="btn ghost" disabled={!!busy}
          onClick={() => logout()}>
          Đăng xuất (xoá mã xác thực)
        </button>
      </div>

      <form className="card support-filters"
        onSubmit={(e) => { e.preventDefault(); void applyFilters(); }} noValidate>
        <div className="support-queues" role="group" aria-label="Hàng chờ vận hành">
          {SUPPORT_QUEUES.map((q) => (
            <button key={q.id || "all"} type="button"
              className="btn ghost" disabled={!!busy}
              aria-pressed={filters.queue === q.id}
              onClick={() => void applyQueue(q.id)}>
              {q.label}
            </button>
          ))}
        </div>
        <div className="field">
          <label htmlFor="sf-code">Mã đơn hoặc PNR (khớp đúng)</label>
          <input id="sf-code" value={filters.code} autoComplete="off"
            onChange={(e) => setFilters({ ...filters, code: e.target.value.toUpperCase() })} />
        </div>
        <div className="field">
          <label htmlFor="sf-status">Trạng thái</label>
          <select id="sf-status" value={filters.status}
            onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">Tất cả trạng thái</option>
            {SUPPORT_STATUSES.map((s) => (
              <option key={s.id} value={s.id}>{s.label} ({s.id})</option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="sf-assignee">Người phụ trách</label>
          <select id="sf-assignee" value={filters.assignee}
            onChange={(e) => setFilters({
              ...filters, assignee: e.target.value as SupportFilters["assignee"],
            })}>
            <option value="unassigned">Chưa ai nhận</option>
            <option value="me">Việc của tôi</option>
            <option value="">Tất cả</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="sf-from">Ngày tạo từ</label>
          <input id="sf-from" type="date" value={filters.createdFrom}
            onChange={(e) => setFilters({ ...filters, createdFrom: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="sf-to">Ngày tạo đến</label>
          <input id="sf-to" type="date" value={filters.createdTo}
            onChange={(e) => setFilters({ ...filters, createdTo: e.target.value })} />
        </div>
        <button type="submit" className="btn primary" disabled={!!busy}>
          {busy === "search" ? "Đang lọc…" : "Lọc ca"}
        </button>
      </form>

      {notice && <p className="alert warn" role="status" aria-live="polite">{notice}</p>}
      {error && <p className="alert error" role="alert">{error}</p>}

      <div className="support-grid">
        <div className="card support-list-card">
          <h3>Danh sách ca{cases ? ` (${cases.length})` : ""}</h3>
          {cases === null && <p className="muted">Đang tải danh sách ca…</p>}
          {cases !== null && cases.length === 0 && (
            <p className="muted">Không có ca nào khớp bộ lọc. Thử nới tiêu chí lọc
              (ví dụ chuyển người phụ trách sang “Tất cả”).</p>
          )}
          <ul className="support-cases">
            {(cases ?? []).map((c) => {
              const deadline = supportDeadline(c);
              const state = supportDeadlineState(c);
              const lastChecked = supportLastCheckedAt(c);
              return (
                <li key={c.orderId}>
                  <button type="button"
                    className={detail?.orderId === c.orderId ? "support-case active" : "support-case"}
                    disabled={!!busy} onClick={() => void openCase(c.orderId)}
                    aria-current={detail?.orderId === c.orderId ? "true" : undefined}>
                    <span className="support-case-head">
                      <strong>{c.orderCode}</strong>
                      <span className="code">{supportStatusLabel(c.status)}</span>
                      {state === "overdue" && <span className="badge danger">Quá hạn</span>}
                      {state === "soon" && <span className="badge warn">Sắp tới hạn</span>}
                    </span>
                    <small>{c.route.origin} → {c.route.destination}
                      {c.departureDate ? ` · bay ${formatDateVi(`${c.departureDate}T00:00:00`)}` : ""}
                      {/* #491: PNR/deadline reference-only after refund. */}
                      {c.pnrMasked ? ` · ${supportTotalLabel(c.operations.payment, "PNR")} ${c.pnrMasked}` : ""}</small>
                    <small>
                      {deadline
                        ? `${supportTotalLabel(c.operations.payment,
                            deadline.kind === "payBy"
                              ? supportPayByLabel(c.operations.payment)
                              : "Hạn giữ chỗ")}: ${formatDateTimeVi(deadline.at)}`
                        : "Không có hạn chót"}
                      {" · "}{c.assignee ? `Phụ trách: ${c.assignee}` : "Chưa ai nhận"}
                    </small>
                    <small>Lần kiểm tra cuối: {lastChecked
                      ? formatDateTimeVi(lastChecked)
                      : "chưa kiểm tra với hãng"}</small>
                    <small>
                      Tiền: {supportPaymentStateLabel(c.operations.payment.state)}
                      {c.operations.payment.paidAmountVnd > 0
                        ? ` · ${supportTotalLabel(c.operations.payment,
                            `đã thu ${formatVnd(c.operations.payment.paidAmountVnd)}`)}`
                        : ""}
                      {c.operations.payment.refundedTotalVnd > 0
                        ? ` · đã ghi hoàn ${formatVnd(c.operations.payment.refundedTotalVnd)}`
                        : ""}
                      {supportAgencyMoneyView(c.operations.payment)
                        .listSuffix ?? ""}
                      {" · Vé: "}
                      {supportTicketingStateLabel(c.operations.ticketing.state)}
                      {c.operations.ticketing.documents.length > 0
                        ? ` (${supportTotalLabel(c.operations.payment, "chứng từ")} ${c.operations.ticketing.documents
                            .map((d) => d.documentMasked).join(", ")})`
                        : ""}
                    </small>
                    {c.operations.discrepancyReasons.length > 0 && (
                      <small className="support-flags">
                        Chênh lệch: {c.operations.discrepancyReasons
                          .map(supportDiscrepancyReasonLabel).join(" · ")}
                      </small>
                    )}
                    {paymentBlockedException(c) && (
                      <small className="support-flags">
                        {c.scheduleChanged ? "Giờ bay đã đổi. " : ""}
                        {c.priceMismatch ? "Giá hãng xác nhận chênh lệch. " : ""}
                        {"Đang chặn thanh toán."}
                      </small>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="card support-detail-card">
          {!detail && (
            <>
              <h3>Chi tiết ca</h3>
              <p className="muted">Chọn một ca ở danh sách bên trái để xem thông tin đã che,
                dòng thời gian, ghi chú và các thao tác hỗ trợ.</p>
            </>
          )}
          {detail && (
            <>
              <h3>Ca {detail.orderCode} — {supportStatusLabel(detail.status)}</h3>
              <dl className="order-facts">
                <div><dt>{supportTotalLabel(detail.operations.payment, "Tuyến")}</dt><dd>{detail.route.origin} → {detail.route.destination}</dd></div>
                <div><dt>{supportTotalLabel(detail.operations.payment, "Ngày bay")}</dt><dd>{detail.departureDate
                  ? formatDateVi(`${detail.departureDate}T00:00:00`) : "—"}</dd></div>
                <div><dt>{supportTotalLabel(detail.operations.payment, "PNR (đã che)")}</dt><dd>{detail.pnrMasked ?? "Chưa có"}</dd></div>
                <div><dt>{supportTotalLabel(detail.operations.payment, "Liên hệ (đã che)")}</dt><dd>{detail.contactMasked}</dd></div>
                <div><dt>{supportTotalLabel(detail.operations.payment, "Tổng tiền")}</dt><dd>{formatVnd(detail.totalPriceVnd)}</dd></div>
                {typeof detail.bookedTotalPriceVnd === "number" && (
                  <div><dt>{supportTotalLabel(detail.operations.payment, "Tổng hãng xác nhận")}</dt><dd>{formatVnd(detail.bookedTotalPriceVnd)}
                    {/* #485: delta suffix reference-only after refund. */}
                    {typeof detail.priceDeltaVnd === "number" && detail.priceDeltaVnd !== 0
                      ? ` (${supportTotalLabel(detail.operations.payment,
                          `chênh ${detail.priceDeltaVnd > 0 ? "+" : ""}${formatVnd(detail.priceDeltaVnd)}`)})`
                      : ""}</dd></div>
                )}
                {/* #371: fully refunded — no hold/pay deadline fact. */}
                <div><dt>{supportTotalLabel(detail.operations.payment, "Hạn giữ chỗ")}</dt><dd>{detail.holdUntil &&
                  !supportFullyRefunded(detail.operations.payment)
                  ? formatDateTimeVi(detail.holdUntil) : "—"}</dd></div>
                <div><dt>{supportTotalLabel(detail.operations.payment,
                  supportPayByLabel(detail.operations.payment))}</dt>
                  <dd>{detail.payBy &&
                  !supportFullyRefunded(detail.operations.payment)
                  ? formatDateTimeVi(detail.payBy) : "—"}</dd></div>
                <div><dt>{supportTotalLabel(detail.operations.payment, "Lần kiểm tra cuối")}</dt><dd>{supportLastCheckedAt(detail)
                  ? formatDateTimeVi(supportLastCheckedAt(detail) as string)
                  : "Chưa kiểm tra với hãng"}</dd></div>
                <div><dt>{supportTotalLabel(detail.operations.payment, "Người phụ trách")}</dt><dd>{detail.assignee ?? "Chưa ai nhận"}</dd></div>
              </dl>
              {/* #503: section heading reference-only after refund. */}
              <h4>{supportTotalLabel(detail.operations.payment, "Vận hành tiền / vé")}</h4>
              <dl className="order-facts">
                <div><dt>{supportTotalLabel(detail.operations.payment, "Tiền")}</dt><dd>
                  {supportPaymentStateLabel(detail.operations.payment.state)}
                  {detail.operations.payment.resultAt
                    ? ` · ghi nhận ${formatDateTimeVi(detail.operations.payment.resultAt)}`
                    : ""}
                </dd></div>
                {/* #171: provider-paid-not-held asserts no amount —
                    0 here must never read as "đã thu 0đ". */}
                <div><dt>{supportTotalLabel(detail.operations.payment, "Đã thu")}</dt><dd>{supportProviderPaidNotHeld(
                  detail.operations.payment)
                  ? "Chưa xác nhận số tiền agency giữ"
                  : formatVnd(detail.operations.payment.paidAmountVnd)}</dd></div>
                <div><dt>Đã ghi hoàn</dt><dd>{formatVnd(detail.operations.payment.refundedTotalVnd)}</dd></div>
                <div><dt>{supportAgencyMoneyView(
                  detail.operations.payment).heldLabel}</dt>
                  <dd>{supportProviderPaidNotHeld(detail.operations.payment)
                    ? "Chưa xác nhận số tiền"
                    : formatVnd(detail.operations.payment.refundableVnd)}</dd></div>
                <div><dt>{supportTotalLabel(detail.operations.payment, "Vé")}</dt><dd>{supportTicketingStateLabel(detail.operations.ticketing.state)}</dd></div>
                {/* #497: doc label reference-only after refund. */}
                {detail.operations.ticketing.documents.length > 0 && (
                  <div><dt>{supportTotalLabel(detail.operations.payment, "Chứng từ (đã che)")}</dt><dd>
                    {detail.operations.ticketing.documents
                      .map((d) => `${d.direction === "return" ? "Chiều về" : "Chiều đi"} khách ${d.passengerIndex + 1}: ${d.documentMasked}`)
                      .join(" · ")}
                  </dd></div>
                )}
                {detail.operations.queues.length > 0 && (
                  <div><dt>{supportTotalLabel(detail.operations.payment, "Hàng chờ")}</dt><dd>
                    {detail.operations.queues
                      .map((q) => SUPPORT_QUEUES.find((x) => x.id === q)?.label ?? q)
                      .join(" · ")}
                  </dd></div>
                )}
              </dl>
              {supportAgencyMoneyView(detail.operations.payment)
                .notice && (
                <p className="alert warn" role="alert">
                  {supportAgencyMoneyView(detail.operations.payment).notice}
                </p>
              )}
              {detail.operations.discrepancyReasons.length > 0 && (
                <p className="alert warn" role="alert">
                  Chênh lệch cần xử lý: {detail.operations.discrepancyReasons
                    .map(supportDiscrepancyReasonLabel).join(" · ")}.
                </p>
              )}
              {paymentBlockedException(detail) && (
                <p className="alert warn" role="alert">
                  {detail.scheduleChanged ? "Giờ bay đã thay đổi. " : ""}
                  {detail.priceMismatch ? "Giá hãng xác nhận có chênh lệch. " : ""}
                  {"Đơn đang bị chặn thanh toán — xử lý theo quy trình ngoại lệ ngoài hệ thống."}
                </p>
              )}
              {detail.passengers.length > 0 && (
                <>
                  <h4>{supportTotalLabel(detail.operations.payment, "Hành khách (đã che)")}</h4>
                  <ul className="support-passengers">
                    {detail.passengers.map((x, i) => (
                      <li key={i}>{x.nameMasked} — {PASSENGER_LABEL[x.type] ?? x.type}</li>
                    ))}
                  </ul>
                </>
              )}
              {detail.legs.length > 0 && (
                <>
                  <h4>{supportTotalLabel(detail.operations.payment, "Chặng bay")}</h4>
                  <ul className="support-legs">
                    {detail.legs.map((leg) => (
                      <li key={leg.direction}>
                        {leg.direction === "return" ? "Chiều về" : "Chiều đi"}: {leg.status}
                        {" · "}{leg.passengerCount} khách
                        {leg.pnrMasked
                          ? ` · ${supportTotalLabel(detail.operations.payment, "PNR")} ${leg.pnrMasked}`
                          : ""}
                        {leg.departureAt ? ` · khởi hành ${formatDateTimeVi(leg.departureAt)}` : ""}
                        {leg.scheduleChanged && leg.previousDepartureAt
                          ? ` (giờ cũ ${formatDateTimeVi(leg.previousDepartureAt)})` : ""}
                        {leg.reason ? ` · ${leg.reason}` : ""}
                      </li>
                    ))}
                  </ul>
                </>
              )}

              <h4>{supportTotalLabel(detail.operations.payment, "Dòng thời gian")}</h4>
              <ol className="support-timeline">
                {supportTimeline(detail).map((event, i) => (
                  <li key={`${event.at}-${i}`}>
                    <strong>{event.label}</strong>
                    <small>{formatDateTimeVi(event.at)}</small>
                    {event.detail && <p>{event.detail}</p>}
                  </li>
                ))}
              </ol>

              <h4>Ghi chú</h4>
              {detail.notes.length === 0 && <p className="muted">Chưa có ghi chú nào.</p>}
              <ul className="support-notes">
                {detail.notes.map((note) => (
                  <li key={note.id}>
                    <strong>{note.author}</strong>
                    <small> · {formatDateTimeVi(note.createdAt)}</small>
                    <p>{note.body}</p>
                  </li>
                ))}
              </ul>
              {actions.includes("note") && (
                <div className="field">
                  <label htmlFor="support-note">Thêm ghi chú</label>
                  <textarea id="support-note" rows={3} value={noteBody}
                    maxLength={SUPPORT_NOTE_MAX_CHARS}
                    onChange={(e) => setNoteBody(e.target.value)}
                    placeholder="Ghi lại việc đã kiểm tra/xử lý (không ghi thông tin cá nhân đầy đủ của khách)" />
                  <small className="muted">{noteBody.trim().length}/{SUPPORT_NOTE_MAX_CHARS} ký tự ·
                    ghi chú không sửa/xoá được</small>
                </div>
              )}

              {actions.includes("record-refund") && (
                <fieldset className="support-ops-form">
                  <legend>Ghi bằng chứng hoàn tiền</legend>
                  <p className="muted">Chỉ ghi nhận bằng chứng hoàn đã xử lý ngoài
                    hệ thống — thao tác này <strong>không chuyển tiền</strong>.
                    Còn có thể ghi hoàn: {formatVnd(detail.operations.payment.refundableVnd)}.
                    Mã bằng chứng là mã mờ đối chiếu nội bộ, không ghi thông tin
                    cá nhân của khách.</p>
                  <div className="field">
                    <label htmlFor="support-refund-amount">Số tiền hoàn (VND)</label>
                    <input id="support-refund-amount" inputMode="numeric"
                      autoComplete="off" value={refundForm.amountVnd}
                      onChange={(e) => setRefundForm(
                        { ...refundForm, amountVnd: e.target.value })}
                      placeholder="Ví dụ: 500000" />
                  </div>
                  <div className="field">
                    <label htmlFor="support-refund-reason">Lý do hoàn</label>
                    <select id="support-refund-reason" value={refundForm.reason}
                      onChange={(e) => setRefundForm(
                        { ...refundForm, reason: e.target.value })}>
                      {SUPPORT_REFUND_REASONS.map((r) => (
                        <option key={r.id} value={r.id}>{r.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="support-refund-evidence">Mã bằng chứng</label>
                    <input id="support-refund-evidence" autoComplete="off"
                      autoCapitalize="off" spellCheck={false}
                      value={refundForm.evidenceRef}
                      onChange={(e) => setRefundForm(
                        { ...refundForm, evidenceRef: e.target.value })}
                      placeholder="Ví dụ: EV-2026-001" />
                    <small className="muted">Biên bản/chứng từ đã loại dữ liệu nhạy
                      cảm; chỉ nhập mã đối chiếu, không nhập nội dung chứa thông
                      tin khách.</small>
                  </div>
                  <button type="button" className="btn primary" disabled={!!busy}
                    onClick={() => void act("refund")}>
                    {busy === "refund" ? "Đang ghi nhận…" : "Ghi nhận hoàn (không chuyển tiền)"}
                  </button>
                </fieldset>
              )}


              {actions.includes("record-agency-refund") && (
                <fieldset className="support-ops-form">
                  <legend>Ghi nhận hoàn thủ công qua agency</legend>
                  <p className="muted">Tiền do agency/provider giữ, không có API
                    hủy/hoàn — ghi lại kết quả agency đã báo. Thao tác này
                    <strong> không chuyển tiền</strong> và không hứa khách hoàn
                    tự động. Agency đang giữ:{" "}
                    {formatVnd(supportAgencyMoneyView(
                      detail.operations.payment).agencyHeldAmountVnd)}.
                    {supportAgencyRefundSummary(detail.operations.payment)
                      .recordedRefundedVnd > 0 && (
                      <> Đã ghi nhận agency hoàn:{" "}
                        {formatVnd(supportAgencyRefundSummary(
                          detail.operations.payment).recordedRefundedVnd)}
                        {" "}— còn lại tối đa ghi nhận REFUNDED:{" "}
                        {formatVnd(supportAgencyRefundSummary(
                          detail.operations.payment).remainingVnd ?? 0)}.</>
                    )}</p>
                  <div className="field">
                    <label htmlFor="support-agency-refund-outcome">
                      Kết quả agency báo</label>
                    <select id="support-agency-refund-outcome"
                      value={agencyRefundForm.outcome}
                      onChange={(e) => setAgencyRefundForm(
                        { ...agencyRefundForm, outcome: e.target.value })}>
                      {AGENCY_REFUND_OUTCOMES.map((o) => (
                        <option key={o.id} value={o.id}>{o.label}</option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="support-agency-refund-amount">
                      Số tiền ghi nhận (VND)</label>
                    <input id="support-agency-refund-amount" inputMode="numeric"
                      autoComplete="off" value={agencyRefundForm.amountVnd}
                      onChange={(e) => setAgencyRefundForm(
                        { ...agencyRefundForm, amountVnd: e.target.value })}
                      placeholder="Ví dụ: 500000" />
                  </div>
                  <div className="field">
                    <label htmlFor="support-agency-refund-evidence">
                      Mã bằng chứng</label>
                    <input id="support-agency-refund-evidence" autoComplete="off"
                      autoCapitalize="off" spellCheck={false}
                      value={agencyRefundForm.evidenceRef}
                      onChange={(e) => setAgencyRefundForm(
                        { ...agencyRefundForm, evidenceRef: e.target.value })}
                      placeholder="Ví dụ: AG-2026-001" />
                    <small className="muted">Chỉ nhập mã đối chiếu đã làm sạch,
                      không nhập thông tin cá nhân của khách.</small>
                  </div>
                  <button type="button" className="btn primary" disabled={!!busy}
                    onClick={() => void act("agency-refund")}>
                    {busy === "agency-refund"
                      ? "Đang ghi nhận…"
                      : "Ghi nhận hoàn agency (không chuyển tiền)"}
                  </button>
                </fieldset>
              )}

              {confirmOps && (
                <div className="alert warn" role="alertdialog"
                  aria-label={confirmOps === "issue"
                    ? "Xác nhận xuất vé giả" : "Xác nhận đối soát xuất vé giả"}>
                  <p>{confirmOps === "issue"
                    ? "Xuất vé giả cho ca này bằng nhà cung cấp giả của môi trường thử? Đây không phải vé thật, không gọi hãng/BGT thật. Chỉ một người được khởi tạo; nếu chưa rõ kết quả phải đối soát, không xuất lại."
                    : "Đối soát lượt xuất vé giả chưa rõ kết quả với nhà cung cấp giả? Đối soát chỉ truy vấn kết quả, không xuất vé mới."}</p>
                  <div className="modal-actions">
                    <button type="button" className="btn primary" disabled={!!busy}
                      autoFocus
                      onClick={() => void act(confirmOps)}>
                      {busy === confirmOps
                        ? "Đang xử lý…"
                        : confirmOps === "issue"
                          ? "Xác nhận xuất vé giả"
                          : "Xác nhận đối soát"}
                    </button>
                    <button type="button" className="btn ghost" disabled={!!busy}
                      onClick={() => setConfirmOps(null)}>
                      Huỷ
                    </button>
                  </div>
                </div>
              )}

              <div className="modal-actions">
                {actions.includes("claim") && (
                  <button type="button" className="btn primary" disabled={!!busy}
                    onClick={() => void act("claim")}>
                    {busy === "claim" ? "Đang nhận…" : "Nhận việc"}
                  </button>
                )}
                {actions.includes("note") && (
                  <button type="button" className="btn ghost" disabled={!!busy}
                    onClick={() => void act("note")}>
                    {busy === "note" ? "Đang lưu…" : "Lưu ghi chú"}
                  </button>
                )}
                {actions.includes("sync") && (
                  <button type="button" className="btn ghost" disabled={!!busy}
                    onClick={() => void act("sync")}>
                    {busy === "sync" ? "Đang xếp hàng…" : "Đồng bộ với hãng"}
                  </button>
                )}
                {actions.includes("release") && (
                  <button type="button" className="btn ghost" disabled={!!busy}
                    onClick={() => void act("release")}>
                    {busy === "release" ? "Đang trả…" : "Trả việc"}
                  </button>
                )}
                {actions.includes("issue-ticket") && (
                  <button type="button" className="btn primary" disabled={!!busy}
                    onClick={() => setConfirmOps("issue")}>
                    Xuất vé giả
                  </button>
                )}
                {actions.includes("reconcile-ticketing") && (
                  <button type="button" className="btn primary" disabled={!!busy}
                    onClick={() => setConfirmOps("reconcile")}>
                    Đối soát xuất vé
                  </button>
                )}
                <button type="button" className="btn ghost" disabled={!!busy}
                  onClick={() => void openCase(detail.orderId)}>
                  Tải lại chi tiết
                </button>
              </div>
              <p className="muted">Chỉ người phụ trách hoặc trưởng ca mới ghi chú/đồng bộ/trả
                việc/ghi hoàn/xuất vé được; mỗi ca chỉ một người nhận xử lý. Ghi hoàn
                chỉ ghi nhận bằng chứng, xuất vé là vé giả — bàn hỗ trợ không thu/hoàn
                tiền thật, không xuất vé thật và không đặt lại vé.</p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
