import { Component, Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { DEFAULT_SYSTEM_CONFIG, type SystemConfig } from "@ota/contracts";
import { fetchSystemConfig } from "./systemConfig.js";
// OTA-069: the internal support console is a separate chunk loaded on
// demand — travellers booking a flight never download staff tooling in
// the initial bundle. The hash carries no token (OTA-047), so a lazy
// load changes nothing about who can open it.
const SupportScreen = lazy(() => import("./SupportScreen.js"));
/** QA #130: a lazy chunk can fail to load (dropped connection, or a
 *  deploy replaced the hashed chunk while this tab was open). Without
 *  a boundary React unmounts the whole app to a blank screen; staff
 *  get a recovery card instead — reload fetches the fresh index/chunk,
 *  or they can go back to search. The rejected lazy() promise stays
 *  cached for this tab, so reload is the real retry path. */
class SupportChunkBoundary extends Component<
  { onExit: () => void; children: ReactNode }, { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="card recovery-card" role="alert">
        <h2>Không tải được màn hình hỗ trợ nội bộ</h2>
        <p>Kết nối có thể đã bị ngắt, hoặc bản triển khai mới đã thay
          thế tệp màn hình này. Tải lại trang để lấy bản mới nhất.</p>
        <div className="modal-actions">
          <button type="button" className="btn primary"
            onClick={() => window.location.reload()}>Tải lại trang</button>
          <button type="button" className="btn ghost"
            onClick={this.props.onExit}>Về tìm chuyến</button>
        </div>
      </section>
    );
  }
}
/** OTA-008: app-level boundary. A render crash anywhere must land on a
 *  recovery card, not a blank page. The card shows no error detail
 *  (it can carry passenger/order data) and never auto-retries a write:
 *  reload only re-reads state from the server. */
export class AppErrorBoundary extends Component<
  { children: ReactNode }, { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="container">
        <section className="card recovery-card" role="alert">
          <h1>Trang gặp sự cố hiển thị</h1>
          <p>Chúng tôi chưa thực hiện lại bất kỳ thao tác giữ chỗ hay
            thanh toán nào. Tải lại trang để xem trạng thái mới nhất
            từ máy chủ.</p>
          <button type="button" className="btn primary"
            onClick={() => window.location.reload()}>Tải lại trang</button>
        </section>
      </main>
    );
  }
}
import { ApiError, api, newIdempotencyKey, searchFlights, serverNowMs } from "./api.js";
import {
  applyRobotsMeta, funnelAnalytics, leadDaysBand, passengerBand,
} from "./analytics.js";
import {
  PASSENGER_LABEL, dateInputValue, dayOffset, formatDateTimeVi, formatDateVi,
  formatDuration, formatTime, formatVnd,
} from "./format.js";
import {
  CABIN_OPTIONS, cabinDisplayLabel, LOOKUP_GRANT_EXPIRED_MESSAGE, LOOKUP_MAX_SENDS,
  LOOKUP_SENT_MESSAGE, SORT_OPTIONS, TIME_BUCKETS, buildIdLabel, holdGate, safeExternalUrl,
  OFFER_PAGE_SIZE, canResendLookupOtp, comparePackages, displayName, filterAndSortOffers, firstErrorField,
  formatCountdown, isCompleteLookupOtp, lookupErrorMessage, lookupResendCooldownSeconds,
  maskLookupContactInput, nextShownCount, normalizeLookupOtpInput, passengerReviewRows, secondsUntil,
  validateLookupRequest,
  CHECKOUT_HOLD_NOTICE, HELD_NOT_PAID_NOT_TICKETED_NOTICE,
  PROVIDER_PAID_CANCEL_REFUND_NOTICE, PROVIDER_PAID_NOT_HELD_NOTICE,
  PROVIDER_PAID_NOT_TICKETED_NOTICE, RECORDED_PAYMENT_NOT_TICKETED_NOTICE,
  RECORDED_PAYMENT_SUPPORT_NOTICE,
  confirmationSupportVisible,
  isProviderPaid, isProviderPaidNotHeld, isRecordedPayment, lookupPaymentWording,
  lookupPnrRefundNote, lookupProviderPaid, lookupRefundFooterWording,
  awaitingAmountLabel, newBookingActionVisible, orderTotalLabel,
  providerPaidCancelRefundVisible,
  recordedPaymentStage, recordedRefundBanner,
  recordedRefundLegsCodeNote, retrieveComparisonRefundNote,
  partialBannerCheckSuffix, paymentBlockedException, serviceFeeNote,
  AWAITING_PAYMENT_QR_IMAGE_ERROR_NOTICE, AWAITING_PAYMENT_QR_NOTICE,
  AWAITING_PAYMENT_QR_REMAINDER_NOTICE, AWAITING_PAYMENT_QR_SCAN_NOTICE,
  awaitingPaymentDeadlinePending, awaitingPaymentDeadlineRemainingLabel,
  awaitingPaymentDeadlineUrgentNotice,
  awaitingPaymentPanelView,
  awaitingPaymentRecheckLabel,
  awaitingPaymentQrCopyFields,
  awaitingPaymentQrCopyNotice, type AwaitingPaymentQrCopyField,
  confirmationDocumentRefundNote, confirmationDocumentRows,
  confirmationView,
  isFakeGatewayRedirect, orderPollDelayMs, orderStatusGuidance, orderTrackingView,
  parseHashRoute, parsePaymentReturnHint, passengerTypeList, paymentCountdownSeconds, paymentScreenState,
  paymentStatusLabel, quoteVersionKey, resultsEmptyState, validateGatewayRedirect,
  reviewConsentValid, totalPassengers, visibleOffers,
  validatePassengerForm, validateSearchCriteria, registerLogoClick,
  TRIP_TYPE_OPTIONS, addDaysToDateInput, adjustReturnDate, directionLabel, isRoundTripOffer,
  offerLegs, orderLegRows, packagePriceSummary, retrieveComparisonView,
  type FieldErrors, type SortMode, type TimeBucket,
} from "./logic.js";
import type {
  Airport, CabinClass, FarePackage, LookupOrderView, Offer, OfferLeg, Order,
  OrderConfirmationSummary, PassengerCounts,
  PassengerInput, PassengerType, PaymentStatusResponse, PaymentTransaction, Quote,
  Scenario, SearchResult, TripType,
} from "./types.js";

type Screen = "search" | "results" | "checkout" | "order" | "lookup" | "support" | "not-found";

const FALLBACK_AIRPORTS: Airport[] = [
  { code: "HAN", name: "Sân bay Nội Bài", city: "Hà Nội" },
  { code: "SGN", name: "Sân bay Tân Sơn Nhất", city: "TP. Hồ Chí Minh" },
  { code: "DAD", name: "Sân bay Đà Nẵng", city: "Đà Nẵng" },
  { code: "CXR", name: "Sân bay Cam Ranh", city: "Nha Trang" },
  { code: "PQC", name: "Sân bay Phú Quốc", city: "Phú Quốc" },
  { code: "HPH", name: "Sân bay Cát Bi", city: "Hải Phòng" },
  { code: "VCA", name: "Sân bay Cần Thơ", city: "Cần Thơ" },
  { code: "HUI", name: "Sân bay Phú Bài", city: "Huế" },
];

const SCENARIOS: { id: Scenario; label: string; hint: string }[] = [
  { id: "success", label: "Thành công", hint: "Giữ chỗ bình thường, nhận mã giữ chỗ" },
  { id: "price-change", label: "Đổi giá", hint: "Giá thay đổi khi chọn gói, cần xác nhận giá mới" },
  { id: "lost-response", label: "Mất phản hồi", hint: "Đơn vào trạng thái đang kiểm tra (UNKNOWN)" },
  { id: "sold-out", label: "Hết chỗ", hint: "Gói vừa hết chỗ khi tạo báo giá, cần chọn gói khác" },
  { id: "rejected", label: "Bị từ chối lúc giữ", hint: "Hãng từ chối giữ chỗ (REJECTED), cần chọn chuyến khác" },
];

// OTA-008: all hash routing goes through parseHashRoute (logic.ts).
// OTA-046/047: lookup/support hashes carry no code/grant/staff token —
// those stay in memory, so a shared/refreshed link opens a fresh form.
function initialRoute() {
  return parseHashRoute(window.location.hash);
}

