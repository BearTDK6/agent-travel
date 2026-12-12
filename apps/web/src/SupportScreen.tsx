import { useCallback, useState } from "react";
import { ApiError, supportApi } from "./api.js";
import { PASSENGER_LABEL, formatDateTimeVi, formatDateVi, formatVnd } from "./format.js";
import {
  DEFAULT_SUPPORT_FILTERS, SUPPORT_NOTE_MAX_CHARS, SUPPORT_STATUSES,
  allowedSupportActions, buildSupportQuery, sortSupportCasesByDeadline,
  supportDeadline, supportDeadlineState, supportErrorMessage,
  supportLastCheckedAt, supportStatusLabel, supportTimeline,
  validateSupportFilters, validateSupportNote,
  type SupportFilters,
} from "./logic.js";
import type { SupportOrder, SupportOrderDetail } from "./types.js";

/** OTA-047 (#48): minimal internal support console over the OTA-042 API
 *  (docs/support-console.md). The staff token is kept ONLY in this
 *  component's memory — never localStorage/sessionStorage/cookie/URL —
 *  so leaving the screen or reloading drops it. Cases are listed by
 *  nearest deadline, with filters, a timeline from real API timestamps,
 *  notes, claim/release and provider sync. There is deliberately NO
 *  collect-payment, issue-ticket or re-book action anywhere here:
 *  allowedSupportActions() drops anything but claim/note/sync/release. */