export default function App() {
  const [config, setConfig] = useState<SystemConfig>(DEFAULT_SYSTEM_CONFIG);
  const [screen, setScreen] = useState<Screen>(() => {
    const route = initialRoute();
    return route.kind === "order" ? "order"
      : route.kind === "lookup" ? "lookup"
      : route.kind === "support" ? "support"
      : route.kind === "unknown" ? "not-found" : "search";
  });
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [origin, setOrigin] = useState<Airport>(FALLBACK_AIRPORTS[0]);
  const [destination, setDestination] = useState<Airport>(FALLBACK_AIRPORTS[1]);
  const [departureDate, setDepartureDate] = useState(() => dateInputValue(7));
  // OTA-RT-01: one-way by default (demo flow unchanged); switching to
  // khứ hồi reveals the return date, pre-filled 3 days after departure
  // but clearable — validation then blocks the search with a message.
  const [tripType, setTripType] = useState<TripType>("OW");
  const [returnDate, setReturnDate] = useState(() => dateInputValue(10));
  const [counts, setCounts] = useState<PassengerCounts>({ adults: 1, children: 0, infants: 0 });
  // OTA-021: cabin + direct-only criteria from the search form. The fake
  // provider only serves ECONOMY direct flights, so other cabins return
  // no offers — the form says so instead of failing silently.
  const [cabinClass, setCabinClass] = useState<CabinClass>("ECONOMY");
  const [directOnly, setDirectOnly] = useState(false);
  const [scenario, setScenario] = useState<Scenario>("success");
  // PO 2026-12-15 (#163): demo flow hidden by default; 5 quick logo
  // clicks toggle demo mode (banner + demo scenarios), remembered in
  // localStorage. Turning it off forces the normal search scenario.
  const [demoMode, setDemoMode] = useState<boolean>(() => {
    try { return window.localStorage.getItem("ota-demo-mode") === "1"; }
    catch { return false; }
  });
  const logoClicks = useRef<number[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [selected, setSelected] = useState<{ offer: Offer; pkg: FarePackage } | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteBusy, setQuoteBusy] = useState<string | null>(null);
  const [priceChange, setPriceChange] = useState<Quote | null>(null);
  // #170 QA #183: element that opened the price-change modal, captured
  // in choosePackage before the button is disabled for quoting (which
  // drops focus to body, so reading activeElement when the modal opens
  // would lose the return-focus target).
  const modalReturnFocus = useRef<HTMLElement | null>(null);
  const [orderId, setOrderId] = useState<string | null>(() => {
    const route = initialRoute();
    return route.kind === "order" ? route.orderId : null;
  });
  // OTA-033 (TC-14): the passenger/contact draft lives here, not in
  // CheckoutScreen, so going back to pick another flight/package and
  // returning in the same open session does not lose the form. Memory
  // only — never localStorage (passenger PII stays off disk).
  const [checkoutDraft, setCheckoutDraft] = useState<CheckoutDraft | null>(null);

  const [sessionRetrying, setSessionRetrying] = useState(false);
  // OTA-008: session/config load is a safe read — the error banner
  // offers an explicit retry instead of stranding the user on a
  // dead session until they guess to reload.
  const loadSession = useCallback(async () => {
    setSessionRetrying(true);
    try {
      await api.session();
      setSessionError(null);
    } catch {
      setSessionError("Chưa kết nối được tới máy chủ — bạn vẫn xem được giao diện, tìm chuyến sẽ báo lỗi nếu API chưa sẵn sàng.");
    } finally {
      setSessionRetrying(false);
    }
    setConfig(await fetchSystemConfig());
  }, []);
  useEffect(() => { void loadSession(); }, [loadSession]);

  // OTA-071: the static <title> in index.html is brand-free; the real
  // brand from SystemConfig takes over once config loads (PO decision:
  // no hard-coded brand in the shell).
  useEffect(() => {
    document.title = `${config.brandName} — Vé máy bay nội địa`;
  }, [config.brandName]);

  useEffect(() => {
    const onHash = () => {
      // OTA-070: private hash screens (order/lookup/support) are
      // noindex; the public search landing stays indexable.
      applyRobotsMeta(window.location.hash);
      const route = parseHashRoute(window.location.hash);
      // OTA-008: "#noi-dung" is the skip-link anchor, not a route.
      if (route.kind === "anchor") return;
      if (route.kind === "order") { setOrderId(route.orderId); setScreen("order"); }
      else if (route.kind === "lookup") setScreen("lookup");
      else if (route.kind === "support") setScreen("support");
      else if (route.kind === "unknown") setScreen("not-found");
      // Back to an empty hash leaves private screens for search;
      // internal results/checkout screens never change the hash, so
      // this only fires on real navigation.
      else setScreen("search");
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // OTA-070: screen changes that set the hash synchronously (goOrder
  // & friends) update robots meta immediately, without waiting for
  // the hashchange event.
  useEffect(() => {
    applyRobotsMeta(window.location.hash);
  }, [screen]);

  const goOrder = useCallback((id: string) => {
    window.location.hash = `/don-hang/${encodeURIComponent(id)}`;
    setOrderId(id); setScreen("order"); window.scrollTo({ top: 0 });
  }, []);

  const goSupport = useCallback(() => {
    window.location.hash = "/ho-tro";
    setScreen("support"); window.scrollTo({ top: 0 });
  }, []);

  const goLookup = useCallback(() => {
    window.location.hash = "/tra-cuu";
    setScreen("lookup"); window.scrollTo({ top: 0 });
  }, []);

  const resetToSearch = useCallback(() => {
    window.location.hash = "";
    setOrderId(null); setResult(null); setSelected(null); setQuote(null); setCheckoutDraft(null);
    setScreen("search"); window.scrollTo({ top: 0 });
  }, []);

  const handleLogoClick = () => {
    const r = registerLogoClick(logoClicks.current, Date.now());
    logoClicks.current = r.clicks;
    if (r.toggle) {
      const next = !demoMode;
      setDemoMode(next);
      try { window.localStorage.setItem("ota-demo-mode", next ? "1" : "0"); }
      catch { /* private mode: demo toggle just won't persist */ }
      if (!next) setScenario("success");
    }
    resetToSearch();
  };

  async function handleSearch() {
    if (searching) return;
    setSearchError(null);
    // OTA-021: one shared guard (logic.ts) — same rules as the API, so a
    // bad date or an oversized group is blocked before any request.
    const invalid = validateSearchCriteria({
      origin: origin.code, destination: destination.code, departureDate, counts,
      tripType, returnDate,
    });
    if (invalid) { setSearchError(invalid); return; }
    setSearching(true);
    try {
      const res = await searchFlights({
        origin: origin.code, destination: destination.code, departureDate, passengers: counts, scenario,
        cabinClass, directOnly, tripType,
        // OTA-RT-01: returnDate goes on the wire only for khứ hồi.
        ...(tripType === "RT" ? { returnDate } : {}),
      });
      // OTA-070: anonymous funnel step — outcome + coarse bands
      // only, never the route, date, or any id.
      funnelAnalytics.track({
        event: "search_completed",
        outcome: res.offers.length > 0 ? "results" : "no_results",
        cabin: cabinClass,
        passengerBand: passengerBand(totalPassengers(counts)),
        leadDaysBand: leadDaysBand(departureDate),
      });
      setResult(res); setScreen("results"); window.scrollTo({ top: 0 });
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : "Tìm chuyến thất bại. Vui lòng thử lại.");
    } finally { setSearching(false); }
  }

  async function choosePackage(offer: Offer, pkg: FarePackage) {
    if (!result || quoteBusy) return;
    modalReturnFocus.current = document.activeElement as HTMLElement | null;
    setQuoteBusy(pkg.packageId); setSearchError(null);
    // OTA-070: selection counts even if quoting then fails (sold
    // out) — that drop is exactly what the funnel should show.
    funnelAnalytics.track({
      event: "offer_selected", outcome: "selected",
      cabin: offer.cabinClass,
      passengerBand: passengerBand(totalPassengers(counts)),
      leadDaysBand: leadDaysBand(departureDate),
    });
    try {
      const q = await api.createQuote({ searchId: result.searchId, offerId: offer.offerId, packageId: pkg.packageId });
      funnelAnalytics.track({
        event: "quote_created",
        outcome: q.status === "PRICE_CHANGED" ? "price_changed" : "active",
        cabin: offer.cabinClass,
        passengerBand: passengerBand(totalPassengers(counts)),
        leadDaysBand: leadDaysBand(departureDate),
      });
      setSelected({ offer: q.offer ?? offer, pkg });
      if (q.status === "PRICE_CHANGED") setPriceChange(q);
      else { setQuote(q); setScreen("checkout"); window.scrollTo({ top: 0 }); }
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : "Không tạo được báo giá. Vui lòng thử lại.");
    } finally { setQuoteBusy(null); }
  }

  async function acceptPriceChange() {
    if (!priceChange || quoteBusy) return;
    setQuoteBusy("accept");
    try {
      const q = await api.acceptQuote(priceChange.quoteId);
      setQuote(q); setPriceChange(null); setScreen("checkout"); window.scrollTo({ top: 0 });
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : "Không xác nhận được giá mới. Vui lòng thử lại.");
      setPriceChange(null);
    } finally { setQuoteBusy(null); }
  }

  // OTA-048: SPA screen changes move keyboard/screen-reader focus to the
  // new screen instead of leaving it on a removed button (focus -> body).
  const mainRef = useRef<HTMLElement>(null);
  const firstScreen = useRef(true);
  useEffect(() => {
    if (firstScreen.current) { firstScreen.current = false; return; }
    mainRef.current?.focus({ preventScroll: true });
  }, [screen]);

  // OTA-048: price-change modal is a real alertdialog for keyboard
  // users — focus moves in on open, Tab cycles inside, Esc takes the
  // safe exit (back to choosing another flight), focus returns to the
  // element that opened it.
  const modalRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!priceChange) return;
    // Keep the opener captured in choosePackage; only fall back to the
    // current active element when nothing usable was captured.
    if (!modalReturnFocus.current || modalReturnFocus.current === document.body) {
      modalReturnFocus.current = document.activeElement as HTMLElement | null;
    }
    const modal = modalRef.current;
    modal?.querySelector<HTMLElement>("[data-modal-safe]")?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") { setPriceChange(null); return; }
      if (e.key !== "Tab" || !modal) return;
      const focusable = [...modal.querySelectorAll<HTMLElement>("button:not(:disabled)")];
      if (focusable.length === 0) return;
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      modalReturnFocus.current?.focus?.();
    };
  }, [priceChange]);

  // #170 slice 20 QA #191: màn thiếu mã đơn (order không có id) là
  // màn trạng thái như 404, không thuộc luồng đặt vé nên stepIdx=-1.
  const stepIdx = screen === "search" ? 0 : screen === "results" ? 1 : screen === "checkout" ? 2 : screen === "order" && orderId ? 3 : -1;
  const styleVars = { "--primary": config.primaryColor, "--accent": config.accentColor } as React.CSSProperties;
  // OTA-071: support/terms links render only for clean https URLs from
  // SystemConfig; anything else stays plain text (safeExternalUrl).
  const supportUrl = safeExternalUrl(config.supportContactUrl);
  const termsUrl = safeExternalUrl(config.termsUrl);
  const buildId = buildIdLabel(import.meta.env.VITE_BUILD_ID);

  return (
    <div className="app" style={styleVars}>
      <a className="skip-link" href="#noi-dung">Bỏ qua tới nội dung chính</a>
      {demoMode && <div className="demo-banner" role="note">Chế độ demo đang bật — dữ liệu giả lập, không đặt vé thật</div>}
      <header className="header">
        <div className="container header-inner">
          <button type="button" className="brand" onClick={handleLogoClick}>
            <span className="brand-mark" aria-hidden="true">✈</span>
            <span><strong>{config.brandName}</strong><small>{config.brandTagline}</small></span>
          </button>
          {supportUrl ? (
            <a className="support-label" href={supportUrl}
              target="_blank" rel="noopener noreferrer">{config.supportChannelLabel}</a>
          ) : (
            <span className="support-label">{config.supportChannelLabel}</span>
          )}
          <button type="button" className="btn ghost header-action" onClick={goLookup}>Tra cứu đơn</button>
          <button type="button" className="btn ghost header-action" onClick={goSupport}>Hỗ trợ nội bộ</button>
        </div>
      </header>
      <main className="container" id="noi-dung" ref={mainRef} tabIndex={-1}>
        {/* #170 slice 20: thanh bước chỉ thuộc luồng đặt vé; màn
            Tra cứu/Hỗ trợ/404 (stepIdx=-1) không hiện bước nào. */}
        {stepIdx >= 0 && (
          <ol className="steps" aria-label="Các bước đặt vé">
            {["Tìm chuyến", "Chuyến & gói", "Hành khách", "Giữ chỗ"].map((label, i) => (
              <li key={label} className={i === stepIdx ? "active" : i < stepIdx ? "done" : ""}
                aria-current={i === stepIdx ? "step" : undefined}>
                <span className="step-num">{i + 1}</span><span className="step-label">{label}</span>
              </li>
            ))}
          </ol>
        )}
        {sessionError && screen !== "order" && screen !== "lookup" && screen !== "support" && screen !== "not-found" && (
          <p className="alert warn" role="alert">{sessionError}{" "}
            <button type="button" className="btn ghost" disabled={sessionRetrying}
              onClick={() => void loadSession()}>
              {sessionRetrying ? "Đang thử kết nối lại…" : "Thử kết nối lại"}
            </button>
          </p>
        )}
        {screen === "not-found" && (
          <section className="card state-screen" role="alert">
            <span className="state-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" focusable="false">
                <circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /><path d="M8.5 8.5l5 5M13.5 8.5l-5 5" />
              </svg>
            </span>
            <h1>Không tìm thấy trang</h1>
            <p>Đường dẫn này không thuộc ứng dụng đặt vé. Kiểm tra lại
              đường dẫn, hoặc quay về tìm chuyến.</p>
            <button type="button" className="btn primary" onClick={resetToSearch}>Về tìm chuyến</button>
          </section>
        )}
        {screen === "lookup" && (
          <LookupScreen config={config} onNewBooking={resetToSearch} />
        )}
        {screen === "support" && (
          <SupportChunkBoundary onExit={resetToSearch}>
            <Suspense fallback={(
              <section className="card state-screen" role="status" aria-live="polite">
                <span className="state-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" focusable="false">
                    <path d="M4 13a8 8 0 0 1 16 0" />
                    <rect x="2" y="13" width="4" height="7" rx="2" />
                    <rect x="18" y="13" width="4" height="7" rx="2" />
                    <path d="M20 20a4 4 0 0 1-4 2h-3" />
                  </svg>
                </span>
                <p>Đang tải màn hình hỗ trợ nội bộ…</p>
              </section>
            )}>
              <SupportScreen onExit={resetToSearch} />
            </Suspense>
          </SupportChunkBoundary>
        )}
        {screen === "search" && (
          <SearchScreen config={config} origin={origin} destination={destination}
            setOrigin={setOrigin} setDestination={setDestination}
            departureDate={departureDate} setDepartureDate={setDepartureDate}
            tripType={tripType} setTripType={setTripType}
            returnDate={returnDate} setReturnDate={setReturnDate}
            counts={counts} setCounts={setCounts} scenario={scenario} setScenario={setScenario} demoMode={demoMode}
            cabinClass={cabinClass} setCabinClass={setCabinClass}
            directOnly={directOnly} setDirectOnly={setDirectOnly}
            searching={searching} error={searchError} onSearch={handleSearch} />
        )}
        {screen === "results" && result && (
          <ResultsScreen config={config} result={result} counts={counts}
            origin={origin} destination={destination} departureDate={departureDate}
            tripType={tripType} returnDate={returnDate}
            cabinClass={cabinClass} directOnly={directOnly}
            error={searchError} quoteBusy={quoteBusy}
            onBack={() => setScreen("search")} onChoose={choosePackage} />
        )}
        {screen === "checkout" && quote && selected && (
          <CheckoutScreen config={config} quote={quote} offer={selected.offer}
            pkg={quote.offer?.selectedPackage ?? selected.pkg}
            counts={counts} departureDate={departureDate}
            draft={checkoutDraft} onDraftChange={setCheckoutDraft}
            onBack={() => setScreen("results")} onHeld={goOrder} />
        )}
        {/* key: switching the hash to another order remounts OrderScreen,
            so the previous order's observed status can never pair with
            this order's HELD/PAID/TICKETED as a false funnel transition
            (OTA-070, QA #131). */}
        {screen === "order" && orderId && (
          <OrderScreen key={orderId} config={config} orderId={orderId} onNewBooking={resetToSearch} />
        )}
        {screen === "order" && !orderId && (
          <section className="card state-screen" role="alert">
            <span className="state-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" focusable="false">
                <path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a3 3 0 0 0 0 6v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a3 3 0 0 0 0-6Z" />
                <path d="M13 5v2M13 11v2M13 17v2" />
              </svg>
            </span>
            <h1>Thiếu mã đơn</h1>
            <p>Không tìm thấy mã đơn trong đường dẫn. Kiểm tra lại liên
              kết, hoặc tìm chuyến mới.</p>
            <button type="button" className="btn primary" onClick={resetToSearch}>Tìm chuyến mới</button>
          </section>
        )}
      </main>
      <footer className="container footer">
        {config.brandName}{demoMode ? " · Bản demo dữ liệu giả lập" : ""} ·{" "}
        {termsUrl ? (
          <a href={termsUrl} target="_blank" rel="noopener noreferrer">
            {`Điều khoản phiên bản ${config.termsVersion}`}</a>
        ) : (
          <>{`Điều khoản phiên bản ${config.termsVersion}`}</>
        )}
        {supportUrl && (
          <> · <a href={supportUrl} target="_blank" rel="noopener noreferrer">
            {config.supportChannelLabel}</a></>
        )}
        {buildId && <> · Bản dựng {buildId}</>}
      </footer>
      {/* #170 slice 2: bottom nav app shell (mobile only, CSS ẩn
          >640px). Ẩn ở checkout để không che CTA / rủ rời luồng
          giữa chừng, và khi modal đổi giá mở. Handler dùng lại
          resetToSearch/goLookup/goSupport, không đổi nghiệp vụ. */}
      {screen !== "checkout" && !priceChange && (
        <nav className="bottom-nav" aria-label="Điều hướng chính">
          <button type="button" onClick={resetToSearch}
            className={screen === "lookup" || screen === "support" || screen === "not-found" ? "" : "active"}
            aria-current={screen === "lookup" || screen === "support" || screen === "not-found" ? undefined : "page"}>
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M22 2 11 13" /><path d="M22 2 15 22l-4-9-9-4Z" />
            </svg>
            <span>Tìm vé</span>
          </button>
          <button type="button" onClick={goLookup}
            className={screen === "lookup" ? "active" : ""}
            aria-current={screen === "lookup" ? "page" : undefined}>
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a3 3 0 0 0 0 6v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a3 3 0 0 0 0-6Z" />
              <path d="M13 5v2M13 11v2M13 17v2" />
            </svg>
            <span>Tra cứu</span>
          </button>
          <button type="button" onClick={goSupport}
            className={screen === "support" ? "active" : ""}
            aria-current={screen === "support" ? "page" : undefined}>
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M4 13a8 8 0 0 1 16 0" />
              <rect x="2" y="13" width="4" height="7" rx="2" />
              <rect x="18" y="13" width="4" height="7" rx="2" />
              <path d="M20 20a4 4 0 0 1-4 2h-3" />
            </svg>
            <span>Hỗ trợ</span>
          </button>
        </nav>
      )}
      {priceChange && (
        <div className="modal-backdrop" role="presentation">
          <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="pc-title" aria-describedby="pc-desc" ref={modalRef}>
            <h2 id="pc-title">Giá vé đã thay đổi</h2>
            <p id="pc-desc">Hãng vừa cập nhật giá cho gói cước bạn chọn. Vui lòng xác nhận giá mới trước khi tiếp tục — chúng tôi không tự ý giữ chỗ theo giá khác.</p>
            <div className="price-change">
              <div><small>Giá trước</small><s>{formatVnd(priceChange.previousTotalPriceVnd ?? selected?.pkg.totalPriceVnd ?? 0)}</s></div>
              <span aria-hidden="true">→</span>
              <div><small>Giá mới (tổng cho {totalPassengers(counts)} khách)</small>
                <strong>{formatVnd(priceChange.totalPriceVnd)}</strong></div>
            </div>
            {/* OTA-RT-01: khứ hồi price change itemises both directions. */}
            {(priceChange.offer?.selectedPackage ?? selected?.pkg) && (
              <DirectionPriceList config={config}
                pkg={(priceChange.offer?.selectedPackage ?? selected?.pkg) as FarePackage}
                serviceFeeVnd={priceChange.serviceFeeVnd}
                totalPriceVnd={priceChange.totalPriceVnd} />
            )}
            {((priceChange.offer?.selectedPackage ?? selected?.pkg)?.directionPrices?.length ?? 0) < 2 &&
              serviceFeeNote(config.serviceFeeDisplay, priceChange.serviceFeeVnd) && (
              <p className="muted">{config.serviceFeeDisplay === "separate"
                ? `Trong đó phí dịch vụ: ${formatVnd(priceChange.serviceFeeVnd)}`
                : `Tổng đã gồm phí dịch vụ ${formatVnd(priceChange.serviceFeeVnd)}`}</p>
            )}
            <div className="modal-actions">
              <button type="button" className="btn ghost" data-modal-safe disabled={!!quoteBusy}
                onClick={() => setPriceChange(null)}>Quay lại chọn chuyến khác</button>
              <button type="button" className="btn primary" disabled={!!quoteBusy} onClick={acceptPriceChange}>
                {quoteBusy === "accept" ? "Đang xác nhận…" : "Đồng ý giá mới, tiếp tục"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------------- Tìm chuyến ---------------- */

function AirportPicker(props: { label: string; value: Airport; onChange: (a: Airport) => void }) {
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<Airport[]>(FALLBACK_AIRPORTS);
  const [open, setOpen] = useState(false);
  // OTA-048: combobox keyboard support — arrows move the active option,
  // Enter picks it, Esc closes without changing the selection.
  const [activeIdx, setActiveIdx] = useState(-1);
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const inputId = `airport-${uid}`;
  const listId = `airport-list-${uid}`;
  const timer = useRef<number | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const sheetSearchRef = useRef<HTMLInputElement>(null);
  // #170 slice 7: returning focus to the field after the mobile sheet
  // closes must not reopen it via onFocus.
  const suppressFocusOpen = useRef(false);

  function load(text: string) {
    void api.airports(text).then((list) => {
      // #170 slice 7 QA (#178): a typed query with no matches must clear
      // the stale list so the empty message shows; only an empty query
      // with an empty API reply keeps the fallback list.
      if (list.length || text.trim()) setOptions(list);
    }).catch(() => {
      const q = text.trim().toLowerCase();
      setOptions(FALLBACK_AIRPORTS.filter((a) =>
        !q || a.code.toLowerCase().includes(q) || a.city.toLowerCase().includes(q) || a.name.toLowerCase().includes(q)));
    });
  }
  function onInput(text: string) {
    setQuery(text); setOpen(true); setActiveIdx(-1);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => load(text), 250);
  }
  function close(returnFocus: boolean) {
    setOpen(false); setActiveIdx(-1);
    if (returnFocus) {
      suppressFocusOpen.current = true;
      inputRef.current?.focus({ preventScroll: true });
    }
  }
  function pick(a: Airport) {
    props.onChange(a);
    close(document.activeElement === sheetSearchRef.current);
  }
  // #170 slice 7: on mobile the open list is a bottom-sheet — lock the
  // background scroll and move focus to the sheet search field so typing
  // keeps filtering while the sheet covers the page field. Desktop keeps
  // the plain dropdown and focus stays in the field.
  useEffect(() => {
    if (!open || !window.matchMedia("(max-width: 767px)").matches) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    sheetSearchRef.current?.focus({ preventScroll: true });
    return () => { document.body.style.overflow = prevOverflow; };
  }, [open ]);
  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) { setOpen(true); load(query); return; }
      if (options.length === 0) return;
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setActiveIdx((i) => (i + delta + options.length) % options.length);
    } else if (e.key === "Enter" && open && activeIdx >= 0 && options[activeIdx]) {
      e.preventDefault();
      pick(options[activeIdx]);
    } else if (e.key === "Escape" && open) {
      e.preventDefault(); close(true);
    }
  }
  function onBlurWithin(e: React.FocusEvent) {
    // Focus moving inside the picker (field <-> sheet search/backdrop/
    // close) keeps it open; leaving the picker closes after a beat so a
    // tap on an option still registers.
    if (e.relatedTarget instanceof Node && rootRef.current?.contains(e.relatedTarget)) return;
    window.setTimeout(() => {
      if (!rootRef.current?.contains(document.activeElement)) close(false);
    }, 150);
  }

  return (
    <div className="field airport" ref={rootRef}>
      <label htmlFor={inputId}>{props.label}</label>
      <input
        id={inputId} ref={inputRef}
        role="combobox" aria-expanded={open && options.length > 0}
        aria-controls={listId} aria-autocomplete="list"
        aria-activedescendant={open && activeIdx >= 0 && options[activeIdx]
          ? `${listId}-${options[activeIdx].code}` : undefined}
        value={open ? query : `${props.value.city} (${props.value.code})`}
        placeholder="Nhập thành phố hoặc mã sân bay"
        onFocus={() => {
          if (suppressFocusOpen.current) { suppressFocusOpen.current = false; return; }
          setQuery(""); setOpen(true); setActiveIdx(-1); load("");
        }}
        onBlur={onBlurWithin}
        onClick={() => {
          // #170 slice 7: after Esc/backdrop/close the field keeps focus,
          // so a tap fires no focus event — reopen on click instead.
          if (!open) { setQuery(""); setOpen(true); setActiveIdx(-1); load(""); }
        }}
        onChange={(e) => onInput(e.target.value)}
        onKeyDown={onKeyDown}
        autoComplete="off"
      />
      <small className="muted">{props.value.name} · {props.value.code}</small>
      {open && (
        <>
          <button type="button" className="airport-backdrop" tabIndex={-1}
            aria-label={`Đóng chọn ${props.label.toLowerCase()}`}
            onClick={() => close(true)} />
          <div className="airport-sheet">
            <div className="airport-sheet-head">
              <strong>{props.label}</strong>
              <button type="button" className="airport-sheet-close"
                aria-label={`Đóng chọn ${props.label.toLowerCase()}`}
                onClick={() => close(true)}>✕</button>
            </div>
            <input
              className="airport-sheet-search" ref={sheetSearchRef}
              type="search" value={query}
              aria-label={`Tìm sân bay cho ${props.label.toLowerCase()}`}
              placeholder="Nhập thành phố hoặc mã sân bay"
              onChange={(e) => onInput(e.target.value)}
              onKeyDown={onKeyDown}
              onBlur={onBlurWithin}
              autoComplete="off"
            />
            {options.length > 0 ? (
              <ul className="dropdown" role="listbox" id={listId} aria-label={props.label}>
                {options.map((a, i) => (
                  <li key={a.code} role="option" id={`${listId}-${a.code}`}
                    aria-selected={i === activeIdx}>
                    <button type="button" tabIndex={-1}
                      className={i === activeIdx ? "dropdown-active" : undefined}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setActiveIdx(i)}
                      onClick={() => pick(a)}>
                      <strong>{a.city}</strong> <span className="code">{a.code}</span>
                      <small>{a.name}</small>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted airport-sheet-empty">Không tìm thấy sân bay phù hợp.</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Counter(props: {
  label: string; hint: string; value: number; min: number; max: number;
  disabled?: boolean; onChange: (v: number) => void;
}) {
  return (
    <div className="counter">
      <div><strong>{props.label}</strong><small>{props.hint}</small></div>
      <div className="counter-btns">
        <button type="button" aria-label={`Giảm ${props.label}`}
          disabled={props.disabled || props.value <= props.min}
          onClick={() => props.onChange(props.value - 1)}>−</button>
        <span aria-live="polite">{props.value}</span>
        <button type="button" aria-label={`Tăng ${props.label}`}
          disabled={props.disabled || props.value >= props.max}
          onClick={() => props.onChange(props.value + 1)}>+</button>
      </div>
    </div>
  );
}

/* #170 slice 9: chip chọn ngày nhanh dưới ô date (ô date gốc vẫn
   giữ cho chọn ngày tùy ý). Chip chỉ gọi lại handler đổi ngày hiện
   tại nên mọi luật cũ (min, đẩy ngày về) giữ nguyên. */
function DateQuickChips(p: {
  label: string; value: string;
  options: { label: string; date: string }[];
  onPick: (date: string) => void;
}) {
  return (
    <div className="date-quick" role="group" aria-label={p.label}>
      {p.options.map((o) => (
        <button key={o.label} type="button"
          className={p.value === o.date ? "date-chip active" : "date-chip"}
          aria-pressed={p.value === o.date}
          onClick={() => p.onPick(o.date)}>
          {`${o.label} · ${o.date.slice(8, 10)}/${o.date.slice(5, 7)}`}
        </button>
      ))}
    </div>
  );
}

function SearchScreen(p: {
  config: SystemConfig; origin: Airport; destination: Airport;
  setOrigin: (a: Airport) => void; setDestination: (a: Airport) => void;
  departureDate: string; setDepartureDate: (d: string) => void;
  tripType: TripType; setTripType: (t: TripType) => void;
  returnDate: string; setReturnDate: (d: string) => void;
  counts: PassengerCounts; setCounts: (c: PassengerCounts) => void;
  scenario: Scenario; setScenario: (s: Scenario) => void; demoMode: boolean;
  cabinClass: CabinClass; setCabinClass: (c: CabinClass) => void;
  directOnly: boolean; setDirectOnly: (v: boolean) => void;
  searching: boolean; error: string | null; onSearch: () => void;
}) {
  const enabled = p.config.passengerTypesEnabled;
  const total = totalPassengers(p.counts);
  // #170 slice 8: at <=767px passengers + cabin collapse into a
  // summary button opening a bottom-sheet (styles.css); desktop
  // keeps the inline fieldset + cabin select, so the sheet state
  // and scroll lock must never affect >=768px.
  const [paxOpen, setPaxOpen] = useState(false);
  const paxSummaryRef = useRef<HTMLButtonElement>(null);
  const paxCloseRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!paxOpen || !window.matchMedia("(max-width: 767px)").matches) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    paxCloseRef.current?.focus({ preventScroll: true });
    return () => { document.body.style.overflow = prevOverflow; };
  }, [paxOpen]);
  function closePax() {
    setPaxOpen(false);
    if (paxSummaryRef.current?.offsetParent !== null) {
      paxSummaryRef.current?.focus();
    }
  }
  // #170 slice 9: ô date và chip chọn nhanh dùng chung một handler.
  function changeDeparture(date: string) {
    p.setDepartureDate(date);
    // OTA-RT-01: departure moved past the return date ->
    // push the return date to the departure day (logic.ts).
    if (p.tripType === "RT")
      p.setReturnDate(adjustReturnDate(date, p.returnDate));
  }
  return (
    <section className="card hero" aria-busy={p.searching}>
      <h1>Tìm vé máy bay nội địa</h1>
      <p className="muted">{p.tripType === "RT" ? "Khứ hồi" : "Một chiều"} · giá hiển thị là tổng cho cả nhóm khách · giữ chỗ trước, thanh toán sau{p.demoMode ? " (demo)" : ""}.</p>
      {/* OTA-RT-01: trip type as a real radio group (keyboard/screen
          reader friendly); khứ hồi reveals the return-date field. */}
      <fieldset className="trip-type">
        <legend>Loại vé</legend>
        <div className="trip-type-options">
          {TRIP_TYPE_OPTIONS.map((o) => (
            <label key={o.id} className={p.tripType === o.id ? "scenario active" : "scenario"}>
              <input type="radio" name="trip-type" value={o.id}
                checked={p.tripType === o.id}
                onChange={() => p.setTripType(o.id)} />
              <strong>{o.label}</strong>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="route-grid">
        <AirportPicker label="Điểm đi" value={p.origin} onChange={p.setOrigin} />
        <button type="button" className="swap" aria-label="Đổi chiều đi và đến"
          onClick={() => { p.setOrigin(p.destination); p.setDestination(p.origin); }}>⇄</button>
        <AirportPicker label="Điểm đến" value={p.destination} onChange={p.setDestination} />
        <div className="field">
          <label htmlFor="dep-date">{p.tripType === "RT" ? "Ngày đi" : "Ngày bay"}</label>
          <input id="dep-date" type="date" min={dateInputValue(0)} value={p.departureDate}
            onChange={(e) => changeDeparture(e.target.value)} />
          <small className="muted">{formatDateVi(`${p.departureDate}T00:00:00`)}</small>
          <DateQuickChips label="Chọn nhanh ngày đi" value={p.departureDate}
            options={[
              { label: "Hôm nay", date: dateInputValue(0) },
              { label: "Ngày mai", date: dateInputValue(1) },
              { label: "+3 ngày", date: dateInputValue(3) },
              { label: "+7 ngày", date: dateInputValue(7) },
            ]}
            onPick={changeDeparture} />
        </div>
        {p.tripType === "RT" && (
          <div className="field">
            <label htmlFor="ret-date">Ngày về</label>
            <input id="ret-date" type="date" min={p.departureDate} value={p.returnDate}
              aria-describedby="ret-date-hint"
              onChange={(e) => p.setReturnDate(e.target.value)} />
            <small className="muted" id="ret-date-hint">
              {p.returnDate
                ? formatDateVi(`${p.returnDate}T00:00:00`)
                : "Vui lòng chọn ngày về (từ ngày đi trở đi)."}
            </small>
            <DateQuickChips label="Chọn nhanh ngày về" value={p.returnDate}
              options={[
                { label: "Cùng ngày đi", date: p.departureDate },
                { label: "+3 ngày", date: addDaysToDateInput(p.departureDate, 3) },
                { label: "+7 ngày", date: addDaysToDateInput(p.departureDate, 7) },
              ]}
              onPick={p.setReturnDate} />
          </div>
        )}
        <div className="field cabin-field">
          <label htmlFor="cabin">Hạng ghế</label>
          <select id="cabin" value={p.cabinClass}
            onChange={(e) => p.setCabinClass(e.target.value as CabinClass)}>
            {CABIN_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>{o.label}</option>
            ))}
          </select>
          {p.demoMode && <small className="muted">Bản demo dữ liệu giả hiện chỉ có hạng Phổ thông.</small>}
        </div>
        <label className="direct-only">
          <input type="checkbox" checked={p.directOnly}
            onChange={(e) => p.setDirectOnly(e.target.checked)} />
          <span>Chỉ bay thẳng (không quá cảnh)</span>
        </label>
      </div>
      {/* #170 slice 8: mobile summary button (hidden on desktop);
          the fieldset below becomes the bottom-sheet when open. */}
      <button type="button" className="pax-summary" ref={paxSummaryRef}
        aria-haspopup="dialog" aria-expanded={paxOpen}
        aria-controls="passenger-sheet" onClick={() => setPaxOpen(true)}>
        <span>
          <strong>{`${total} khách · ${cabinDisplayLabel(p.cabinClass)}`}</strong>
          <small>{`${p.counts.adults} người lớn${p.counts.children ? `, ${p.counts.children} trẻ em` : ""}${p.counts.infants ? `, ${p.counts.infants} em bé` : ""}`}</small>
        </span>
        <span aria-hidden="true">›</span>
      </button>
      {paxOpen && (
        <button type="button" className="pax-backdrop" aria-label="Đóng chọn hành khách"
          onClick={closePax} />
      )}
      <fieldset id="passenger-sheet"
        className={paxOpen ? "passengers pax-open" : "passengers"}
        onKeyDown={(e) => { if (e.key === "Escape" && paxOpen) closePax(); }}>
        <legend>{`Hành khách (${total} khách)`}</legend>
        <div className="pax-sheet-head">
          <strong>Hành khách &amp; hạng ghế</strong>
          <button type="button" className="pax-sheet-close" ref={paxCloseRef}
            aria-label="Đóng chọn hành khách" onClick={closePax}>✕</button>
        </div>
        <Counter label="Người lớn" hint="Từ 12 tuổi" value={p.counts.adults} min={1} max={9}
          onChange={(v) => p.setCounts({ ...p.counts, adults: v, infants: Math.min(p.counts.infants, v) })} />
        <Counter label="Trẻ em" hint="2 – dưới 12 tuổi" value={p.counts.children} min={0}
          max={Math.min(8, 9 - p.counts.adults - p.counts.infants)} disabled={!enabled.CHD}
          onChange={(v) => p.setCounts({ ...p.counts, children: v })} />
        <Counter label="Em bé" hint="Dưới 2 tuổi, ngồi cùng người lớn" value={p.counts.infants} min={0}
          max={Math.min(p.counts.adults, 9 - p.counts.adults - p.counts.children)} disabled={!enabled.INF}
          onChange={(v) => p.setCounts({ ...p.counts, infants: v })} />
        {(!enabled.CHD || !enabled.INF) && <p className="muted">Một số loại khách đang tạm đóng theo cấu hình hệ thống.</p>}
        {/* #170 slice 8: cabin as large radio rows inside the mobile
            sheet (same CABIN_OPTIONS/state as the desktop select,
            which is hidden at <=767px to avoid duplicate controls). */}
        <div className="pax-cabin" role="radiogroup" aria-label="Hạng ghế">
          <strong>Hạng ghế</strong>
          {CABIN_OPTIONS.map((o) => (
            <label key={o.id} className={p.cabinClass === o.id ? "pax-cabin-option active" : "pax-cabin-option"}>
              <input type="radio" name="cabin-sheet" value={o.id}
                checked={p.cabinClass === o.id}
                onChange={() => p.setCabinClass(o.id)} />
              <span>{o.label}</span>
            </label>
          ))}
          {p.demoMode && <small className="muted">Bản demo dữ liệu giả hiện chỉ có hạng Phổ thông.</small>}
        </div>
        <div className="pax-sheet-actions">
          <button type="button" className="btn primary" onClick={closePax}>
            {`Xong · ${total} khách · ${cabinDisplayLabel(p.cabinClass)}`}
          </button>
        </div>
      </fieldset>
      {p.demoMode && (
      <fieldset className="scenarios">
        <legend>Kịch bản demo (dành cho buổi trình diễn)</legend>
        <div className="scenario-grid">
          {SCENARIOS.map((s) => (
            <label key={s.id} className={p.scenario === s.id ? "scenario active" : "scenario"}>
              <input type="radio" name="scenario" value={s.id} checked={p.scenario === s.id}
                onChange={() => p.setScenario(s.id)} />
              <strong>{s.label}</strong><small>{s.hint}</small>
            </label>
          ))}
        </div>
      </fieldset>
      )}
      {p.error && (
        <p className="alert error" role="alert">{p.error}{" "}
          {/* OTA-008: searching is a safe read — explicit retry. */}
          <button type="button" className="btn ghost" disabled={p.searching}
            onClick={p.onSearch}>Thử tìm lại</button>
        </p>
      )}
      <button type="button" className="btn primary big" disabled={p.searching} onClick={p.onSearch}>
        {p.searching ? "Đang tìm chuyến…" : `Tìm chuyến ${p.origin.code} → ${p.destination.code}`}
      </button>
      {/* #170 slice 3: search thật có thể chờ ~10s — skeleton thẻ
          chuyến bay + trạng thái rõ thay màn hình đứng yên. Skeleton
          chỉ trang trí (aria-hidden), screen reader nghe role=status. */}
      {p.searching && (
        <div className="search-skeleton" role="status"
          aria-label={`Đang tìm chuyến ${p.origin.code} đến ${p.destination.code}, vui lòng chờ`}>
          <p className="muted">{`Đang tìm chuyến ${p.origin.code} → ${p.destination.code}…`}</p>
          <div aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <div className="skeleton-card" key={i}>
                <span className="skeleton-bar w40" />
                <span className="skeleton-bar w80" />
                <span className="skeleton-bar w60" />
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

/* ---------------- Kết quả ---------------- */

function LegSummary({ leg, label }: { leg: OfferLeg; label?: string }) {
  const offset = dayOffset(leg.departureAt, leg.arrivalAt);
  return (
    <div className="offer-head">
      <div className="airline">
        {label && <small className="leg-label">{label}</small>}
        <strong>{leg.airlineName}</strong>
        <small>{leg.flightNumber} · {formatDateVi(leg.departureAt)}</small>
      </div>
      <div className="times">
        <div><strong>{formatTime(leg.departureAt)}</strong><small>{leg.origin}</small></div>
        <div className="duration">
          <small>{formatDuration(leg.durationMinutes)}</small>
          <span className="line" aria-hidden="true" />
          <small className={leg.stops === 0 ? "stops direct" : "stops connecting"}>
            {leg.stops === 0 ? "Bay thẳng" : `${leg.stops} điểm dừng`}
          </small>
        </div>
        <div>
          <strong>{formatTime(leg.arrivalAt)}{offset > 0 && <sup> +{offset} ngày</sup>}</strong>
          <small>{leg.destination}</small>
          {/* OTA-022: when arrival falls on a later calendar day, spell the
              arrival date out — "+1 ngày" alone is easy to misread. */}
          {offset > 0 && <small>Ngày đến: {formatDateVi(leg.arrivalAt)}</small>}
        </div>
      </div>
    </div>
  );
}

/** OTA-RT-01: OW offers render exactly as before (single leg, no
 *  label); RT offers show the Chiều đi + Chiều về pair. */
function OfferSummary({ offer }: { offer: Offer }) {
  const legs = offerLegs(offer);
  if (!isRoundTripOffer(offer) || legs.length < 2)
    return <LegSummary leg={legs[0]} />;
  return (
    <div className="offer-legs">
      {legs.map((leg) => (
        <LegSummary key={leg.direction} leg={leg}
          label={`${directionLabel(leg.direction)} · ${leg.origin} → ${leg.destination}`} />
      ))}
    </div>
  );
}

/** OTA-RT-01: pure fare per direction + the service fee (charged once
 *  per passenger per order, BE rule) under a package/quote total.
 *  Every number is the BE's; the cross-check line only restates the
 *  arithmetic for display and flags a mismatch instead of hiding it. */
function DirectionPriceList(p: {
  config: SystemConfig; pkg: FarePackage;
  /** Quote/order fee+total when they supersede the package's. */
  serviceFeeVnd?: number; totalPriceVnd?: number;
}) {
  const summary = packagePriceSummary(p.pkg);
  if (summary.directionPrices.length < 2) return null;
  const fee = p.serviceFeeVnd ?? summary.serviceFeeVnd;
  const total = p.totalPriceVnd ?? summary.totalPriceVnd;
  return (
    <ul className="breakdown direction-prices">
      {summary.directionPrices.map((d) => (
        <li key={d.direction}>
          Tiền vé {directionLabel(d.direction).toLowerCase()}: {formatVnd(d.totalPriceVnd)}
        </li>
      ))}
      {serviceFeeNote(p.config.serviceFeeDisplay, fee) && (
        <li>Phí dịch vụ (tính 1 lần cho cả đơn khứ hồi): {formatVnd(fee)}</li>
      )}
      <li>Tổng cả hai chiều: <strong>{formatVnd(total)}</strong>
        {summary.displayCheckMatches === false && (
          <> (kiểm tra hiển thị: hai chiều + phí = {formatVnd(summary.displayCheckSumVnd as number)} — lấy tổng máy chủ báo làm chuẩn)</>
        )}
      </li>
    </ul>
  );
}

/* OTA-023 (TC-08): side-by-side comparison of one flight's fare packages —
 *  baggage, change/refund, fare before the service fee, fee, total.
 *  Prices come from the offer the API returned; the table never re-prices.
 *  OTA-RT-01: RT packages split the fare per direction in the table;
 *  the pair itself (reverse route, return after outbound arrival) is
 *  assembled and priced by the BE. */
function PackageComparisonTable(p: {
  config: SystemConfig;
  offer: Offer; total: number; quoteBusy: string | null;
  onChoose: (o: Offer, pkg: FarePackage) => void;
}) {
  const rows = comparePackages(p.offer);
  return (
    <div className="compare">
      <table className="compare-table">
        <caption>
          So sánh các gói cước của chuyến {p.offer.flightNumber} — giá là tổng cho {p.total} khách
        </caption>
        <thead>
          <tr>
            <th scope="col">Gói cước</th>
            {rows.map((r) => (
              <th key={r.packageId} scope="col">{r.name} <span className="code">Hạng {r.bookingClass}</span></th>
            ))}
          </tr>
        </thead>
        <tbody>
          {/* OTA-RT-01: RT packages itemise the pure fare per direction;
              the fee below is charged once for the whole order. */}
          {rows.some((r) => r.directionPrices.length >= 2) ? (
            (["outbound", "return"] as const).map((direction) => (
              <tr key={direction}>
                <th scope="row">Tiền vé {directionLabel(direction).toLowerCase()} (trước phí)</th>
                {rows.map((r) => {
                  const d = r.directionPrices.find((x) => x.direction === direction);
                  return <td key={r.packageId}>{d ? formatVnd(d.totalPriceVnd) : "—"}</td>;
                })}
              </tr>
            ))
          ) : (
            <tr>
              <th scope="row">Giá vé (trước phí)</th>
              {rows.map((r) => <td key={r.packageId}>{formatVnd(r.fareBeforeFeeVnd)}</td>)}
            </tr>
          )}
          {rows.some((r) => serviceFeeNote(p.config.serviceFeeDisplay, r.serviceFeeVnd)) && (
            <tr>
              <th scope="row">{p.config.serviceFeeDisplay === "separate"
                ? "Phí dịch vụ (trong tổng)" : "Phí dịch vụ (đã gồm trong tổng)"}</th>
              {rows.map((r) => <td key={r.packageId}>{formatVnd(r.serviceFeeVnd)}</td>)}
            </tr>
          )}
          <tr>
            <th scope="row">Tổng</th>
            {rows.map((r) => <td key={r.packageId}><strong>{formatVnd(r.totalPriceVnd)}</strong></td>)}
          </tr>
          <tr>
            <th scope="row">Hành lý ký gửi</th>
            {rows.map((r) => <td key={r.packageId}>{r.baggageKg > 0 ? `${r.baggageKg}kg` : "Không gồm"}</td>)}
          </tr>
          <tr>
            <th scope="row">Hành lý xách tay</th>
            {rows.map((r) => <td key={r.packageId}>{r.cabinBaggageKg}kg</td>)}
          </tr>
          <tr>
            <th scope="row">Đổi lịch</th>
            {rows.map((r) => <td key={r.packageId}>{r.changeable ? "Được" : "Không"}</td>)}
          </tr>
          <tr>
            <th scope="row">Hoàn vé</th>
            {rows.map((r) => <td key={r.packageId}>{r.refundable ? "Được" : "Không"}</td>)}
          </tr>
          <tr>
            <th scope="row">Chọn</th>
            {rows.map((r) => {
              const pkg = p.offer.farePackages.find((x) => x.packageId === r.packageId);
              return (
                <td key={r.packageId}>
                  {pkg && (
                    <button type="button" className="btn primary" disabled={!!p.quoteBusy}
                      onClick={() => p.onChoose(p.offer, pkg)}>
                      {p.quoteBusy === pkg.packageId ? "Đang tạo báo giá…" : "Chọn gói này"}
                    </button>
                  )}
                </td>
              );
            })}
          </tr>
        </tbody>
      </table>
      {isRoundTripOffer(p.offer) ? (
        <p className="muted">Giá khứ hồi gồm tiền vé hai chiều cộng phí dịch vụ tính
          1 lần cho cả đơn; tổng hiển thị là số máy chủ báo cho cả nhóm khách.</p>
      ) : (
        <p className="muted">Chuyến này là một chiều. Muốn đặt khứ hồi, quay lại màn
          tìm chuyến và chọn loại vé Khứ hồi kèm ngày về.</p>
      )}
    </div>
  );
}

function ResultsScreen(p: {
  config: SystemConfig; result: SearchResult; counts: PassengerCounts;
  origin: Airport; destination: Airport; departureDate: string;
  tripType: TripType; returnDate: string;
  cabinClass: CabinClass; directOnly: boolean;
  error: string | null; quoteBusy: string | null;
  onBack: () => void; onChoose: (o: Offer, pkg: FarePackage) => void;
}) {
  const airlines = useMemo(() => {
    const map = new Map<string, string>();
    p.result.offers.forEach((o) => map.set(o.airlineCode, o.airlineName));
    return [...map.entries()];
  }, [p.result]);
  const [airlineFilter, setAirlineFilter] = useState<Set<string>>(new Set());
  const [bucketFilter, setBucketFilter] = useState<Set<TimeBucket>>(new Set());
  // OTA-009: mobile filter drawer. The toggle only renders at
  // <=767px and the panel is always visible on desktop (styles.css),
  // so this state never changes desktop behaviour.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterToggleRef = useRef<HTMLButtonElement>(null);
  const filterCloseRef = useRef<HTMLButtonElement>(null);
  // #170 slice 6: at <=767px the open panel is a bottom-sheet
  // (styles.css) — lock background scroll and move focus to the
  // sheet's close button. Desktop keeps the always-visible panel,
  // so neither effect may run there.
  useEffect(() => {
    if (!filtersOpen || !window.matchMedia("(max-width: 767px)").matches) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    filterCloseRef.current?.focus({ preventScroll: true });
    return () => { document.body.style.overflow = prevOverflow; };
  }, [filtersOpen]);
  function closeFilters() {
    setFiltersOpen(false);
    if (filterToggleRef.current?.offsetParent !== null) {
      filterToggleRef.current?.focus();
    }
  }
  const [sort, setSort] = useState<SortMode>("price");
  // OTA-023: which offer's package-comparison table is open (one at a time).
  const [compareOfferId, setCompareOfferId] = useState<string | null>(null);
  const offers = filterAndSortOffers(p.result.offers, { airlines: airlineFilter, buckets: bucketFilter, sort });
  // OTA-069: render offers in batches (see visibleOffers) so a long
  // result list stays light on a small phone; changing the search,
  // filters or sort starts again from the first batch and closes any
  // open package comparison (its offer may no longer be visible).
  const [shownCount, setShownCount] = useState(OFFER_PAGE_SIZE);
  const countRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    setShownCount(OFFER_PAGE_SIZE);
    setCompareOfferId(null);
  }, [p.result, airlineFilter, bucketFilter, sort]);
  const page = visibleOffers(offers, shownCount);
  function showMore() {
    const next = nextShownCount(shownCount, offers.length);
    setShownCount(next);
    // The button unmounts once everything is shown; move keyboard
    // focus to the result count instead of dropping it to <body>.
    if (next >= offers.length) {
      requestAnimationFrame(() => countRef.current?.focus({ preventScroll: true }));
    }
  }
  const total = totalPassengers(p.counts);
  // OTA-022 (TC-04/TC-05): filtering/sorting runs only on the offers this
  // search already returned — no second request to the provider. The empty
  // state therefore has three distinct meanings; see resultsEmptyState.
  const activeFilterCount = airlineFilter.size + bucketFilter.size;
  const hasFilters = activeFilterCount > 0;
  const emptyState = resultsEmptyState(p.result.offers.length, offers.length);

  function toggle<T>(set: Set<T>, value: T, apply: (s: Set<T>) => void) {
    const next = new Set(set);
    if (next.has(value)) next.delete(value); else next.add(value);
    apply(next);
  }
  function clearFilters() {
    setAirlineFilter(new Set());
    setBucketFilter(new Set());
  }

  return (
    <section>
      <div className="card summary-bar">
        <div>
          <strong>{p.origin.city} ({p.origin.code}) {p.tripType === "RT" ? "⇄" : "→"} {p.destination.city} ({p.destination.code})</strong>
          <small>{p.tripType === "RT" ? "Khứ hồi · đi " : ""}{formatDateVi(`${p.departureDate}T00:00:00`)}
            {p.tripType === "RT" && p.returnDate
              ? ` · về ${formatDateVi(`${p.returnDate}T00:00:00`)}` : ""} · {total} khách
            ({p.counts.adults} người lớn{p.counts.children ? `, ${p.counts.children} trẻ em` : ""}
            {p.counts.infants ? `, ${p.counts.infants} em bé` : ""}) · {cabinDisplayLabel(p.cabinClass)}
            {p.directOnly ? " · Chỉ bay thẳng" : ""}</small>
        </div>
        <button type="button" className="btn ghost" onClick={p.onBack}>Sửa tìm kiếm</button>
      </div>
      <button type="button" className="btn ghost filter-toggle"
        ref={filterToggleRef}
        aria-expanded={filtersOpen} aria-controls="results-filters"
        onClick={() => setFiltersOpen(!filtersOpen)}>
        Bộ lọc{activeFilterCount > 0 ? ` (${activeFilterCount} đang bật)` : ""}
      </button>
      {/* #170 slice 5: app-like sort chips on mobile (<=640px,
          styles.css) — always visible above the list, horizontally
          scrollable, same `sort` state as the desktop select. */}
      <div className="sort-chips" role="group" aria-label="Sắp xếp chuyến bay">
        {SORT_OPTIONS.map((o) => (
          <button key={o.id} type="button" aria-pressed={sort === o.id}
            className={sort === o.id ? "chip sort-chip active" : "chip sort-chip"}
            onClick={() => setSort(o.id)}>{o.label}</button>
        ))}
      </div>
      {/* #170 slice 6: backdrop for the mobile filter bottom-sheet;
          rendered only while open, hidden entirely on desktop. */}
      {filtersOpen && (
        <button type="button" className="filter-backdrop"
          aria-label="Đóng bộ lọc" onClick={closeFilters} />
      )}
      <div id="results-filters"
        className={filtersOpen ? "card filters open" : "card filters"}
        onKeyDown={(e) => {
          // Esc inside the open sheet closes it and returns focus
          // to the toggle (only while the toggle is rendered).
          if (e.key === "Escape" && filtersOpen) closeFilters();
        }}>
        {/* Sheet header/actions: mobile-only (styles.css slice 6);
            desktop keeps the plain always-visible panel. */}
        <div className="filter-sheet-head">
          <strong>Bộ lọc</strong>
          <button type="button" className="filter-sheet-close"
            ref={filterCloseRef} aria-label="Đóng bộ lọc"
            onClick={closeFilters}>✕</button>
        </div>
        <div className="filter-group">
          <span>Hãng bay</span>
          {airlines.map(([code, name]) => (
            <button key={code} type="button" aria-pressed={airlineFilter.has(code)}
              className={airlineFilter.has(code) ? "chip active" : "chip"}
              onClick={() => toggle(airlineFilter, code, setAirlineFilter)}>{name}</button>
          ))}
        </div>
        <div className="filter-group">
          <span>Khung giờ bay</span>
          {TIME_BUCKETS.map((b) => (
            <button key={b.id} type="button" aria-pressed={bucketFilter.has(b.id)}
              className={bucketFilter.has(b.id) ? "chip active" : "chip"}
              onClick={() => toggle(bucketFilter, b.id, setBucketFilter)}>{b.label}</button>
          ))}
        </div>
        <div className="filter-group sort-group">
          <label htmlFor="sort">Sắp xếp</label>
          <select id="sort" value={sort} onChange={(e) => setSort(e.target.value as SortMode)}>
            {SORT_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>{o.label}</option>
            ))}
          </select>
          {hasFilters && (
            <button type="button" className="btn ghost clear-filters-inline" onClick={clearFilters}>Xóa bộ lọc</button>
          )}
        </div>
        <div className="filter-sheet-actions">
          <button type="button" className="btn ghost" disabled={!hasFilters}
            onClick={clearFilters}>Xóa bộ lọc</button>
          <button type="button" className="btn primary" onClick={closeFilters}>
            {`Xem ${offers.length} chuyến`}
          </button>
        </div>
      </div>
      <p className="muted" aria-live="polite" ref={countRef} tabIndex={-1}>
        {offers.length} chuyến phù hợp
        {hasFilters ? ` trên tổng ${p.result.offers.length} chuyến` : ""}
        {page.hiddenCount > 0 ? ` · đang hiện ${page.visible.length} chuyến đầu` : ""}
        {" · "}giá là tổng cho {total} khách
      </p>
      {p.error && (
        <p className="alert error" role="alert">{p.error}{" "}
          Hãy chọn gói/chuyến khác hoặc sửa tìm kiếm; nếu vẫn lỗi, liên hệ{" "}
          {p.config.supportChannelLabel}
          {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
          {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.
        </p>
      )}
      {emptyState === "no-offers" && (
        <div className="card empty-state"><p>Không có chuyến nào cho tuyến {p.origin.code} → {p.destination.code}
          {" "}vào ngày {formatDateVi(`${p.departureDate}T00:00:00`)} ({cabinDisplayLabel(p.cabinClass)}
          {p.directOnly ? ", chỉ bay thẳng" : ""}). Đây không phải lỗi hệ thống — nguồn vé
          không có chuyến phù hợp. Hãy thử ngày khác hoặc đổi hạng ghế; nút "Sửa tìm kiếm"
          ở trên giữ nguyên các tiêu chí bạn đã nhập.</p></div>
      )}
      {emptyState === "no-match" && (
        <div className="card empty-state"><p>Có {p.result.offers.length} chuyến cho tuyến này nhưng không
          chuyến nào khớp bộ lọc đã chọn (hãng bay / khung giờ). Hãy nới bộ lọc hoặc xóa
          hết bộ lọc để xem toàn bộ chuyến.</p>
          <button type="button" className="btn primary" onClick={clearFilters}>Xóa bộ lọc, xem tất cả</button>
        </div>
      )}
      {page.visible.map((offer) => (
        <article className="card offer" key={offer.offerId}>
          <OfferSummary offer={offer} />
          {/* OTA-023: compare this flight's fare packages side by side
              (baggage, change/refund, fare before fee, fee, total). */}
          {offer.farePackages.length > 1 && (
            <button type="button" className="btn ghost compare-toggle"
              aria-expanded={compareOfferId === offer.offerId}
              onClick={() => setCompareOfferId(compareOfferId === offer.offerId ? null : offer.offerId)}>
              {compareOfferId === offer.offerId
                ? "Ẩn so sánh gói"
                : `So sánh ${offer.farePackages.length} gói cước`}
            </button>
          )}
          {compareOfferId === offer.offerId && (
            <PackageComparisonTable config={p.config} offer={offer} total={total}
              quoteBusy={p.quoteBusy} onChoose={p.onChoose} />
          )}
          <div className="packages">
            {offer.farePackages.map((pkg) => (
              <div className="package" key={pkg.packageId}>
                <div className="package-info">
                  <strong>{pkg.name}</strong> <span className="code">Hạng {pkg.bookingClass}</span>
                  <ul className="package-conditions">
                    <li>Xách tay {pkg.cabinBaggageKg}kg · Ký gửi {pkg.baggageKg > 0 ? `${pkg.baggageKg}kg` : "không gồm"}</li>
                    <li>{pkg.conditions.refundable ? "Hoàn vé được" : "Không hoàn vé"} · {pkg.conditions.changeable ? "Đổi lịch được" : "Không đổi lịch"}</li>
                    {pkg.conditions.description && <li className="muted">{pkg.conditions.description}</li>}
                  </ul>
                  {pkg.priceBreakdown?.length > 0 && (
                    <ul className="breakdown">
                      {pkg.priceBreakdown.map((line) => (
                        <li key={line.passengerType}>
                          {PASSENGER_LABEL[line.passengerType] ?? line.passengerType} × {line.count}: {formatVnd(line.totalVnd)}
                        </li>
                      ))}
                      {/* OTA-RT-01: RT fee line lives in DirectionPriceList
                          (charged once); OW keeps the original line. */}
                      {(pkg.directionPrices?.length ?? 0) < 2 &&
                        serviceFeeNote(p.config.serviceFeeDisplay, pkg.serviceFeeVnd) && (
                        <li>{p.config.serviceFeeDisplay === "separate"
                          ? `Trong đó phí dịch vụ: ${formatVnd(pkg.serviceFeeVnd)}`
                          : `Tổng đã gồm phí dịch vụ ${formatVnd(pkg.serviceFeeVnd)}`}</li>
                      )}
                    </ul>
                  )}
                  <DirectionPriceList config={p.config} pkg={pkg} />
                </div>
                <div className="package-price">
                  <strong>{formatVnd(pkg.totalPriceVnd)}</strong>
                  <small>tổng cho {total} khách</small>
                  <button type="button" className="btn primary" disabled={!!p.quoteBusy}
                    onClick={() => p.onChoose(offer, pkg)}>
                    {p.quoteBusy === pkg.packageId ? "Đang tạo báo giá…" : "Chọn gói này"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </article>
      ))}
      {page.hiddenCount > 0 && (
        <button type="button" className="btn ghost show-more" onClick={showMore}>
          Xem thêm {page.nextCount} chuyến (còn {page.hiddenCount} chuyến chưa hiện)
        </button>
      )}
    </section>
  );
}

/* ---------------- Hành khách / giữ chỗ ---------------- */

interface CheckoutDraft {
  passengers: PassengerInput[];
  contact: { name: string; email: string; phone: string };
  namesConfirmed: boolean;
  /** OTA-034: quoteVersionKey the consent tick was given for; a changed
   *  quote makes it stale and the tick must be given again. */
  acceptedForQuote: string | null;
}
const FIELD_ID: Record<string, string> = {
  "contact.name": "c-name", "contact.email": "c-email", "contact.phone": "c-phone",
  namesConfirmed: "names-confirmed", acceptedTerms: "terms-accepted",
};
function fieldId(key: string): string {
  const m = /^p(\d+)\.(lastName|firstName|dateOfBirth|associatedAdult)$/.exec(key);
  if (m) return ({ lastName: `ln-${m[1]}`, firstName: `fn-${m[1]}`,
    dateOfBirth: `dob-${m[1]}`, associatedAdult: `assoc-${m[1]}` } as Record<string, string>)[m[2]];
  return FIELD_ID[key] ?? key;
}
function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return <p className="field-error" id={id} role="alert">{message}</p>;
}

function CheckoutScreen(p: {
  config: SystemConfig; quote: Quote; offer: Offer; pkg: FarePackage;
  counts: PassengerCounts; departureDate: string;
  draft: CheckoutDraft | null; onDraftChange: (d: CheckoutDraft) => void;
  onBack: () => void; onHeld: (orderId: string) => void;
}) {
  const types = useMemo(() => passengerTypeList(p.counts), [p.counts]);
  // OTA-033: restore the draft when the passenger mix is unchanged;
  // a different mix starts fresh rather than misaligning people.
  const restored = p.draft && p.draft.passengers.length === types.length &&
    p.draft.passengers.every((x, i) => x.type === types[i]) ? p.draft : null;
  const [passengers, setPassengers] = useState<PassengerInput[]>(
    () => restored?.passengers ?? types.map((type) => ({
      type, firstName: "", lastName: "", dateOfBirth: "",
      associatedAdultIndex: type === "INF" ? null : undefined,
    })));
  const [contact, setContact] = useState(restored?.contact ?? { name: "", email: "", phone: "" });
  const [namesConfirmed, setNamesConfirmed] = useState(restored?.namesConfirmed ?? false);
  // OTA-034: consent is bound to the exact quote version reviewed. A
  // draft tick from an earlier quote (back -> pick another package, or an
  // accepted price change) is dropped, never silently carried over.
  const currentQuoteKey = quoteVersionKey(p.quote, p.config.termsVersion);
  const [acceptedForQuote, setAcceptedForQuote] = useState<string | null>(
    restored?.acceptedForQuote === currentQuoteKey ? restored.acceptedForQuote : null);
  const [phase, setPhase] = useState<"form" | "review">("form");
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (phase !== "review") return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [phase]);
  const consentValid = reviewConsentValid(acceptedForQuote, p.quote, p.config.termsVersion, nowMs);
  // OTA-071: kill-switch cờ mở bán — hold=false khóa nút giữ chỗ và
  // chặn hold() trước mọi lời gọi API tạo đơn.
  const holdSales = holdGate(p.config);
  const checkoutSupportUrl = safeExternalUrl(p.config.supportContactUrl);
  const checkoutTermsUrl = safeExternalUrl(p.config.termsUrl);
  const quoteExpired = new Date(p.quote.expiresAt).getTime() <= nowMs;
  const consentStale = acceptedForQuote !== null && acceptedForQuote !== currentQuoteKey;
  const [errors, setErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const orderKey = useRef(newIdempotencyKey());
  const bookKey = useRef(newIdempotencyKey());
  const createdOrderId = useRef<string | null>(null);
  const { onDraftChange } = p;
  useEffect(() => {
    onDraftChange({ passengers, contact, namesConfirmed, acceptedForQuote });
  }, [passengers, contact, namesConfirmed, acceptedForQuote, onDraftChange]);

  function clearError(key: string) {
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev }; delete next[key]; return next;
    });
  }
  function setPassenger(i: number, patch: Partial<PassengerInput>) {
    setPassengers((prev) => prev.map((x, idx) => (idx === i ? { ...x, ...patch } : x)));
    Object.keys(patch).forEach((k) =>
      clearError(`p${i}.${k === "associatedAdultIndex" ? "associatedAdult" : k}`));
    // Editing a name invalidates the earlier display-name confirmation.
    if (patch.firstName !== undefined || patch.lastName !== undefined) setNamesConfirmed(false);
  }
  function validateForm(): boolean {
    // OTA-033 (TC-13): age is judged at the selected leg's departure
    // date, errors point at the exact field and focus the first one.
    // OTA-034: consent is collected on the review screen, not here.
    const errs = validatePassengerForm({
      passengers, contact,
      departureDate: p.offer.departureAt.slice(0, 10),
      namesConfirmed, today: dateInputValue(0),
    });
    setErrors(errs); setSubmitError(null);
    if (Object.keys(errs).length) {
      const first = firstErrorField(errs, passengers.length);
      if (first) document.getElementById(fieldId(first))?.focus();
      return false;
    }
    return true;
  }
  function goReview() {
    if (!validateForm()) return;
    setNowMs(Date.now());
    setPhase("review"); window.scrollTo({ top: 0 });
  }
  async function hold() {
    if (submitting) return;
    // OTA-071: chưa mở bán giữ chỗ (featureFlags.hold=false) thì không
    // tạo đơn, không gọi API — kể cả khi nút bị kích hoạt bằng cách khác.
    if (!holdSales.enabled) {
      setSubmitError(holdSales.message);
      return;
    }
    // OTA-034 acceptance: never create the order unless the consent on
    // record matches the current quote version and the quote is live.
    if (!reviewConsentValid(acceptedForQuote, p.quote, p.config.termsVersion)) {
      setSubmitError(quoteExpired
        ? "Báo giá đã hết hạn giữ giá. Vui lòng quay lại chọn chuyến để nhận báo giá mới."
        : "Báo giá đã thay đổi kể từ lần xác nhận trước. Vui lòng rà soát lại và tick đồng ý cho báo giá hiện tại.");
      return;
    }
    if (!validateForm()) { setPhase("form"); return; }
    setSubmitting(true);
    try {
      let orderId = createdOrderId.current;
      if (!orderId) {
        const order = await api.createOrder({
          quoteId: p.quote.quoteId,
          // OTA-019: send back the total shown on this screen so the
          // server can block the order if the price moved meanwhile.
          expectedTotalPriceVnd: p.quote.totalPriceVnd,
          passengers: passengers.map((x) => ({
            ...x, firstName: x.firstName.trim(), lastName: x.lastName.trim(),
            associatedAdultIndex: x.type === "INF" ? x.associatedAdultIndex ?? null : null,
          })),
          contact: { name: contact.name.trim(), email: contact.email.trim(), phone: contact.phone.trim() },
          acceptedTerms: true,
        }, orderKey.current);
        orderId = order.orderId;
        createdOrderId.current = orderId;
      }
      try { await api.bookOrder(orderId, bookKey.current); }
      catch { /* mất phản hồi khi book: sang màn đơn theo dõi trạng thái, không gửi lại */ }
      // OTA-070: hold_created itself is emitted by the order screen
      // when HELD is actually observed; this flag only lets that
      // first observation count (a reload never sets it).
      funnelAnalytics.markHoldSubmitted();
      p.onHeld(orderId);
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : "Không tạo được đơn giữ chỗ. Vui lòng thử lại.");
      setSubmitting(false);
    }
  }

  const adultIndexes = passengers.map((x, i) => (x.type === "ADT" ? i : -1)).filter((i) => i >= 0);
  const typeCounters: Record<PassengerType, number> = { ADT: 0, CHD: 0, INF: 0 };
  const labelOf = (i: number) => {
    const counters: Record<PassengerType, number> = { ADT: 0, CHD: 0, INF: 0 };
    for (let j = 0; j <= i; j++) counters[passengers[j].type] += 1;
    const x = passengers[i];
    const name = displayName(x.lastName, x.firstName);
    return `${PASSENGER_LABEL[x.type]} ${counters[x.type]}${name ? ` — ${name}` : ""}`;
  };

  // OTA-034: final review — per-passenger totals, package conditions,
  // flight/quote times and the consent tick bound to this quote version.
  const summaryCard = (
      <aside className="card summary-card">
        <h2>Tóm tắt chuyến bay</h2>
        <OfferSummary offer={p.offer} />
        <p className="summary-package"><strong>Gói {p.pkg.name}</strong> · Hạng {p.pkg.bookingClass}<br />
          Xách tay {p.pkg.cabinBaggageKg}kg · Ký gửi {p.pkg.baggageKg > 0 ? `${p.pkg.baggageKg}kg` : "không gồm"}<br />
          {p.pkg.conditions.refundable ? "Hoàn vé được" : "Không hoàn vé"} · {p.pkg.conditions.changeable ? "Đổi lịch được" : "Không đổi lịch"}
          {p.pkg.conditions.description && <><br /><span className="muted">{p.pkg.conditions.description}</span></>}
        </p>
        {p.pkg.priceBreakdown?.length > 0 && (
          <ul className="breakdown">
            {p.pkg.priceBreakdown.map((line) => (
              <li key={line.passengerType}>
                {PASSENGER_LABEL[line.passengerType] ?? line.passengerType} × {line.count}: {formatVnd(line.totalVnd)}
              </li>
            ))}
          </ul>
        )}
        {/* OTA-RT-01: per-direction fares; fee/total from the quote. */}
        <DirectionPriceList config={p.config} pkg={p.pkg}
          serviceFeeVnd={p.quote.serviceFeeVnd} totalPriceVnd={p.quote.totalPriceVnd} />
        {(p.pkg.directionPrices?.length ?? 0) < 2 &&
          serviceFeeNote(p.config.serviceFeeDisplay, p.quote.serviceFeeVnd) && (
          <p className="fee-line">{p.config.serviceFeeDisplay === "separate"
            ? `Trong đó phí dịch vụ: ${formatVnd(p.quote.serviceFeeVnd)}`
            : `Tổng đã gồm phí dịch vụ ${formatVnd(p.quote.serviceFeeVnd)}`}</p>
        )}
        <p className="total-line">
          <span>Tổng cho {totalPassengers(p.counts)} khách</span>
          <strong>{formatVnd(p.quote.totalPriceVnd)}</strong>
        </p>
        <p className="muted">Hạn giữ giá của báo giá: {formatDateTimeVi(p.quote.expiresAt)}.
          Đây chưa phải hạn giữ chỗ/thanh toán — hạn đó chỉ có sau khi hãng xác nhận giữ chỗ.</p>
        {!holdSales.enabled && (
          <p className="alert warn" role="status">
            {holdSales.message}
            {checkoutSupportUrl && (
              <> <a href={checkoutSupportUrl} target="_blank"
                rel="noopener noreferrer">Liên hệ hỗ trợ</a></>
            )}
          </p>
        )}
        {phase === "form" ? (
          <>
            <p className="muted">Bước tiếp theo là màn rà soát cuối: kiểm tra tổng theo từng khách,
              điều kiện gói và tick đồng ý trước khi tạo đơn giữ chỗ.</p>
            <button type="button" className="btn primary big" disabled={submitting} onClick={goReview}>
              Rà soát trước khi giữ chỗ
            </button>
            <button type="button" className="btn ghost" disabled={submitting} onClick={p.onBack}>
              Quay lại chọn chuyến
            </button>
          </>
        ) : (
          <>
            {consentStale && (
              <p className="alert warn" role="alert">Báo giá đã thay đổi kể từ lần xác nhận trước —
                xác nhận cũ không còn hiệu lực. Vui lòng rà soát lại và tick đồng ý cho báo giá hiện tại.</p>
            )}
            {quoteExpired && (
              <p className="alert error" role="alert">Báo giá đã hết hạn giữ giá lúc {formatDateTimeVi(p.quote.expiresAt)}.
                Vui lòng quay lại chọn chuyến để nhận báo giá mới.</p>
            )}
            <label className="terms">
              <input id="terms-accepted" type="checkbox" disabled={quoteExpired}
                checked={acceptedForQuote === currentQuoteKey}
                onChange={(e) => setAcceptedForQuote(e.target.checked ? currentQuoteKey : null)} />
              <span>Tôi đã đọc và chấp thuận điều khoản đặt vé {`(phiên bản ${p.config.termsVersion}) cùng`} điều kiện của gói cước đã chọn,
                với tổng {formatVnd(p.quote.totalPriceVnd)} cho {totalPassengers(p.counts)} khách như rà soát ở trên.
                Đây là bản demo dữ liệu giả lập, không phát sinh đặt vé thật.</span>
            </label>
            {checkoutTermsUrl && (
              <p className="muted">
                <a href={checkoutTermsUrl} target="_blank" rel="noopener noreferrer">
                  {`Đọc điều khoản đặt vé (phiên bản ${p.config.termsVersion})`}</a>
              </p>
            )}
            {submitError && (
              <p className="alert error" role="alert">{submitError}{" "}
                Nếu lỗi lặp lại, liên hệ {p.config.supportChannelLabel}
                {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.</p>
            )}
            <p className="muted">{CHECKOUT_HOLD_NOTICE}</p>
            <button type="button" className="btn primary big"
              disabled={submitting || !consentValid || !holdSales.enabled} onClick={hold}>
              {submitting ? "Đang gửi yêu cầu giữ chỗ…"
                : holdSales.enabled ? "Giữ chỗ ngay" : "Chưa mở bán giữ chỗ"}
            </button>
            {!consentValid && !quoteExpired && holdSales.enabled && (
              <p className="muted">Tick đồng ý ở trên để bật nút giữ chỗ.</p>
            )}
            <button type="button" className="btn ghost" disabled={submitting}
              onClick={() => setPhase("form")}>
              Quay lại sửa thông tin
            </button>
            <button type="button" className="btn ghost" disabled={submitting} onClick={p.onBack}>
              Quay lại chọn chuyến
            </button>
          </>
        )}
      </aside>
  );
  // #170 slice 4: thanh tổng tiền + CTA sticky đáy màn hình ở mobile
  // (CSS chỉ hiện <=640px). Dùng lại đúng handler/disabled của CTA
  // trong thẻ tóm tắt — không đường tắt bỏ qua tick đồng ý/khóa bán.
  const stickyBar = (
    <div className="checkout-sticky">
      <div className="checkout-sticky-total">
        <small>{`Tổng cho ${totalPassengers(p.counts)} khách`}</small>
        <strong>{formatVnd(p.quote.totalPriceVnd)}</strong>
      </div>
      {phase === "form" ? (
        <button type="button" className="btn primary" disabled={submitting} onClick={goReview}>
          Rà soát trước khi giữ chỗ
        </button>
      ) : (
        <button type="button" className="btn primary"
          disabled={submitting || !consentValid || !holdSales.enabled} onClick={hold}>
          {submitting ? "Đang gửi yêu cầu giữ chỗ…"
            : holdSales.enabled ? "Giữ chỗ ngay" : "Chưa mở bán giữ chỗ"}
        </button>
      )}
    </div>
  );
  if (phase === "review") {
    const rows = passengerReviewRows(passengers, p.pkg);
    const remainSec = Math.max(0, Math.floor((new Date(p.quote.expiresAt).getTime() - nowMs) / 1000));
    return (
      <>
      <section className="checkout-grid">
        <div className="card review-card">
          <h2>Rà soát cuối trước khi giữ chỗ</h2>
          <p className="muted">Kiểm tra kỹ chuyến bay, hành khách và tổng tiền. Đơn chỉ được tạo
            khi bạn tick đồng ý cho đúng báo giá này; nếu báo giá thay đổi, xác nhận cũ mất hiệu lực.</p>
          <OfferSummary offer={p.offer} />
          {/* OTA-RT-01: review spells out both legs of a khứ hồi. */}
          {offerLegs(p.offer).map((leg) => (
            <p key={leg.direction}>
              {isRoundTripOffer(p.offer) && <><strong>{directionLabel(leg.direction)}</strong> · </>}
              Khởi hành: <strong>{formatDateTimeVi(leg.departureAt)}</strong> ({leg.origin}) ·
              Đến: <strong>{formatDateTimeVi(leg.arrivalAt)}</strong> ({leg.destination}) ·
              Thời lượng {formatDuration(leg.durationMinutes)} ·
              {leg.stops === 0 ? " Bay thẳng" : ` ${leg.stops} điểm dừng`}
            </p>
          ))}
          <p><strong>Gói {p.pkg.name}</strong> · Hạng {p.pkg.bookingClass} ·
            Xách tay {p.pkg.cabinBaggageKg}kg · Ký gửi {p.pkg.baggageKg > 0 ? `${p.pkg.baggageKg}kg` : "không gồm"} ·
            {p.pkg.conditions.refundable ? " Hoàn vé được" : " Không hoàn vé"} ·
            {p.pkg.conditions.changeable ? " Đổi lịch được" : " Không đổi lịch"}
            {p.pkg.conditions.description && <><br /><span className="muted">{p.pkg.conditions.description}</span></>}
          </p>
          <div className="compare">
            <table className="compare-table price-table">
              <caption>Tổng theo từng hành khách (giá vé trước phí dịch vụ)</caption>
              <thead><tr><th scope="col">Hành khách</th><th scope="col">Loại</th><th scope="col">Giá vé</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.index}>
                    <th scope="row">{labelOf(r.index)}
                      {passengers[r.index].type === "INF" &&
                        passengers[r.index].associatedAdultIndex !== null &&
                        passengers[r.index].associatedAdultIndex !== undefined &&
                        <small> · đi cùng {labelOf(passengers[r.index].associatedAdultIndex as number)}</small>}
                    </th>
                    <td>{PASSENGER_LABEL[r.type]}</td>
                    <td>{r.fareVnd === null ? "—" : formatVnd(r.fareVnd)}</td>
                  </tr>
                ))}
                {(p.pkg.directionPrices?.length ?? 0) >= 2 &&
                  packagePriceSummary(p.pkg).directionPrices.map((d) => (
                    <tr key={d.direction}>
                      <th scope="row">Tiền vé {directionLabel(d.direction).toLowerCase()}</th>
                      <td /><td>{formatVnd(d.totalPriceVnd)}</td>
                    </tr>
                  ))}
                {serviceFeeNote(p.config.serviceFeeDisplay, p.quote.serviceFeeVnd) && (
                  <tr><th scope="row">{(p.pkg.directionPrices?.length ?? 0) >= 2
                    ? "Phí dịch vụ (tính 1 lần cho cả đơn)"
                    : p.config.serviceFeeDisplay === "separate"
                    ? "Phí dịch vụ" : "Phí dịch vụ (đã gồm trong tổng)"}</th>
                    <td /><td>{formatVnd(p.quote.serviceFeeVnd)}</td></tr>
                )}
                <tr><th scope="row">Tổng cho {totalPassengers(p.counts)} khách</th><td />
                  <td><strong>{formatVnd(p.quote.totalPriceVnd)}</strong></td></tr>
              </tbody>
            </table>
          </div>
          <p>Liên hệ nhận thông tin đơn: <strong>{contact.name.trim()}</strong> · {contact.email.trim()} · {contact.phone.trim()}</p>
          {/* OTA-048 QA: per-second countdown stays out of live regions. */}
          <p className="muted">Hạn giữ giá của báo giá: {formatDateTimeVi(p.quote.expiresAt)}
            {quoteExpired ? " (đã hết hạn)" :
              ` (còn ${Math.floor(remainSec / 60)} phút ${String(remainSec % 60).padStart(2, "0")} giây)`}.
            {`Điều khoản phiên bản ${p.config.termsVersion}.`}
            Hạn giữ giá này chưa phải hạn giữ chỗ/thanh toán.</p>
        </div>
        {summaryCard}
      </section>
      {stickyBar}
      </>
    );
  }
  return (
    <>
    <section className="checkout-grid">
      <div>
        <div className="card checkout-form-card">
          <h2>Thông tin hành khách</h2>
          <p className="muted">Nhập họ tên đúng như giấy tờ tùy thân (không dấu nếu giấy tờ ghi không dấu).
            Tuổi được kiểm tra tại ngày bay {formatDateVi(`${p.offer.departureAt.slice(0, 10)}T00:00:00`)}.</p>
          {submitError && <p className="alert error" role="alert">{submitError}</p>}
          {passengers.map((x, i) => {
            typeCounters[x.type] += 1;
            const shown = displayName(x.lastName, x.firstName);
            return (
              <fieldset key={i} className="passenger-form">
                <legend>Hành khách {i + 1} — {PASSENGER_LABEL[x.type]} {typeCounters[x.type]}</legend>
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor={`ln-${i}`}>Họ</label>
                    <input id={`ln-${i}`} value={x.lastName} autoComplete="family-name"
                      autoCapitalize="characters" spellCheck={false} enterKeyHint="next"
                      aria-invalid={!!errors[`p${i}.lastName`]}
                      aria-describedby={errors[`p${i}.lastName`] ? `err-p${i}-lastName` : undefined}
                      onChange={(e) => setPassenger(i, { lastName: e.target.value })} placeholder="Ví dụ: NGUYEN" />
                    <FieldError id={`err-p${i}-lastName`} message={errors[`p${i}.lastName`]} />
                  </div>
                  <div className="field">
                    <label htmlFor={`fn-${i}`}>Tên đệm và tên</label>
                    <input id={`fn-${i}`} value={x.firstName} autoComplete="given-name"
                      autoCapitalize="characters" spellCheck={false} enterKeyHint="next"
                      aria-invalid={!!errors[`p${i}.firstName`]}
                      aria-describedby={errors[`p${i}.firstName`] ? `err-p${i}-firstName` : undefined}
                      onChange={(e) => setPassenger(i, { firstName: e.target.value })} placeholder="Ví dụ: VAN A" />
                    <FieldError id={`err-p${i}-firstName`} message={errors[`p${i}.firstName`]} />
                  </div>
                  <div className="field">
                    <label htmlFor={`dob-${i}`}>Ngày sinh</label>
                    <input id={`dob-${i}`} type="date" max={dateInputValue(-1)} value={x.dateOfBirth} enterKeyHint="next"
                      aria-invalid={!!errors[`p${i}.dateOfBirth`]}
                      aria-describedby={errors[`p${i}.dateOfBirth`] ? `err-p${i}-dateOfBirth` : undefined}
                      onChange={(e) => setPassenger(i, { dateOfBirth: e.target.value })} />
                    <FieldError id={`err-p${i}-dateOfBirth`} message={errors[`p${i}.dateOfBirth`]} />
                  </div>
                  {x.type === "INF" && (
                    <div className="field">
                      <label htmlFor={`assoc-${i}`}>Người lớn đi cùng em bé</label>
                      <select id={`assoc-${i}`}
                        value={x.associatedAdultIndex === null || x.associatedAdultIndex === undefined
                          ? "" : String(x.associatedAdultIndex)}
                        aria-invalid={!!errors[`p${i}.associatedAdult`]}
                        aria-describedby={errors[`p${i}.associatedAdult`] ? `err-p${i}-associatedAdult` : undefined}
                        onChange={(e) => setPassenger(i, {
                          associatedAdultIndex: e.target.value === "" ? null : Number(e.target.value),
                        })}>
                        <option value="">— Chọn người lớn —</option>
                        {adultIndexes.map((a) => (
                          <option key={a} value={a}>{labelOf(a)}</option>
                        ))}
                      </select>
                      <FieldError id={`err-p${i}-associatedAdult`} message={errors[`p${i}.associatedAdult`]} />
                    </div>
                  )}
                </div>
                {shown && <p className="muted">Tên hiển thị trên đơn: <strong>{shown}</strong></p>}
              </fieldset>
            );
          })}
          <label className="terms">
            <input id="names-confirmed" type="checkbox" checked={namesConfirmed}
              aria-invalid={!!errors.namesConfirmed}
              aria-describedby={errors.namesConfirmed ? "err-namesConfirmed" : undefined}
              onChange={(e) => { setNamesConfirmed(e.target.checked); clearError("namesConfirmed"); }} />
            <span>Tôi xác nhận tên hiển thị của từng hành khách ở trên là đúng như giấy tờ tùy thân.</span>
          </label>
          <FieldError id="err-namesConfirmed" message={errors.namesConfirmed} />
        </div>
        <div className="card checkout-form-card">
          <h2>Thông tin liên hệ</h2>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="c-name">Họ tên người liên hệ</label>
              <input id="c-name" value={contact.name} autoComplete="name"
                autoCapitalize="words" enterKeyHint="next"
                aria-invalid={!!errors["contact.name"]}
                aria-describedby={errors["contact.name"] ? "err-contact-name" : undefined}
                onChange={(e) => { setContact({ ...contact, name: e.target.value }); clearError("contact.name"); }} />
              <FieldError id="err-contact-name" message={errors["contact.name"]} />
            </div>
            <div className="field">
              <label htmlFor="c-email">Email nhận thông tin đơn</label>
              <input id="c-email" type="email" value={contact.email} autoComplete="email"
                inputMode="email" autoCapitalize="none" spellCheck={false} enterKeyHint="next"
                aria-invalid={!!errors["contact.email"]}
                aria-describedby={errors["contact.email"] ? "err-contact-email" : undefined}
                onChange={(e) => { setContact({ ...contact, email: e.target.value }); clearError("contact.email"); }}
                placeholder="ban@congty.vn" />
              <FieldError id="err-contact-email" message={errors["contact.email"]} />
            </div>
            <div className="field">
              <label htmlFor="c-phone">Số điện thoại</label>
              <input id="c-phone" type="tel" value={contact.phone} autoComplete="tel"
                inputMode="tel" enterKeyHint="done"
                aria-invalid={!!errors["contact.phone"]}
                aria-describedby={errors["contact.phone"] ? "err-contact-phone" : undefined}
                onChange={(e) => { setContact({ ...contact, phone: e.target.value }); clearError("contact.phone"); }}
                placeholder="09xxxxxxxx" />
              <FieldError id="err-contact-phone" message={errors["contact.phone"]} />
            </div>
          </div>
        </div>
      </div>
      {summaryCard}
    </section>
    {stickyBar}
    </>
  );
}

/* ---------------- Đơn hàng ---------------- */

/* ---------------- Thanh toán (OTA-058) ----------------
 * The payment box over OTA-053/054/055. Rules (docs/payment-screen.md):
 * - Flag off (SystemConfig payment=false, the default): the demo
 *   disabled button, and NO create POST is ever sent. The status
 *   READ still runs so a result the server already recorded (PAID,
 *   a live OPEN session) is never hidden by the flag.
 * - Only a server-reported PAID reads as paid. A gateway return
 *   (?payment=success) and the "Tôi đã thanh toán" button only start
 *   polling GET payment-status (~3s, ~2 minutes).
 * - Amount/expiry come from the server transaction; the countdown
 *   runs on the server clock (api.serverNowMs), ticking outside any
 *   aria-live region (OTA-048).
 * - The gateway link is shown only when validateGatewayRedirect
 *   passes; the fake .invalid gateway is explained, never linked.
 *   A reloaded tab recovers the link via the reuse POST (same OPEN
 *   transaction), since the status read carries no redirectUrl. */
const PAYMENT_POLL_MS = 3_000;
const PAYMENT_POLL_WINDOW_MS = 120_000;
const PAYMENT_TERMINAL = ["PAID", "FAILED", "LATE_PAID", "REFUNDED", "EXPIRED"];

function PaymentBox(p: { config: SystemConfig; order: Order }) {
  const order = p.order;
  const [status, setStatus] = useState<PaymentStatusResponse | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [tx, setTx] = useState<PaymentTransaction | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [pollNote, setPollNote] = useState<string | null>(null);
  const [pollUntil, setPollUntil] = useState<number | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const [nowMs, setNowMs] = useState(() => serverNowMs());
  // Gateway-return hint, read once: it only triggers reconciliation
  // polling below — it is never interpreted as a result.
  const [returnHint] = useState(() =>
    parsePaymentReturnHint(window.location.hash) ||
    parsePaymentReturnHint(window.location.search));

  // OTA-070: previous payment status observed in this page session,
  // so payment_completed fires only on an observed transition into
  // PAID — a first read already PAID (reload) counts nothing.
  const prevPaymentStatus = useRef<string | null>(null);
  const applyStatus = useCallback((next: PaymentStatusResponse) => {
    funnelAnalytics.observePaymentStatus(prevPaymentStatus.current, next.status, {
      cabin: order.offer?.cabinClass,
      passengerBand: passengerBand(order.passengers?.length ?? 0),
    });
    prevPaymentStatus.current = next.status;
    setStatus(next);
    setNowMs(serverNowMs());
    if (next.status && PAYMENT_TERMINAL.includes(next.status)) {
      setWaiting(false);
      setPollUntil(null);
    }
  }, [order.offer?.cabinClass, order.passengers?.length]);

  // Mount: one status read (lost-tab recovery — an OPEN session
  // shows again with its countdown). A return hint, or a live OPEN
  // session, also starts the bounded reconciliation poll.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const next = await api.getPaymentStatus(order.orderId);
        if (cancelled) return;
        applyStatus(next);
        if (returnHint && !(next.status && PAYMENT_TERMINAL.includes(next.status))) {
          setWaiting(true);
          setPollUntil(Date.now() + PAYMENT_POLL_WINDOW_MS);
        } else if (next.status === "OPEN") {
          setPollUntil(Date.now() + PAYMENT_POLL_WINDOW_MS);
        }
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : "Chưa kiểm tra được trạng thái thanh toán.");
        }
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, [order.orderId, returnHint, applyStatus]);

  // Bounded poll: every ~3s for ~2 minutes, stopping on any
  // terminal server status. Read-only — polling can never pay,
  // re-book or open a second session.
  useEffect(() => {
    if (pollUntil === null) return;
    if (Date.now() >= pollUntil) {
      setPollUntil(null);
      if (waiting) {
        setWaiting(false);
        const channel = [p.config.supportChannelLabel, p.config.supportPhone,
          p.config.supportEmail].filter(Boolean).join(" · ");
        setPollNote("Chưa ghi nhận được kết quả thanh toán. Nếu bạn đã thanh toán, " +
          "vui lòng không thanh toán lại — bấm kiểm tra đối soát lần nữa sau ít phút " +
          `hoặc liên hệ ${channel} kèm mã đơn.`);
      }
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const next = await api.getPaymentStatus(order.orderId);
          if (!cancelled) applyStatus(next);
        } catch {
          // A failed read keeps polling until the window ends; the
          // last known server status stays on screen meanwhile.
        }
        if (!cancelled) setPollTick((t) => t + 1);
      })();
    }, PAYMENT_POLL_MS);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [pollUntil, pollTick, waiting, order.orderId, applyStatus]);

  // 1s countdown tick while a session is open. The ticking text is
  // rendered outside any live region (OTA-048).
  const isOpen = status?.status === "OPEN";
  useEffect(() => {
    if (!isOpen) return;
    setNowMs(serverNowMs());
    const t = window.setInterval(() => setNowMs(serverNowMs()), 1000);
    return () => window.clearInterval(t);
  }, [isOpen]);

  async function openSession() {
    if (busy) return;
    setBusy(true); setError(null); setPollNote(null);
    try {
      // Empty body: the amount is the server snapshot. Reuse returns
      // the same OPEN transaction + redirectUrl (lost-tab recovery).
      const created = await api.createPaymentTransaction(order.orderId);
      setTx(created);
      applyStatus({
        status: created.status,
        amountVnd: created.amountVnd,
        currency: created.currency,
        expiresAt: created.expiresAt,
        resultAt: created.resultAt,
        serverTime: new Date(serverNowMs()).toISOString(),
      });
      if (created.status === "OPEN") {
        setPollUntil(Date.now() + PAYMENT_POLL_WINDOW_MS);
      }
    } catch (e) {
      // Includes 422 eligibility errors: show the server message.
      setError(e instanceof Error ? e.message : "Chưa mở được phiên thanh toán. Vui lòng thử lại.");
    } finally { setBusy(false); }
  }

  async function checkReconciliation() {
    if (busy) return;
    setBusy(true); setError(null); setPollNote(null);
    setWaiting(true);
    try {
      const next = await api.getPaymentStatus(order.orderId);
      applyStatus(next);
      if (!(next.status && PAYMENT_TERMINAL.includes(next.status))) {
        setPollUntil(Date.now() + PAYMENT_POLL_WINDOW_MS);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Chưa kiểm tra được đối soát. Vui lòng thử lại.");
      setPollUntil(Date.now() + PAYMENT_POLL_WINDOW_MS);
    } finally { setBusy(false); }
  }

  const screenState = paymentScreenState({
    paymentFlagEnabled: p.config.featureFlags.payment,
    payable: true, // rendered only for a fully confirmed HELD order
    paymentBlocked: order.paymentBlocked,
    scheduleChanged: order.scheduleChanged,
    priceMismatch: order.priceMismatch,
    paymentStatus: status,
    waitingReconciliation: waiting,
    nowMs,
  });
  const amountVnd = status?.amountVnd ?? tx?.amountVnd ??
    order.bookedTotalPriceVnd ?? order.totalPriceVnd ?? 0;
  const supportLine = (
    <>{p.config.supportChannelLabel}
      {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
      {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}</>
  );
  const countdown = paymentCountdownSeconds(status?.expiresAt, nowMs);

  return (
    <div className="payment-box">
      <h3>Thanh toán</h3>
      {status?.status && (
        <p className="visually-hidden" role="status">
          Trạng thái thanh toán: {paymentStatusLabel(status.status)}.
        </p>
      )}
      <p className="payment-amount">{status?.amountVnd != null || tx
        ? <>Số tiền phiên thanh toán (máy chủ ghi nhận): <strong>{formatVnd(amountVnd)}</strong></>
        : <>Tổng tiền cần thanh toán: <strong>{formatVnd(amountVnd)}</strong>
            {(order.holdUntil || order.payBy) && (
              <> trước <strong>{formatDateTimeVi((order.holdUntil ?? order.payBy) as string)}</strong></>
            )} để xuất vé.</>}
      </p>
      {error && <p className="alert error" role="alert">{error}</p>}
      {pollNote && <p className="alert warn" role="alert">{pollNote}</p>}
      {!loaded ? (
        <p role="status">Đang kiểm tra trạng thái thanh toán…</p>
      ) : screenState === "disabled-flag-off" ? (
        <>
          {status?.status && <p>{paymentStatusLabel(status.status)}.</p>}
          <button type="button" className="btn primary" disabled>
            Thanh toán (bản demo chưa thu tiền thật)
          </button>
        </>
      ) : screenState === "ready" ? (
        <button type="button" className="btn primary" disabled={busy}
          onClick={() => void openSession()}>
          {busy ? "Đang mở phiên…" : "Mở phiên thanh toán"}
        </button>
      ) : screenState === "open-countdown" || screenState === "waiting-reconciliation" ? (
        <>
          <p>Phiên thanh toán đang mở
            {status?.expiresAt && (
              <> — hết hạn lúc <strong>{formatDateTimeVi(status.expiresAt)}</strong>
                {" "}(còn <span className="payment-countdown" aria-hidden="true">{formatCountdown(countdown)}</span>)</>
            )}.</p>
          {screenState === "waiting-reconciliation" && (
            <p role="status">Đang đối soát với cổng thanh toán… Kết quả chỉ được ghi nhận
              khi máy chủ xác nhận — vui lòng không thanh toán lại trong lúc chờ.</p>
          )}
          {tx && validateGatewayRedirect(tx.redirectUrl) ? (
            <p><a className="btn primary" href={tx.redirectUrl}>Tới cổng thanh toán</a></p>
          ) : tx && isFakeGatewayRedirect(tx.redirectUrl) ? (
            <p className="alert warn" role="note">Đây là cổng thanh toán giả của bản demo —
              không có trang thu tiền thật để chuyển tới, và chưa có khoản tiền nào bị trừ.</p>
          ) : tx ? (
            <p className="alert warn" role="alert">Đường dẫn cổng thanh toán không hợp lệ nên
              chưa thể chuyển tới. Vui lòng liên hệ {supportLine} kèm mã đơn.</p>
          ) : screenState === "open-countdown" && p.config.featureFlags.payment ? (
            // No redirectUrl on the status read: the reuse POST
            // returns the same OPEN session with its link. Hidden
            // while reconciling — never open/pay again mid-check.
            <p>
              <button type="button" className="btn primary" disabled={busy}
                onClick={() => void openSession()}>
                {busy ? "Đang lấy lại…" : "Lấy lại link thanh toán"}
              </button>
            </p>
          ) : null}
          <p>
            <button type="button" className="btn ghost" disabled={busy}
              onClick={() => void checkReconciliation()}>
              Tôi đã thanh toán — kiểm tra đối soát
            </button>
          </p>
        </>
      ) : screenState === "expired" ? (
        <>
          <p className="alert warn" role="alert">Phiên thanh toán đã hết hạn.
            Nếu bạn chưa thanh toán, hãy mở phiên mới trước hạn giữ chỗ.
            Nếu bạn đã thanh toán trong phiên cũ, vui lòng không thanh toán lại —
            liên hệ {supportLine} kèm mã đơn để đối soát.</p>
          <button type="button" className="btn primary" disabled={busy}
            onClick={() => void openSession()}>
            {busy ? "Đang mở phiên…" : "Mở lại phiên thanh toán"}
          </button>
        </>
      ) : screenState === "failed-retry" ? (
        <>
          <p className="alert warn" role="alert">Thanh toán không thành công và chưa có
            khoản tiền nào được ghi nhận cho phiên này. Bạn có thể mở phiên mới.</p>
          <button type="button" className="btn primary" disabled={busy}
            onClick={() => void openSession()}>
            {busy ? "Đang mở phiên…" : "Mở phiên thanh toán mới"}
          </button>
        </>
      ) : screenState === "paid" ? (
        <p className="alert" role="status"><strong>Đã ghi nhận thanh toán, chờ xuất vé.</strong>
          {status?.resultAt && (
            <> Ghi nhận lúc <strong>{formatDateTimeVi(status.resultAt)}</strong>.</>
          )} Vui lòng không thanh toán lại cho đơn này.</p>
      ) : screenState === "late-refunded-support" ? (
        <p className="alert warn" role="alert">
          {paymentStatusLabel(status?.status)}. Vui lòng không thanh toán lại —
          liên hệ {supportLine} kèm mã đơn để được xử lý.</p>
      ) : (
        <p className="alert warn" role="alert">Đơn đang tạm dừng thanh toán để kiểm tra.
          Vui lòng chưa thanh toán và liên hệ {supportLine} kèm mã đơn.</p>
      )}
    </div>
  );
}

/* ---------------- Xác nhận tiền / vé / hoàn (OTA-059) ----------------
 * One panel, four states that must never blur: tiền đã về, xuất vé
 * đang xử lý, đã có vé (chứng từ từng chặng x từng khách), hoàn
 * đang xử lý. The stage is the SERVER's (confirmation.stage) — a
 * gateway-return query never reaches this component as a result.
 * No public itinerary link is rendered: documents go via the
 * registered contact channel (OTA-057), support wording comes
 * from SystemConfig. Only the short label sits in an aria-live
 * region; amounts/steps/documents are static text (OTA-048). */
function ConfirmationPanel(p: {
  config: SystemConfig;
  confirmation: OrderConfirmationSummary | undefined;
  /** #381: order status so the hold step never claims a hold that
   *  never happened (provider-paid-not-held, then agency refund). */
  orderStatus?: string;
  legs: { direction: string; departureAt?: string | null }[] | undefined;
  passengers: { type: PassengerType; firstName: string; lastName: string }[] | undefined;
  readOnly?: boolean;
}) {
  const view = confirmationView(p.confirmation, p.orderStatus);
  if (!view || !view.visible || !p.confirmation) return null;
  const c = p.confirmation;
  const passengers = p.passengers ?? [];
  const docRows = confirmationDocumentRows(p.legs, passengers.length, c);
  // #423: refund recorded after ticketing — documents stay listed
  // for reference only, never as a usable ticket.
  const docRefundNote = confirmationDocumentRefundNote(c);
  const directions = [...new Set(docRows.map((r) => r.direction))];
  const supportLine = (
    <>{p.config.supportChannelLabel}
      {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
      {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}</>
  );
  return (
    <div className="payment-box confirmation-box">
      <h3>{orderTotalLabel({ confirmation: c }, "Xác nhận thanh toán & vé")}</h3>
      <p className="visually-hidden" role="status">Trạng thái xác nhận: {view.label}.</p>
      <ol className="confirmation-steps" aria-label="Tiến trình đơn">
        {view.steps.map((step) => (
          <li key={step.id} className={`step-${step.state}`}
            aria-current={step.state === "current" ? "step" : undefined}>
            {step.state === "done" ? "✓ " : ""}{step.label}
            {step.state === "current" ? " (đang xử lý)" : ""}
            {step.state === "attention" ? " (cần kiểm tra)" : ""}
          </li>
        ))}
      </ol>
      <p><strong>{view.label}.</strong> {view.detail}</p>
      {c.payment && (
        <p>{orderTotalLabel({ confirmation: c }, "Số tiền máy chủ ghi nhận")}:{" "}
          <strong>{formatVnd(c.payment.amountVnd)}</strong>
          {c.payment.resultAt && (
            <> · ghi nhận lúc <strong>{formatDateTimeVi(c.payment.resultAt)}</strong></>
          )}.</p>
      )}
      {c.refundedTotalVnd > 0 && (
        <p>Số tiền đã ghi nhận hoàn: <strong>{formatVnd(c.refundedTotalVnd)}</strong>
          {c.payment && c.refundedTotalVnd < c.payment.amountVnd && (
            <> trên {orderTotalLabel({ confirmation: c }, "tổng đã thanh toán")}{" "}
              <strong>{formatVnd(c.payment.amountVnd)}</strong></>
          )}.</p>
      )}
      {c.ticketingStatus === "failed" && view.stage === "payment-received" && (
        <p className="alert warn" role="alert">Lần xuất vé gần nhất chưa thành công;
          bộ phận hỗ trợ sẽ xuất lại — tiền đã về nên vui lòng không thanh toán lại.
          Liên hệ {supportLine} kèm mã đơn nếu cần kiểm tra.</p>
      )}
      {(view.stage === "ticketed" || docRefundNote) && (
        directions.length > 0 && passengers.length > 0 ? (
          <>
          {directions.map((direction) => (
            <div key={direction}>
              {/* #497: doc labels reference-only after refund. */}
              <h4>{direction === "return" ? "Chiều về" : "Chiều đi"} — chứng từ từng khách{docRefundNote ? " (chỉ để đối chiếu)" : ""}</h4>
              <ul className="ticket-docs">
                {docRows.filter((r) => r.direction === direction).map((r) => {
                  const passenger = passengers[r.passengerIndex];
                  return (
                    <li key={`${direction}-${r.passengerIndex}`}>
                      {passenger
                        ? `${passenger.lastName} ${passenger.firstName} — ${PASSENGER_LABEL[passenger.type] ?? passenger.type}`
                        : `Khách ${r.passengerIndex + 1}`}
                      {": "}
                      {r.documentMasked
                        ? <>chứng từ{docRefundNote ? " (chỉ để đối chiếu)" : ""} <strong>{r.documentMasked}</strong></>
                        : "chưa có chứng từ trên hệ thống — liên hệ hỗ trợ kèm mã đơn"}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {docRefundNote && <p className="muted">{docRefundNote}</p>}
          </>
        ) : view.stage === "ticketed" ? (
          <p>Chứng từ đã đủ trên hệ thống và được gửi qua kênh liên hệ đã đăng ký.
            Nếu chưa nhận được, liên hệ {supportLine} kèm mã đơn.</p>
        ) : null
      )}
      {confirmationSupportVisible(view.stage) && (
        <p className="muted">{view.stage === "refunded"
          ? "Nếu chưa nhận được tiền hoàn hoặc cần kiểm tra thêm: liên hệ "
          : "Cần kiểm tra thêm: liên hệ "}{supportLine} và cung cấp mã đơn.
          {p.readOnly ? " Màn tra cứu chỉ để xem — không xử lý hoàn/thanh toán tại đây." : ""}</p>
      )}
    </div>
  );
}

/* OTA-RT-01: per-leg order state — status, PNR, hold code, pure fare
 *  of the direction and its hold/pay deadlines, joined with the flight
 *  facts from offer.legs. Rendered for khứ hồi orders (and a one-way
 *  leg once the BE sends the new per-leg fields); older one-way
 *  payloads keep the previous layout untouched. Payment stays governed
 *  by orderTrackingView: PARTIAL / paymentBlocked never shows a
 *  payment button here or anywhere else. */
function OrderLegsPanel(p: {
  legs: Order["legs"]; offer: Offer | null | undefined;
  paymentBlocked?: boolean;
  /** #369: recorded refund — hide per-leg hold deadlines. */
  hideHoldUntil?: boolean;
  /** #389: recorded refund — PNR/hold codes are reference-only. */
  refundCodeNote?: string | null;
  /** #479: recorded refund — per-leg fare is reference-only. */
  refundReferenceOnly?: boolean;
}) {
  const rows = orderLegRows(
    { legs: p.legs, offer: p.offer },
    { hideHoldUntil: p.hideHoldUntil });
  const hasLegDetail = rows.some((r) =>
    r.holdCode || r.totalPriceVnd !== null || r.holdUntil || r.payBy);
  if (rows.length < 2 && !hasLegDetail) return null;
  return (
    <div className="order-legs">
      {/* #499: panel title reference-only after recorded refund. */}
      <h3>{rows.length > 1 ? "Từng chiều của đơn khứ hồi" : "Chi tiết chiều bay"}{p.refundReferenceOnly ? " (chỉ để đối chiếu)" : ""}</h3>
      <ul>
        {rows.map((r) => (
          <li key={r.direction}>
            <strong>{r.label}</strong>
            {r.flight && (
              <> · {r.flight.airlineName} {r.flight.flightNumber} · {r.flight.origin} → {r.flight.destination}
                {" · "}{formatDateTimeVi(r.flight.departureAt)} – {formatTime(r.flight.arrivalAt)}</>
            )}
            {r.status && <> · trạng thái: {r.status}</>}
            {/* #495: per-leg code labels reference-only after refund. */}
            {r.pnr?.trim() && <> · PNR{p.refundReferenceOnly ? " (chỉ để đối chiếu)" : ""}: <strong className="hold-code">{r.pnr.trim()}</strong></>}
            {r.holdCode && <> · mã giữ chỗ{p.refundReferenceOnly ? " (chỉ để đối chiếu)" : ""}: <strong className="hold-code">{r.holdCode}</strong></>}
            {r.totalPriceVnd !== null && <> · tiền vé chiều này{p.refundReferenceOnly ? " (chỉ để đối chiếu)" : ""}: {formatVnd(r.totalPriceVnd)}</>}
            {r.holdUntil && <> · hạn giữ: {formatDateTimeVi(r.holdUntil)}</>}
            {r.payBy && <> · hạn thanh toán: {formatDateTimeVi(r.payBy)}</>}
            {r.scheduleChanged && r.previousDepartureAt && (
              <> · giờ bay đã đổi (giờ cũ {formatDateTimeVi(r.previousDepartureAt)})</>
            )}
          </li>
        ))}
      </ul>
      {p.refundCodeNote &&
        rows.some((r) => r.pnr?.trim() || r.holdCode) && (
        <p className="alert warn" role="alert">{p.refundCodeNote}</p>
      )}
      {p.paymentBlocked && (
        <p className="alert warn" role="alert">Thanh toán đang tạm khóa vì đơn chưa
          được xác nhận đầy đủ cả hai chiều — vui lòng chưa thanh toán và không đặt lại.</p>
      )}
    </div>
  );
}

/* OTA-RT-01: Retrieve comparison block for the order owner. Shows
 *  only what the comparison carries (order code, matched or not, per
 *  leg PNR/hold/fare/segments, per passenger directions, totals) —
 *  no contact or document data beyond the order screen itself. */
function RetrieveComparisonPanel(p: { order: Order }) {
  const view = retrieveComparisonView(p.order.retrieveComparison);
  if (!view) return null;
  // #385: a recorded refund outranks the mismatch note below.
  const refundNote = retrieveComparisonRefundNote(p.order);
  return (
    <div className="payment-box retrieve-comparison">
      <h3>{orderTotalLabel(p.order, "Đối chiếu với hãng (Retrieve)")}</h3>
      <p className={view.matched ? "alert" : "alert warn"} role="status">
        <strong>{view.label}</strong> · mã đơn {view.orderCode} · trạng thái {view.status}
        {" · "}kiểm tra lúc {formatDateTimeVi(view.checkedAt)} (lần {view.retrieveVersion})
      </p>
      <ul>
        {view.legs.map((leg) => (
          <li key={leg.direction}>
            <strong>{leg.label}</strong> · trạng thái: {leg.status}
            {/* #495: retrieve code labels reference-only after refund. */}
            {leg.pnr?.trim() && <> · {orderTotalLabel(p.order, "PNR")}: <strong className="hold-code">{leg.pnr.trim()}</strong></>}
            {leg.holdCode && <> · {orderTotalLabel(p.order, "mã giữ chỗ")}: <strong className="hold-code">{leg.holdCode}</strong></>}
            {leg.totalPriceVnd !== null && <> · {orderTotalLabel(p.order, "tiền vé chiều này")}: {formatVnd(leg.totalPriceVnd)}</>}
            {leg.departureAt && <> · khởi hành {formatDateTimeVi(leg.departureAt)}</>}
            {leg.segments.length > 0 && (
              <ul>
                {leg.segments.map((s, i) => (
                  <li key={`${s.flightNumber}-${i}`}>
                    {s.flightNumber} · {s.origin} → {s.destination} · {formatDateTimeVi(s.departureAt)} – {formatDateTimeVi(s.arrivalAt)}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {view.passengers.length > 0 && (
        <ul>
          {view.passengers.map((x) => (
            <li key={x.passengerIndex}>
              {x.lastName} {x.firstName} — {PASSENGER_LABEL[x.type] ?? x.type}
              {x.directionLabels.length > 0 && <> · {x.directionLabels.join(" + ")}</>}
            </li>
          ))}
        </ul>
      )}
      <p>{orderTotalLabel(p.order, "Tổng đơn")}: <strong>{formatVnd(view.totalPriceVnd)}</strong>
        {" · "}{orderTotalLabel(p.order, "phí dịch vụ")}: {formatVnd(view.serviceFeeVnd)}
        {view.bookedTotalPriceVnd !== null && (
          <> · {orderTotalLabel(p.order, "tổng hãng xác nhận")}: <strong>{formatVnd(view.bookedTotalPriceVnd)}</strong></>
        )}</p>
      {refundNote ? (
        <p className="alert warn" role="alert">{refundNote}</p>
      ) : !view.matched && (
        <p className="muted">Thông tin hãng trả về chưa khớp hoàn toàn với đơn —
          bộ phận hỗ trợ sẽ kiểm tra; vui lòng chưa thanh toán thêm và không đặt lại.</p>
      )}
    </div>
  );
}

function OrderScreen(p: { config: SystemConfig; orderId: string; onNewBooking: () => void }) {
  const [order, setOrder] = useState<Order | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pollRound, setPollRound] = useState(0);
  const [polling, setPolling] = useState(true);
  // #171: "đã quét QR" re-check — queue a provider retrieve, then
  // restart the GET poll so the applied PNR/status shows up.
  const [retrieveBusy, setRetrieveBusy] = useState(false);
  const [retrieveNote, setRetrieveNote] = useState<string | null>(null);
  // #171: provider QR image that failed to load, keyed by URL so a
  // refreshed QR from retrieve is tried again instead of staying hidden.
  const [failedQrUrl, setFailedQrUrl] = useState<string | null>(null);
  // #171: copy-to-clipboard feedback for the provider QR transfer
  // details (bank account / transfer content), announced aria-live.
  const [qrCopyNote, setQrCopyNote] = useState<string | null>(null);
  // #171: ticking clock for the provider payment deadline — the GET
  // poll stops after ~5 minutes, but the QR must still hide itself
  // the moment payBy/holdUntil passes on a page left open.
  const [nowMs, setNowMs] = useState(() => Date.now());
  const deadlinePending = order !== null &&
    awaitingPaymentDeadlinePending(order, new Date(nowMs));
  useEffect(() => {
    if (!deadlinePending) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [deadlinePending]);
  async function copyQrField(field: AwaitingPaymentQrCopyField) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(field.value);
      setQrCopyNote(awaitingPaymentQrCopyNotice(field.label, true));
    } catch {
      setQrCopyNote(awaitingPaymentQrCopyNotice(field.label, false));
    }
  }
  async function requestRetrieve() {
    if (retrieveBusy) return;
    setRetrieveBusy(true); setRetrieveNote(null);
    try {
      await api.requestRetrieve(p.orderId);
      setRetrieveNote("Đã gửi yêu cầu kiểm tra lại với hãng — trạng thái sẽ tự cập nhật tại đây, vui lòng không đặt lại và không thanh toán lại.");
      setPollRound((r) => r + 1);
    } catch (e) {
      setRetrieveNote(e instanceof Error ? e.message : "Chưa gửi được yêu cầu kiểm tra lại. Vui lòng thử lại.");
    } finally { setRetrieveBusy(false); }
  }
  // OTA-070: previous order status observed in this page session —
  // hold_created/ticket_issued fire only on observed transitions
  // (plus the checkout-submitted flag), so reloading a HELD or
  // TICKETED order page never recounts a milestone.
  const prevOrderStatus = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const started = Date.now();
    let attempt = 0;
    setPolling(true);
    // OTA-035: tracking is read-only — this screen only ever GETs the
    // order, so refreshing the page or re-reading can never re-send Book.
    async function tick() {
      try {
        const o = await api.getOrder(p.orderId);
        if (cancelled) return;
        funnelAnalytics.observeOrderStatus(prevOrderStatus.current, o.status, {
          cabin: o.offer?.cabinClass,
          passengerBand: passengerBand(o.passengers?.length ?? 0),
        });
        prevOrderStatus.current = o.status;
        setOrder(o); setError(null);
        if ((orderTrackingView(o).shouldPoll ||
            confirmationView(o.confirmation)?.shouldPoll) &&
            Date.now() - started < 300_000) {
          timer = window.setTimeout(tick, orderPollDelayMs(attempt++));
        } else setPolling(false);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : "Không tải được đơn hàng.");
        setPolling(false);
      }
    }
    void tick();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [p.orderId, pollRound]);

  if (!order && !error) return (
    <section className="card order-load-card">
      <p role="status">Đang tải đơn hàng…</p>
      <p className="muted">Mã trên đường dẫn: <strong>{p.orderId}</strong> — giữ lại mã này,
        tải lại trang vẫn mở đúng đơn và không gửi thêm yêu cầu giữ chỗ nào.</p>
    </section>
  );
  if (!order) return (
    <section className="card order-load-card">
      {/* OTA-048: a load failure must not lose the order reference. */}
      <h2>Chưa tải được đơn hàng</h2>
      <p>Mã trên đường dẫn: <strong className="hold-code">{p.orderId}</strong></p>
      <p className="alert error" role="alert">{error}</p>
      <p>Bước tiếp theo: bấm “Thử tải lại” (chỉ đọc lại đơn, không gửi yêu cầu giữ chỗ mới).
        Nếu vẫn lỗi, liên hệ {p.config.supportChannelLabel}
        {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
        {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""} và cung cấp mã trên.
        Vui lòng không đặt lại cho tới khi biết rõ trạng thái đơn này.</p>
      <div className="modal-actions">
        <button type="button" className="btn primary" onClick={() => setPollRound((r) => r + 1)}>Thử tải lại</button>
        <button type="button" className="btn ghost" onClick={p.onNewBooking}>Đặt chuyến khác</button>
      </div>
    </section>
  );

  const tracking = orderTrackingView(order);
  const awaitingPanel = awaitingPaymentPanelView(order, new Date(nowMs));
  const qrCopyFields = awaitingPaymentQrCopyFields(awaitingPanel);
  const guidance = orderStatusGuidance(order);
  // #329: gateway-recorded money reads as paid on the held banner
  // too, not only provider-QR money.
  const recordedStage = recordedPaymentStage(order);
  const recordedSupportOwned = recordedStage !== null &&
    recordedStage !== "payment-received" && recordedStage !== "ticketing";
  const heldPaid = isProviderPaid(order) || recordedStage !== null;
  // #363: a recorded refund outranks the held/ticketed banner
  // success wording, exactly like guidance (#359).
  const refundBanner = recordedRefundBanner(order);
  const paidNotHeld = isProviderPaidNotHeld(order) || isRecordedPayment(order);
  return (
    <section className="card order">
      {/* OTA-048: announce only the status label on change, not the
          whole banner (polling text would be re-read every update). */}
      <p className="visually-hidden" role="status">
        Đơn {order.orderCode ?? order.orderId}: {guidance.label}. {guidance.nextStep}
      </p>
      <div>
        {tracking.category === "held" && (
          <div className="status-banner success">
            <h2>{refundBanner
              ? refundBanner.label
              : recordedSupportOwned
              ? "Đã ghi nhận thanh toán — đang chờ hỗ trợ đối soát"
              : heldPaid
              ? "✓ Đã ghi nhận thanh toán — đang chờ xuất vé"
              : "✓ Đã giữ chỗ thành công"}</h2>
            {/* #489: code labels reference-only after recorded refund. */}
            <p>{orderTotalLabel(order, "Mã giữ chỗ")}: <strong className="hold-code">{order.holdCode ?? "—"}</strong></p>
            {order.pnr?.trim() && (
              <p>{orderTotalLabel(order, "Mã đặt chỗ (PNR)")}: <strong className="hold-code">{order.pnr.trim()}</strong></p>
            )}
            {refundBanner ? null : heldPaid ? (
              <p>{isProviderPaid(order)
                ? "Thanh toán qua QR đã được hãng ghi nhận"
                : "Thanh toán đã được hệ thống ghi nhận"}
                {order.holdUntil ? <> · hạn giữ tới <strong>{formatDateTimeVi(order.holdUntil)}</strong></> : null}
                . Vui lòng không thanh toán lại.</p>
            ) : (order.holdUntil || order.payBy) ? (
              <p>Hạn giữ / thanh toán trước: <strong>{formatDateTimeVi((order.holdUntil ?? order.payBy) as string)}</strong>
                {" "}— quá hạn này chỗ không còn được giữ.</p>
            ) : (
              <p className="alert warn" role="alert">Hạn giữ / thanh toán chưa được hãng
                xác nhận trên đơn này. Vui lòng chưa thanh toán và liên hệ{" "}
                {p.config.supportChannelLabel}
                {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""} kèm mã đơn.</p>
            )}
            <p><strong>{refundBanner
              ? refundBanner.notice
              : recordedSupportOwned
              ? RECORDED_PAYMENT_SUPPORT_NOTICE
              : isProviderPaid(order)
              ? PROVIDER_PAID_NOT_TICKETED_NOTICE
              : recordedStage
              ? RECORDED_PAYMENT_NOT_TICKETED_NOTICE
              : HELD_NOT_PAID_NOT_TICKETED_NOTICE}</strong></p>
            {typeof order.bookedTotalPriceVnd === "number" && order.bookedTotalPriceVnd !== order.totalPriceVnd && (
              <p>{orderTotalLabel(order, "Tổng tiền hãng xác nhận")}: <strong>{formatVnd(order.bookedTotalPriceVnd)}</strong>
                {/* #485: delta suffix reference-only after refund. */}
                {typeof order.priceDeltaVnd === "number" && order.priceDeltaVnd !== 0 && (
                  <> ({orderTotalLabel(order,
                    `chênh ${order.priceDeltaVnd > 0 ? "+" : ""}${formatVnd(order.priceDeltaVnd)} so với lúc đặt`)})</>
                )}
              </p>
            )}
            {refundBanner ? null : (
            <p>{recordedSupportOwned
              ? "Bộ phận hỗ trợ đang đối soát khoản thanh toán này — vui lòng không thanh toán lại."
              : heldPaid
              ? "Vé đang được xử lý xuất — trạng thái sẽ tự cập nhật tại đây."
              : order.nextStep ?? "Vui lòng thanh toán trước hạn giữ để xuất vé (bản demo không thu tiền thật)."}</p>
            )}
            {providerPaidCancelRefundVisible(order) && (
              <p>{PROVIDER_PAID_CANCEL_REFUND_NOTICE}{" "}
                {p.config.supportChannelLabel}
                {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.</p>
            )}
          </div>
        )}
                {tracking.category === "ticketed" && (
          <div className="status-banner success">
            <h2>{refundBanner ? refundBanner.label : "✓ Đã có vé"}</h2>
            {order.pnr?.trim() && (
              <p>{orderTotalLabel(order, "Mã đặt chỗ (PNR)")}: <strong className="hold-code">{order.pnr.trim()}</strong></p>
            )}
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : (
            <p>Chứng từ từng chặng/khách ở mục xác nhận bên dưới; bản hành trình
              được gửi qua kênh liên hệ đã đăng ký (không có liên kết công khai).</p>
            )}
            {providerPaidCancelRefundVisible(order) && (
              <p>{PROVIDER_PAID_CANCEL_REFUND_NOTICE}{" "}
                {p.config.supportChannelLabel}
                {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.</p>
            )}
          </div>
        )}
        {tracking.category === "partial" && (
          <div className="status-banner warn">
            <h2>{refundBanner ? refundBanner.label : "Đã giữ chỗ một phần — đang chờ xác nhận đầy đủ"}</h2>
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : tracking.missingConfirmation.length > 0 ? (
              <p>Hãng đã ghi nhận giữ chỗ nhưng còn thiếu: <strong>{tracking.missingConfirmation.join(", ")}</strong>.</p>
            ) : (
              <p>Hãng đã giữ chỗ nhưng đơn đang cần kiểm tra thêm
                {partialBannerCheckSuffix(order)}.</p>
            )}
            {refundBanner ? null : (
            <p><strong>{paidNotHeld
              ? "Đã ghi nhận thanh toán — vui lòng không thanh toán lại và không đặt lại"
              : "Vui lòng không đặt lại và chưa thanh toán"}</strong> — đơn chưa có vé,
              hệ thống đang đối soát
              {polling ? "…" : ", bạn có thể bấm “Tải lại trạng thái” để kiểm tra lại."}</p>
            )}
            {order.holdCode && <p>{orderTotalLabel(order, "Mã giữ chỗ")}: <strong className="hold-code">{order.holdCode}</strong></p>}
            {order.pnr?.trim() && <p>{orderTotalLabel(order, "Mã đặt chỗ (PNR)")}: <strong className="hold-code">{order.pnr.trim()}</strong></p>}
            <p>Nếu cần hỗ trợ, liên hệ {p.config.supportChannelLabel}
              {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
              {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""} và cung cấp mã đơn bên dưới.</p>
          </div>
        )}
        {order.status === "SUPPORT_REVIEW" && (
          <div className="status-banner warn">
            <h2>{refundBanner ? refundBanner.label : "Đang chuyển bộ phận hỗ trợ kiểm tra"}</h2>
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : (
            <p><strong>{paidNotHeld
              ? "Đã ghi nhận thanh toán — vui lòng không thanh toán lại và không đặt lại."
              : "Vui lòng không đặt lại và chưa thanh toán."}</strong> Hệ thống đã kiểm tra nhiều lần nhưng chưa xác minh được
              trạng thái giữ chỗ với hãng, nên đơn đã được chuyển cho bộ phận hỗ trợ.
              Liên hệ {p.config.supportChannelLabel}
              {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
              {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""} và cung cấp mã đơn bên dưới.</p>
            )}
            {!refundBanner && order.nextStep && <p>{order.nextStep}</p>}
          </div>
        )}
        {order.status === "EXPIRED" && (
          <div className="status-banner warn">
            <h2>{refundBanner ? refundBanner.label : paidNotHeld
              ? "Đã ghi nhận thanh toán — đang chờ hãng xác nhận giữ chỗ"
              : "Hạn giữ chỗ đã hết"}</h2>
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : (<>
            <p>{paidNotHeld
              ? (isProviderPaidNotHeld(order)
                ? PROVIDER_PAID_NOT_HELD_NOTICE
                : RECORDED_PAYMENT_SUPPORT_NOTICE)
              : order.nextStep ?? "Hạn giữ chỗ / thanh toán đã hết, vui lòng tìm chuyến và đặt lại."}</p>
            <p>Chỗ chưa được xác nhận giữ và đơn này chưa có vé. {paidNotHeld
              ? "Khoản thanh toán đã được ghi nhận — vui lòng không thanh toán lại và không đặt lại; việc hủy/hoàn (nếu cần) xử lý thủ công qua agency/hỗ trợ."
              : "Nếu bạn đã thanh toán, vui lòng không thanh toán lại"} — liên hệ {p.config.supportChannelLabel}
              {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
              {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""} kèm mã đơn để đối soát.</p>
            </>)}
          </div>
        )}
        {order.status === "UNKNOWN" && (
          <div className="status-banner info">
            <h2>{refundBanner ? refundBanner.label : "Đang kiểm tra đặt chỗ"}</h2>
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : (<>
            <p><strong>{paidNotHeld
              ? "Đã ghi nhận thanh toán — vui lòng không thanh toán lại và không đặt lại"
              : "Đang kiểm tra đặt chỗ, vui lòng không đặt lại và chưa thanh toán"}</strong> — chưa rõ hãng đã giữ chỗ hay chưa, và chưa có vé.</p>
            <p>Hệ thống chưa nhận được phản hồi xác nhận từ hãng. Chúng tôi đang đối soát tự động
              {polling ? "…" : "."} Nếu cần hỗ trợ, liên hệ {p.config.supportChannelLabel}
              {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
              {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.</p>
            {order.nextStep && <p>{order.nextStep}</p>}
            </>)}
          </div>
        )}
        {tracking.category === "processing" && (
          <div className="status-banner info">
            <h2>{refundBanner ? refundBanner.label : "Đang xử lý giữ chỗ…"}</h2>
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : (<>
            <p>{order.nextStep ?? "Vui lòng chờ trong giây lát, trạng thái sẽ tự cập nhật."}</p>
            <p><strong>{paidNotHeld
              ? "Đã ghi nhận thanh toán — vui lòng không thanh toán lại và không đặt lại"
              : "Vui lòng không đặt lại và chưa thanh toán"}</strong> — yêu cầu giữ chỗ đã được gửi,
              {paidNotHeld
                ? " khoản thanh toán đã được ghi nhận nhưng chưa có vé"
                : " chưa thu tiền và chưa có vé"}; tải lại trang cũng không gửi thêm yêu cầu nào.</p>
            </>)}
          </div>
        )}
        {tracking.category === "not-sent" && (
          <div className="status-banner warn">
            <h2>{refundBanner ? refundBanner.label : "Đơn chưa gửi yêu cầu giữ chỗ"}</h2>
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : (<>
            <p>{paidNotHeld
              ? "Thanh toán cho đơn này đã được ghi nhận nhưng chưa xác nhận giữ chỗ và chưa có vé — vui lòng không thanh toán lại và không đặt lại."
              : "Đơn này mới được lưu, chưa có yêu cầu giữ chỗ nào được gửi tới hãng, chưa phát sinh thanh toán và chưa có vé."}
              {" "}Tải lại trang sẽ không tự gửi yêu cầu giữ chỗ.</p>
            {order.nextStep && <p>{order.nextStep}</p>}
            </>)}
          </div>
        )}
        {tracking.category === "failed" && (
          <div className="status-banner warn">
            <h2>{refundBanner ? refundBanner.label : "Giữ chỗ không thành công"}</h2>
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : (<>
            <p>{order.nextStep ?? "Hãng đã từ chối giữ chỗ. Vui lòng chọn chuyến khác."}</p>
            <p>{paidNotHeld
              ? "Khoản thanh toán đã được ghi nhận nhưng chưa có vé — vui lòng không thanh toán lại và không đặt lại; bộ phận hỗ trợ sẽ xử lý thủ công qua agency nếu cần hủy/hoàn."
              : "Chưa có khoản thanh toán nào phát sinh cho đơn này và chưa có vé."}
              {" "}Nếu cần kiểm tra thêm, liên hệ {p.config.supportChannelLabel}
              {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
              {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""} kèm mã đơn.</p>
            </>)}
          </div>
        )}
        {tracking.category === "awaiting-payment" && (
          <div className="status-banner info">
            <h2>{refundBanner ? refundBanner.label : awaitingPanel.recordedPayment
              ? "Đã ghi nhận thanh toán — đang chờ hãng xác nhận giữ chỗ"
              : "Đang chờ thanh toán — chưa có mã đặt chỗ"}</h2>
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : awaitingPanel.recordedPayment ? (
              <p><strong>{awaitingPanel.providerPaid
                ? PROVIDER_PAID_NOT_HELD_NOTICE
                : recordedSupportOwned
                  ? RECORDED_PAYMENT_SUPPORT_NOTICE
                  : RECORDED_PAYMENT_NOT_TICKETED_NOTICE}</strong>{" "}
                Cần hỗ trợ, liên hệ {p.config.supportChannelLabel}
                {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}
                {" "}kèm mã đơn.</p>
            ) : (
              <p><strong>Vui lòng không đặt lại.</strong> Hãng đã nhận yêu cầu đặt vé
                nhưng chưa cấp mã đặt chỗ (PNR) và chưa giữ chỗ; vé chỉ được xử lý
                sau bước thanh toán.</p>
            )}
            <dl className="order-facts">
              {awaitingPanel.amountVnd !== null && (
                <div><dt>{awaitingAmountLabel(order,
                  awaitingPanel.recordedPayment || !!awaitingPanel.qrCodeUrl)}</dt>
                  <dd>{formatVnd(awaitingPanel.amountVnd)}</dd></div>
              )}
              {awaitingPanel.orderCode && (
                <div><dt>Mã đơn</dt><dd>{awaitingPanel.orderCode}</dd></div>
              )}
              {awaitingPanel.providerBookingCode && (
                <div><dt>{orderTotalLabel(order, "Mã đơn phía hãng")}</dt>
                  <dd className="hold-code">{awaitingPanel.providerBookingCode}</dd></div>
              )}
              {!awaitingPanel.recordedPayment && (
              <div><dt>Hạn thanh toán</dt><dd>
                {awaitingPanel.deadlineState === "none"
                  ? "Hãng chưa cấp hạn — trang không tự đặt hạn"
                  : formatDateTimeVi(awaitingPanel.deadlineIso as string)}
                {(() => {
                  const remaining = awaitingPaymentDeadlineRemainingLabel(
                    awaitingPanel, new Date(nowMs));
                  return remaining ? <> · {remaining}</> : null;
                })()}
              </dd></div>
              )}
            </dl>
            {(() => {
              const urgent = awaitingPaymentDeadlineUrgentNotice(
                awaitingPanel, new Date(nowMs));
              return urgent ? (
                <p className="alert error" role="alert">
                  <strong>{urgent}</strong>{" "}
                  Liên hệ {p.config.supportChannelLabel}
                  {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                  {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.
                </p>
              ) : null;
            })()}
            {!refundBanner && awaitingPanel.qrCodeUrl &&
              awaitingPanel.deadlineState !== "passed" && (
              <div>
                {failedQrUrl === awaitingPanel.qrCodeUrl ? (
                  <p className="alert error" role="alert">
                    {AWAITING_PAYMENT_QR_IMAGE_ERROR_NOTICE}{" "}
                    Liên hệ {p.config.supportChannelLabel}
                    {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                    {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.
                  </p>
                ) : (
                  <p>
                    <img src={awaitingPanel.qrCodeUrl} width={220} height={220}
                      alt="Mã QR thanh toán do hãng cấp cho đơn này"
                      onError={() => setFailedQrUrl(awaitingPanel.qrCodeUrl)} />
                  </p>
                )}
                <dl className="order-facts">
                  {awaitingPanel.qrAmountVnd !== null && (
                    <div><dt>Số tiền trên mã QR (số tiền cần chuyển khoản)</dt>
                      <dd>{formatVnd(awaitingPanel.qrAmountVnd)}{" "}
                        {qrCopyFields
                          .filter((f) => f.key === "qrAmount")
                          .map((f) => (
                            <button key={f.key} type="button"
                              className="btn ghost"
                              aria-label={`Sao chép ${f.label}`}
                              onClick={() => void copyQrField(f)}>
                              Sao chép
                            </button>
                          ))}</dd></div>
                  )}
                  {awaitingPanel.amountOutsideQrVnd !== null && (
                    <div><dt>Phần còn lại ngoài mã QR</dt>
                      <dd>{formatVnd(awaitingPanel.amountOutsideQrVnd)}</dd></div>
                  )}
                  {awaitingPanel.bankCode && (
                    <div><dt>Ngân hàng</dt><dd>{awaitingPanel.bankCode}</dd></div>
                  )}
                  {awaitingPanel.bankAccountNo && (
                    <div><dt>Số tài khoản</dt>
                      <dd>{awaitingPanel.bankAccountNo}{" "}
                        {qrCopyFields
                          .filter((f) => f.key === "bankAccountNo")
                          .map((f) => (
                            <button key={f.key} type="button"
                              className="btn ghost"
                              aria-label={`Sao chép ${f.label}`}
                              onClick={() => void copyQrField(f)}>
                              Sao chép
                            </button>
                          ))}</dd></div>
                  )}
                  {awaitingPanel.bankAccountName && (
                    <div><dt>Tên tài khoản</dt>
                      <dd>{awaitingPanel.bankAccountName}</dd></div>
                  )}
                  {awaitingPanel.paymentCode && (
                    <div><dt>Nội dung chuyển khoản</dt>
                      <dd className="hold-code">{awaitingPanel.paymentCode}{" "}
                        {qrCopyFields
                          .filter((f) => f.key === "paymentCode")
                          .map((f) => (
                            <button key={f.key} type="button"
                              className="btn ghost"
                              aria-label={`Sao chép ${f.label}`}
                              onClick={() => void copyQrField(f)}>
                              Sao chép
                            </button>
                          ))}</dd></div>
                  )}
                </dl>
                {qrCopyNote && (
                  <p role="status" aria-live="polite">{qrCopyNote}</p>
                )}
              </div>
            )}
            {refundBanner || awaitingPanel.recordedPayment ? null
            : awaitingPanel.deadlineState === "passed" ? (
              <p role="alert"><strong>Hạn thanh toán đã qua — vui lòng không
                thanh toán nữa.</strong> Liên hệ {p.config.supportChannelLabel}
                {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}
                {" "}kèm mã đơn để được kiểm tra; nếu bạn đã thanh toán,
                đừng thanh toán lại.</p>
            ) : (
              <p>{awaitingPanel.qrCodeUrl
                ? AWAITING_PAYMENT_QR_SCAN_NOTICE
                : AWAITING_PAYMENT_QR_NOTICE}
                {awaitingPanel.amountOutsideQrVnd !== null &&
                  ` ${AWAITING_PAYMENT_QR_REMAINDER_NOTICE}`}
                {" "}Cần hỗ trợ, liên hệ{" "}
                {p.config.supportChannelLabel}
                {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.</p>
            )}
            {/* #171: when the provider already recorded the payment,
                the raw API nextStep still says "awaiting payment" —
                never render it under the paid notice. */}
            {!refundBanner && !awaitingPanel.recordedPayment && order.nextStep &&
              <p>{order.nextStep}</p>}
            {!refundBanner && (
            <p>
              <button type="button" className="btn primary" disabled={retrieveBusy}
                onClick={() => void requestRetrieve()}>
                {retrieveBusy ? "Đang kiểm tra lại…"
                  : awaitingPaymentRecheckLabel(awaitingPanel)}
              </button>
            </p>
            )}
            {retrieveNote && <p role="status">{retrieveNote}</p>}
          </div>
        )}
        {tracking.category === "unknown" && order.status !== "UNKNOWN" && order.status !== "SUPPORT_REVIEW" && (
          <div className="status-banner info">
            <h2>{refundBanner ? refundBanner.label : "Đang kiểm tra đặt chỗ"}</h2>
            {refundBanner ? (
              <p><strong>{refundBanner.notice}</strong></p>
            ) : (<>
            <p><strong>{paidNotHeld
              ? "Đã ghi nhận thanh toán — vui lòng không thanh toán lại và không đặt lại."
              : "Vui lòng không đặt lại và chưa thanh toán."}</strong> Trạng thái đơn ({order.status})
              chưa xác định được và chưa có vé, hệ thống đang kiểm tra lại{polling ? "…" : "."}</p>
            {!paidNotHeld && order.nextStep && <p>{order.nextStep}</p>}
            </>)}
          </div>
        )}
      </div>
      {error && <p className="alert error" role="alert">{error}</p>}
      <p className="next-step"><strong>Bước tiếp theo:</strong> {guidance.nextStep}</p>
      <dl className="order-facts">
        <div><dt>Mã đơn</dt><dd>{order.orderCode ?? order.orderId}</dd></div>
        <div><dt>Trạng thái</dt><dd>{order.status}</dd></div>
        {typeof order.totalPriceVnd === "number" && (
          <div><dt>{orderTotalLabel(order, "Tổng tiền")}</dt><dd>{formatVnd(order.totalPriceVnd)}</dd></div>
        )}
        {/* #481: fee label reference-only after recorded refund. */}
        {serviceFeeNote(p.config.serviceFeeDisplay, order.serviceFeeVnd) && (
          <div><dt>{orderTotalLabel(order, p.config.serviceFeeDisplay === "separate"
            ? "Trong đó phí dịch vụ" : "Phí dịch vụ đã gồm trong tổng")}</dt>
            <dd>{formatVnd(order.serviceFeeVnd as number)}</dd></div>
        )}
      </dl>
      {order.offer && (<><h3>{orderTotalLabel(order, "Hành trình")}</h3><OfferSummary offer={order.offer} /></>)}
      <OrderLegsPanel legs={order.legs} offer={order.offer}
        hideHoldUntil={Boolean(refundBanner)}
        refundReferenceOnly={Boolean(recordedRefundBanner(order))}
        refundCodeNote={recordedRefundLegsCodeNote(order)}
        paymentBlocked={paymentBlockedException(order) && !isProviderPaid(order) &&
          !isProviderPaidNotHeld(order) && !isRecordedPayment(order)} />
      <RetrieveComparisonPanel order={order} />
      {order.passengers && order.passengers.length > 0 && (
        <>
          <h3>{orderTotalLabel(order, "Hành khách")}</h3>
          <ul className="passenger-list">
            {order.passengers.map((x, i) => (
              <li key={i}>{x.lastName} {x.firstName} — {PASSENGER_LABEL[x.type] ?? x.type}
                {x.dateOfBirth ? ` · sinh ${formatDateVi(`${x.dateOfBirth}T00:00:00`)}` : ""}
                {x.type === "INF" && x.associatedAdultIndex !== null && x.associatedAdultIndex !== undefined &&
                  order.passengers?.[x.associatedAdultIndex]
                  ? ` · đi cùng ${order.passengers[x.associatedAdultIndex].lastName} ${order.passengers[x.associatedAdultIndex].firstName}`
                  : ""}</li>
            ))}
          </ul>
        </>
      )}
      {order.contact && (
        <p className="muted">Liên hệ: {order.contact.name} · {order.contact.email} · {order.contact.phone}</p>
      )}
      <ConfirmationPanel config={p.config} confirmation={order.confirmation}
        orderStatus={order.status}
        legs={order.legs} passengers={order.passengers} />
      {tracking.showPayment &&
        !(confirmationView(order.confirmation)?.visible) && (
        <PaymentBox config={p.config} order={order} />
      )}
      <div className="modal-actions">
        <button type="button" className="btn primary" onClick={() => setPollRound((r) => r + 1)}>
          Tải lại trạng thái
        </button>
        {/* #433: no new-trip invitation while a partial recorded
            refund is still being settled. */}
        {newBookingActionVisible(order) && (
          <button type="button" className="btn ghost" onClick={p.onNewBooking}>Đặt chuyến khác</button>
        )}
      </div>
      <p className="muted">Bạn có thể tải lại trang này — đơn vẫn hiển thị đúng nhờ mã đơn trên đường dẫn, và việc tải lại không gửi thêm yêu cầu giữ chỗ nào.</p>
    </section>
  );
}

/* ---------------- Tra cứu đơn khác thiết bị (OTA-046) ----------------
 * Flow over the OTA-040 API: code + contact -> OTP -> read-only order.
 * The challenge reply and every OTP failure use one generic message,
 * so this screen never confirms an order exists. Grant + OTP are kept
 * in memory only; when the grant expires (clock or 401) the order is
 * cleared from the screen and the traveller starts again. There are
 * deliberately no payment/book actions here — actions stays []. */
function LookupScreen(p: { config: SystemConfig; onNewBooking: () => void }) {
  const [step, setStep] = useState<"request" | "otp" | "order">("request");
  const [code, setCode] = useState("");
  const [contact, setContact] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ code?: string; contact?: string }>({});
  const [otp, setOtp] = useState("");
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [challengeExpiresAt, setChallengeExpiresAt] = useState<string | null>(null);
  const [sends, setSends] = useState(0);
  const [resendAtMs, setResendAtMs] = useState(0);
  const [grant, setGrant] = useState<string | null>(null);
  const [grantExpiresAt, setGrantExpiresAt] = useState<string | null>(null);
  const [order, setOrder] = useState<LookupOrderView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (step === "request") return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [step]);

  const expireGrant = useCallback(() => {
    setGrant(null); setGrantExpiresAt(null); setOrder(null);
    setOtp(""); setChallengeId(null); setChallengeExpiresAt(null);
    setSends(0); setStep("request");
    setError(null); setNotice(LOOKUP_GRANT_EXPIRED_MESSAGE);
  }, []);

  // Grant clock ran out while viewing: drop the order immediately.
  useEffect(() => {
    if (step === "order" && grantExpiresAt && secondsUntil(grantExpiresAt, nowMs) <= 0)
      expireGrant();
  }, [step, grantExpiresAt, nowMs, expireGrant]);

  async function requestOtp(isResend: boolean) {
    if (busy) return;
    if (!isResend) {
      const errors = validateLookupRequest(code, contact);
      setFieldErrors(errors);
      if (errors.code || errors.contact) {
        // OTA-048: move focus to the first invalid field.
        document.getElementById(errors.code ? "lookup-code" : "lookup-contact")?.focus();
        return;
      }
    }
    setBusy(true); setError(null);
    try {
      const ch = await api.lookupChallenge({ code: code.trim(), contact: contact.trim() });
      const nextSends = isResend ? sends + 1 : 1;
      setChallengeId(ch.challengeId);
      setChallengeExpiresAt(ch.expiresAt);
      setSends(nextSends);
      setResendAtMs(Date.now() + lookupResendCooldownSeconds(nextSends) * 1000);
      setOtp("");
      setNotice(LOOKUP_SENT_MESSAGE);
      setStep("otp");
      setNowMs(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Chưa gửi được mã OTP. Vui lòng thử lại.");
    } finally { setBusy(false); }
  }

  async function verifyOtp() {
    if (busy || !challengeId) return;
    if (!isCompleteLookupOtp(otp)) {
      setError("Vui lòng nhập đủ 6 số của mã OTP.");
      document.getElementById("lookup-otp")?.focus();
      return;
    }
    setBusy(true); setError(null);
    try {
      const g = await api.lookupVerify({ challengeId, otp });
      const view = await api.lookupOrder(g.grant);
      // Only the granted order is ever shown; the OTP is spent.
      setGrant(g.grant); setGrantExpiresAt(g.expiresAt);
      setOrder(view); setOtp(""); setNotice(null);
      setStep("order"); setNowMs(Date.now());
    } catch (e) {
      setOtp("");
      if (e instanceof ApiError && e.code === "LOOKUP_GRANT_INVALID") expireGrant();
      else setError(e instanceof ApiError
        ? lookupErrorMessage(e.status, e.code, e.message)
        : "Chưa xác minh được mã OTP. Vui lòng thử lại.");
    } finally { setBusy(false); }
  }

  async function reloadOrder() {
    if (busy || !grant) return;
    setBusy(true); setError(null);
    try {
      setOrder(await api.lookupOrder(grant));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) expireGrant();
      else setError(e instanceof Error ? e.message : "Không tải lại được đơn. Vui lòng thử lại.");
    } finally { setBusy(false); }
  }

  function startOver() {
    setStep("request"); setCode(""); setContact(""); setOtp("");
    setChallengeId(null); setChallengeExpiresAt(null); setSends(0);
    setGrant(null); setGrantExpiresAt(null); setOrder(null);
    setFieldErrors({}); setError(null); setNotice(null);
  }

  const cooldownLeft = Math.max(0, Math.ceil((resendAtMs - nowMs) / 1000));
  const otpSecondsLeft = challengeExpiresAt ? secondsUntil(challengeExpiresAt, nowMs) : 0;
  const grantSecondsLeft = grantExpiresAt ? secondsUntil(grantExpiresAt, nowMs) : 0;

  if (step === "order" && order) {
    return (
      <section className="card order">
        {/* OTA-048: the per-second countdown stays OUT of any live
            region; only the status label is announced, once. */}
        <p className="visually-hidden" role="status">
          Đơn {order.orderCode}: {orderStatusGuidance({ ...order, confirmationComplete: Boolean(order.pnr?.trim() && order.bookedTotalPriceVnd !== null) }).label}
        </p>
        <div className="status-banner info">
          <h2>Đơn {order.orderCode} — {orderStatusGuidance({ ...order, confirmationComplete: Boolean(order.pnr?.trim() && order.bookedTotalPriceVnd !== null) }).label}</h2>
          <p>Bạn đang xem đơn ở chế độ chỉ đọc. Quyền xem còn{" "}
            <strong>{formatCountdown(grantSecondsLeft)}</strong>; hết quyền, màn hình sẽ
            tự đóng và cần nhập lại mã OTP. Mã đơn <strong>{order.orderCode}</strong> vẫn
            dùng để tra cứu lại hoặc cung cấp cho hỗ trợ.</p>
          <p><strong>Bước tiếp theo:</strong> {orderStatusGuidance({ ...order, confirmationComplete: Boolean(order.pnr?.trim() && order.bookedTotalPriceVnd !== null) }).nextStep}</p>
          {order.status === "HELD" && !isProviderPaidNotHeld(order) && (
            <p><strong>{recordedRefundBanner(order)?.notice ??
              (isProviderPaid(order)
              ? PROVIDER_PAID_NOT_TICKETED_NOTICE
              : isRecordedPayment(order)
              ? RECORDED_PAYMENT_NOT_TICKETED_NOTICE
              : HELD_NOT_PAID_NOT_TICKETED_NOTICE)}</strong></p>
          )}
          {providerPaidCancelRefundVisible(order) && (
            <p>{PROVIDER_PAID_CANCEL_REFUND_NOTICE}{" "}
              {p.config.supportChannelLabel}
              {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
              {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.</p>
          )}
        </div>
        {paymentBlockedException(order) &&
          !lookupProviderPaid(order) && !isRecordedPayment(order) && (
          <p className="alert warn" role="alert">
            Đơn đang cần bộ phận hỗ trợ kiểm tra
            {order.scheduleChanged ? " (giờ bay đã thay đổi)" : ""}
            {order.priceMismatch ? " (giá hãng xác nhận có chênh lệch)" : ""}
            {" "}— vui lòng chưa thanh toán và liên hệ {p.config.supportChannelLabel}
            {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
            {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""}.
          </p>
        )}
        {error && <p className="alert error" role="alert">{error}</p>}
        <dl className="order-facts">
          <div><dt>Mã đơn</dt><dd>{order.orderCode}</dd></div>
          <div><dt>Trạng thái</dt><dd>{order.status}</dd></div>
          {order.pnr?.trim() && (<div><dt>Mã đặt chỗ (PNR)</dt><dd>{order.pnr.trim()}
            {/* #435: reference-only note next to the PNR itself
                once a refund is recorded. */}
            {lookupPnrRefundNote(order) && (
              <><br /><span className="muted">{lookupPnrRefundNote(order)}</span></>
            )}</dd></div>)}
          <div><dt>{orderTotalLabel(order, "Tổng tiền")}</dt><dd>{formatVnd(order.totalPriceVnd)}</dd></div>
          {/* #481: fee label reference-only after recorded refund. */}
          {serviceFeeNote(p.config.serviceFeeDisplay, order.serviceFeeVnd) && (
            <div><dt>{orderTotalLabel(order, p.config.serviceFeeDisplay === "separate"
              ? "Trong đó phí dịch vụ" : "Phí dịch vụ đã gồm trong tổng")}</dt>
              <dd>{formatVnd(order.serviceFeeVnd)}</dd></div>
          )}
          {typeof order.bookedTotalPriceVnd === "number" &&
            order.bookedTotalPriceVnd !== order.totalPriceVnd && (
            <div><dt>{orderTotalLabel(order, "Tổng tiền hãng xác nhận")}</dt><dd>{formatVnd(order.bookedTotalPriceVnd)}</dd></div>
          )}
          {lookupPaymentWording(order) ? (
            <div><dt>{orderTotalLabel(order, "Thanh toán")}</dt>
              <dd>{lookupPaymentWording(order)}</dd></div>
          ) : (order.holdUntil || order.payBy) ? (
            <div><dt>{orderTotalLabel(order, "Hạn giữ / thanh toán")}</dt>
              <dd>{formatDateTimeVi((order.holdUntil ?? order.payBy) as string)}</dd></div>
          ) : order.status === "HELD" ? (
            <div><dt>{orderTotalLabel(order, "Hạn giữ / thanh toán")}</dt>
              <dd>Chưa được hãng xác nhận — vui lòng chưa thanh toán, liên hệ{" "}
                {p.config.supportChannelLabel}
                {p.config.supportPhone ? ` · ${p.config.supportPhone}` : ""}
                {p.config.supportEmail ? ` · ${p.config.supportEmail}` : ""} kèm mã đơn</dd></div>
          ) : null}
          <div><dt>Liên hệ</dt><dd>{order.contactMasked}</dd></div>
        </dl>
        {order.paymentStatus && (
          <div className="payment-box">
            <h3>{orderTotalLabel(order, "Thanh toán (chỉ xem)")}</h3>
            {lookupPaymentWording(order) &&
              (recordedRefundBanner(order) ||
                order.paymentStatus.status !== "PAID") ? (
              <p>{lookupPaymentWording(order)}.</p>
            ) : (
            <p>{paymentStatusLabel(order.paymentStatus.status)}
              {" · "}<strong>{formatVnd(order.paymentStatus.amountVnd)}</strong>
              {order.paymentStatus.status === "OPEN" && (
                <> · phiên hết hạn lúc <strong>{formatDateTimeVi(order.paymentStatus.expiresAt)}</strong></>
              )}
              {order.paymentStatus.resultAt && (
                <> · ghi nhận lúc <strong>{formatDateTimeVi(order.paymentStatus.resultAt)}</strong></>
              )}.</p>
            )}
            <p className="muted">Tra cứu chỉ để xem trạng thái thanh toán — không thanh toán
              được từ màn hình này.</p>
          </div>
        )}
        <ConfirmationPanel config={p.config} confirmation={order.confirmation}
          orderStatus={order.status}
          legs={order.legs} passengers={order.passengers} readOnly />
        <h3>{orderTotalLabel(order, "Hành trình")}</h3>
        <OfferSummary offer={order.offer} />
        {/* OTA-RT-01: same per-leg panel as the order screen (read-only
            here; the lookup view carries whatever leg fields the API
            sends, masked contact stays masked). */}
        <OrderLegsPanel legs={order.legs} offer={order.offer}
          hideHoldUntil={Boolean(recordedRefundBanner(order))}
          refundReferenceOnly={Boolean(recordedRefundBanner(order))}
          refundCodeNote={recordedRefundLegsCodeNote(order)}
          paymentBlocked={paymentBlockedException(order) && !isProviderPaid(order) &&
          !isProviderPaidNotHeld(order) && !isRecordedPayment(order)} />
        {order.passengers.length > 0 && (
          <>
            <h3>{orderTotalLabel(order, "Hành khách")}</h3>
            <ul className="passenger-list">
              {order.passengers.map((x, i) => (
                <li key={i}>{x.lastName} {x.firstName} — {PASSENGER_LABEL[x.type] ?? x.type}</li>
              ))}
            </ul>
          </>
        )}
        <div className="modal-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={reloadOrder}>
            {busy ? "Đang tải…" : "Tải lại trạng thái"}
          </button>
          <button type="button" className="btn ghost" onClick={startOver}>Tra cứu đơn khác</button>
          {/* #433: same partial-refund guard as the order screen. */}
          {newBookingActionVisible(order) && (
            <button type="button" className="btn ghost" onClick={p.onNewBooking}>Đặt chuyến mới</button>
          )}
        </div>
        <p className="muted">{lookupRefundFooterWording(order) ??
          (lookupProviderPaid(order) || isRecordedPayment(order)
          ? "Tra cứu chỉ để xem đơn — thanh toán đã được ghi nhận, vui lòng không thanh toán lại."
          : <>Tra cứu chỉ để xem đơn — thanh toán/giữ chỗ vẫn thực hiện trên
            thiết bị đã đặt vé hoặc qua {p.config.supportChannelLabel}.</>)}</p>
      </section>
    );
  }

  return (
    <section className="card lookup-card">
      <h2>Tra cứu đơn hàng</h2>
      <p className="muted">Đổi thiết bị hoặc mất phiên đặt vé? Nhập mã đơn (hoặc mã đặt chỗ
        PNR) cùng email/số điện thoại đã dùng khi đặt, chúng tôi sẽ gửi mã OTP để xác minh.</p>
      {notice && <p className="alert warn" role="status">{notice}</p>}
      {error && <p className="alert error" role="alert">{error}</p>}
      {step === "request" && (
        <form onSubmit={(e) => { e.preventDefault(); void requestOtp(false); }} noValidate>
          <div className="field">
            <label htmlFor="lookup-code">Mã đơn hoặc mã đặt chỗ (PNR)</label>
            <input id="lookup-code" value={code} autoComplete="off"
              autoCapitalize="characters" enterKeyHint="next" spellCheck={false}
              aria-invalid={!!fieldErrors.code}
              aria-describedby={fieldErrors.code ? "lookup-code-error" : undefined}
              onChange={(e) => setCode(e.target.value.toUpperCase())} />
            {fieldErrors.code && (
              <p className="field-error" id="lookup-code-error" role="alert">{fieldErrors.code}</p>
            )}
          </div>
          <div className="field">
            <label htmlFor="lookup-contact">Email hoặc số điện thoại liên hệ</label>
            <input id="lookup-contact" value={contact} autoComplete="email"
              autoCapitalize="none" spellCheck={false} enterKeyHint="done"
              aria-invalid={!!fieldErrors.contact}
              aria-describedby={fieldErrors.contact ? "lookup-contact-error" : undefined}
              onChange={(e) => setContact(e.target.value)} />
            {fieldErrors.contact && (
              <p className="field-error" id="lookup-contact-error" role="alert">{fieldErrors.contact}</p>
            )}
          </div>
          <div className="modal-actions">
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? "Đang gửi…" : "Gửi mã OTP"}
            </button>
            <button type="button" className="btn ghost" onClick={p.onNewBooking}>Đặt chuyến mới</button>
          </div>
        </form>
      )}
      {step === "otp" && (
        <form onSubmit={(e) => { e.preventDefault(); void verifyOtp(); }} noValidate>
          <p>Mã OTP (nếu thông tin khớp) được gửi tới{" "}
            <strong>{maskLookupContactInput(contact)}</strong>.
            {otpSecondsLeft > 0
              ? <> Mã còn hiệu lực <strong>{formatCountdown(otpSecondsLeft)}</strong>.</>
              : <> Mã đã hết hiệu lực — vui lòng gửi lại mã mới.</>}
          </p>
          <div className="field">
            <label htmlFor="lookup-otp">Mã OTP 6 số</label>
            <input id="lookup-otp" value={otp} inputMode="numeric" autoComplete="one-time-code"
              pattern="[0-9]*" enterKeyHint="done"
              onChange={(e) => setOtp(normalizeLookupOtpInput(e.target.value))} />
          </div>
          <div className="modal-actions">
            <button type="submit" className="btn primary" disabled={busy || !isCompleteLookupOtp(otp)}>
              {busy ? "Đang xác minh…" : "Xem đơn hàng"}
            </button>
            <button type="button" className="btn ghost"
              disabled={busy || !canResendLookupOtp(sends, cooldownLeft)}
              onClick={() => void requestOtp(true)}>
              {sends >= LOOKUP_MAX_SENDS
                ? "Đã đạt giới hạn gửi mã, thử lại sau 15 phút"
                : cooldownLeft > 0
                  ? `Gửi lại mã sau ${cooldownLeft} giây`
                  : "Gửi lại mã OTP"}
            </button>
            <button type="button" className="btn ghost" onClick={startOver}>
              Nhập mã đơn khác
            </button>
          </div>
          <p className="muted">Gửi lại sẽ làm mã OTP cũ mất hiệu lực. Không chia sẻ mã OTP
            với bất kỳ ai, kể cả nhân viên hỗ trợ.</p>
        </form>
      )}
    </section>
  );
}