export default function SupportScreen(p: { onExit: () => void }) {
  const [tokenInput, setTokenInput] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [filters, setFilters] = useState<SupportFilters>(DEFAULT_SUPPORT_FILTERS);
  const [cases, setCases] = useState<SupportOrder[] | null>(null);
  const [detail, setDetail] = useState<SupportOrderDetail | null>(null);
  const [noteBody, setNoteBody] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const logout = useCallback((message?: string) => {
    setToken(null); setTokenInput("");
    setCases(null); setDetail(null); setNoteBody("");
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

  async function openCase(orderId: string) {
    if (!token || busy) return;
    setBusy(`open:${orderId}`); setError(null); setNotice(null);
    try {
      setDetail(await supportApi.get(token, orderId));
      setNoteBody("");
    } catch (e) { fail(e, "Chưa mở được chi tiết ca. Vui lòng thử lại."); }
    finally { setBusy(null); }
  }

  /** claim/release/sync/note, then re-read detail + list so assignee,
   *  notes and "lần kiểm tra cuối" always show server truth. */
  async function act(kind: "claim" | "release" | "sync" | "note") {
    if (!token || !detail || busy) return;
    if (kind === "note") {
      const invalid = validateSupportNote(noteBody);
      if (invalid) { setError(invalid); return; }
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
      } else {
        await supportApi.addNote(token, detail.orderId, noteBody.trim());
        setNoteBody("");
        setNotice(`Đã thêm ghi chú vào ca ${detail.orderCode}.`);
      }
      setDetail(await supportApi.get(token, detail.orderId));
      await loadCases(token, filters).catch(() => { /* list refresh is best-effort */ });
    } catch (e) {
      fail(e, "Thao tác chưa thực hiện được. Vui lòng thử lại.");
    } finally { setBusy(null); }
  }

  if (!token) {
    return (
      <section className="card">
        <h2>Bàn hỗ trợ nội bộ</h2>
        <p className="muted">Dành cho nhân viên hỗ trợ: xem ca theo hạn chót, nhận việc,
          ghi chú và đồng bộ trạng thái với hãng. Bàn hỗ trợ không thu tiền,
          không xuất vé và không đặt lại vé.</p>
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
          <small>Ca sắp xếp theo hạn chót gần nhất trước · không thu tiền / xuất vé / đặt lại vé tại đây</small>
        </div>
        <button type="button" className="btn ghost" disabled={!!busy}
          onClick={() => logout()}>
          Đăng xuất (xoá mã xác thực)
        </button>
      </div>

      <form className="card support-filters"
        onSubmit={(e) => { e.preventDefault(); void applyFilters(); }} noValidate>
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

      {notice && <p className="alert warn" role="status">{notice}</p>}
      {error && <p className="alert error" role="alert">{error}</p>}

      <div className="support-grid">
        <div className="card">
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
                      {c.pnrMasked ? ` · PNR ${c.pnrMasked}` : ""}</small>
                    <small>
                      {deadline
                        ? `${deadline.kind === "payBy" ? "Hạn thanh toán" : "Hạn giữ chỗ"}: ${formatDateTimeVi(deadline.at)}`
                        : "Không có hạn chót"}
                      {" · "}{c.assignee ? `Phụ trách: ${c.assignee}` : "Chưa ai nhận"}
                    </small>
                    <small>Lần kiểm tra cuối: {lastChecked
                      ? formatDateTimeVi(lastChecked)
                      : "chưa kiểm tra với hãng"}</small>
                    {(c.paymentBlocked || c.scheduleChanged || c.priceMismatch) && (
                      <small className="support-flags">
                        {c.scheduleChanged ? "Giờ bay đã đổi. " : ""}
                        {c.priceMismatch ? "Giá hãng xác nhận chênh lệch. " : ""}
                        {c.paymentBlocked ? "Đang chặn thanh toán." : ""}
                      </small>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="card">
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
                <div><dt>Tuyến</dt><dd>{detail.route.origin} → {detail.route.destination}</dd></div>
                <div><dt>Ngày bay</dt><dd>{detail.departureDate
                  ? formatDateVi(`${detail.departureDate}T00:00:00`) : "—"}</dd></div>
                <div><dt>PNR (đã che)</dt><dd>{detail.pnrMasked ?? "Chưa có"}</dd></div>
                <div><dt>Liên hệ (đã che)</dt><dd>{detail.contactMasked}</dd></div>
                <div><dt>Tổng tiền</dt><dd>{formatVnd(detail.totalPriceVnd)}</dd></div>
                {typeof detail.bookedTotalPriceVnd === "number" && (
                  <div><dt>Tổng hãng xác nhận</dt><dd>{formatVnd(detail.bookedTotalPriceVnd)}
                    {typeof detail.priceDeltaVnd === "number" && detail.priceDeltaVnd !== 0
                      ? ` (chênh ${detail.priceDeltaVnd > 0 ? "+" : ""}${formatVnd(detail.priceDeltaVnd)})`
                      : ""}</dd></div>
                )}
                <div><dt>Hạn giữ chỗ</dt><dd>{detail.holdUntil
                  ? formatDateTimeVi(detail.holdUntil) : "—"}</dd></div>
                <div><dt>Hạn thanh toán</dt><dd>{detail.payBy
                  ? formatDateTimeVi(detail.payBy) : "—"}</dd></div>
                <div><dt>Lần kiểm tra cuối</dt><dd>{supportLastCheckedAt(detail)
                  ? formatDateTimeVi(supportLastCheckedAt(detail) as string)
                  : "Chưa kiểm tra với hãng"}</dd></div>
                <div><dt>Người phụ trách</dt><dd>{detail.assignee ?? "Chưa ai nhận"}</dd></div>
              </dl>
              {(detail.paymentBlocked || detail.scheduleChanged || detail.priceMismatch) && (
                <p className="alert warn" role="alert">
                  {detail.scheduleChanged ? "Giờ bay đã thay đổi. " : ""}
                  {detail.priceMismatch ? "Giá hãng xác nhận có chênh lệch. " : ""}
                  {detail.paymentBlocked ? "Đơn đang bị chặn thanh toán — xử lý theo quy trình ngoại lệ ngoài hệ thống." : ""}
                </p>
              )}
              {detail.passengers.length > 0 && (
                <>
                  <h4>Hành khách (đã che)</h4>
                  <ul>
                    {detail.passengers.map((x, i) => (
                      <li key={i}>{x.nameMasked} — {PASSENGER_LABEL[x.type] ?? x.type}</li>
                    ))}
                  </ul>
                </>
              )}
              {detail.legs.length > 0 && (
                <>
                  <h4>Chặng bay</h4>
                  <ul>
                    {detail.legs.map((leg) => (
                      <li key={leg.direction}>
                        {leg.direction === "return" ? "Chiều về" : "Chiều đi"}: {leg.status}
                        {" · "}{leg.passengerCount} khách
                        {leg.pnrMasked ? ` · PNR ${leg.pnrMasked}` : ""}
                        {leg.departureAt ? ` · khởi hành ${formatDateTimeVi(leg.departureAt)}` : ""}
                        {leg.scheduleChanged && leg.previousDepartureAt
                          ? ` (giờ cũ ${formatDateTimeVi(leg.previousDepartureAt)})` : ""}
                        {leg.reason ? ` · ${leg.reason}` : ""}
                      </li>
                    ))}
                  </ul>
                </>
              )}

              <h4>Dòng thời gian</h4>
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
                <button type="button" className="btn ghost" disabled={!!busy}
                  onClick={() => void openCase(detail.orderId)}>
                  Tải lại chi tiết
                </button>
              </div>
              <p className="muted">Chỉ người phụ trách hoặc trưởng ca mới ghi chú/đồng bộ/trả
                việc được. Bàn hỗ trợ không có lệnh thu tiền, xuất vé hay đặt lại vé.</p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
