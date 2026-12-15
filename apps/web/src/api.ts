import type {
  Airport, CabinClass, ContactInput, LookupChallenge, LookupGrant, LookupOrderView,
  Offer, Order, PassengerCounts, PassengerInput, PaymentStatusResponse,
  PaymentTransaction, Quote, Scenario, SearchResult,
  AgencyRefundOutcome, SupportAgencyRefundResponse,
  SupportNote, SupportOrder, SupportOrderDetail, SupportRefundReason,
  SupportRefundResponse, SupportTicketingResponse, TripType,
} from "./types.js";

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message); this.status = status; this.code = code;
  }
}

/** OTA-008: one error convention for every API call. Server payloads
 *  are untrusted shape-wise: a non-string message/code must never reach
 *  React (rendering an object crashes the screen) or comparisons. */
export function apiErrorFromResponse(status: number, data: unknown): ApiError {
  const rec = (data && typeof data === "object") ? data as Record<string, unknown> : null;
  const message = [rec?.message, rec?.error]
    .find((v): v is string => typeof v === "string" && v.trim().length > 0);
  const code = typeof rec?.code === "string" && rec.code ? rec.code : undefined;
  return new ApiError(status, message ?? `Máy chủ trả lỗi ${status}. Vui lòng thử lại.`, code);
}

/** OTA-008: a 2xx whose body is empty / not JSON is a broken response,
 *  not a successful `null` the caller then dereferences. Every endpoint
 *  this client calls answers JSON. */
export function requireJsonData<T>(_status: number, data: unknown): T {
  if (data === null || data === undefined) {
    throw new ApiError(502, "Máy chủ trả dữ liệu không đọc được. Vui lòng thử lại.", "BAD_RESPONSE");
  }
  return data as T;
}

/** OTA-008: no request may hang forever behind a spinner. The abort is
 *  client-side only — the server may still have applied a write — so a
 *  timeout is reported as an unclear outcome, never as a clean failure
 *  that invites a blind duplicate retry. */
export const API_TIMEOUT_MS = 30_000;

/** QA #144: the timeout covers reading the body too, not just the
 *  headers — a response that stalls mid-body must surface as TIMEOUT,
 *  never hang behind a spinner or leak a raw AbortError. */
async function fetchJsonWithTimeout(
  path: string, init: RequestInit,
): Promise<{ status: number; ok: boolean; data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const res = await fetch(path, { ...init, signal: controller.signal });
    const text = await res.text();
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* giữ null */ }
    return { status: res.status, ok: res.ok, data };
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      throw new ApiError(0,
        "Máy chủ phản hồi quá lâu nên chưa rõ kết quả. Kiểm tra trạng thái đơn trước khi thử lại thao tác giữ chỗ/thanh toán.",
        "TIMEOUT");
    }
    throw new ApiError(0, "Không kết nối được tới máy chủ. Vui lòng kiểm tra mạng và thử lại.");
  } finally {
    clearTimeout(timer);
  }
}

// CSRF token for the guest session, issued by GET /api/v1/session and
// required on every POST /api/v1/* (header x-csrf-token). Cached in
// memory only; refreshed once + retried once on an explicit CSRF 403.
let csrfToken: string | null = null;
let csrfRefresh: Promise<string | null> | null = null;

// OTA-058: server-clock offset learned from GET /session (and the
// payment-status read, which also carries serverTime). Countdowns
// (payment session expiry) must follow the server clock — a device
// clock minutes off would otherwise show a live session as expired
// or, worse, an expired one as payable. Null until first learned;
// serverNowMs then falls back to the device clock.
let serverOffsetMs: number | null = null;
function noteServerTime(data: unknown): void {
  const serverTime = (data as { serverTime?: unknown } | null)?.serverTime;
  if (typeof serverTime !== "string") return;
  const at = new Date(serverTime).getTime();
  if (!Number.isNaN(at)) serverOffsetMs = at - Date.now();
}
/** Current time on the server clock (device clock until learned). */
export function serverNowMs(): number {
  return Date.now() + (serverOffsetMs ?? 0);
}

function refreshCsrfToken(): Promise<string | null> {
  csrfRefresh ??= (async () => {
    try {
      const { data } = await fetchJsonWithTimeout("/api/v1/session", { credentials: "include" }) as
        { data: { csrfToken?: string } | null };
      csrfToken = typeof data?.csrfToken === "string" ? data.csrfToken : null;
      noteServerTime(data);
    } catch {
      csrfToken = null;
    } finally {
      csrfRefresh = null;
    }
    return csrfToken;
  })();
  return csrfRefresh;
}

async function request<T>(path: string, init?: RequestInit, csrfRetried = false): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const isPost = method === "POST" && path.startsWith("/api/v1/");
  if (isPost && !csrfToken) await refreshCsrfToken();
  const res = await fetchJsonWithTimeout(path, {
    credentials: "include",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(isPost && csrfToken ? { "x-csrf-token": csrfToken } : {}),
      ...((init?.headers ?? {}) as Record<string, string>),
    },
  });
  const { data } = res;
  if (!res.ok) {
    const rawCode = (data as { code?: unknown } | null)?.code;
    const code = typeof rawCode === "string" ? rawCode : undefined;
    // Session rotated/expired server-side: refresh the token and retry
    // exactly once — only for an explicit CSRF rejection, never for
    // other 403s or business errors (avoids duplicate orders/books).
    if (isPost && !csrfRetried && res.status === 403 && code === "CSRF_FAILED") {
      csrfToken = null;
      await refreshCsrfToken();
      return request<T>(path, init, true);
    }
    throw apiErrorFromResponse(res.status, data);
  }
  if (path === "/api/v1/session") {
    const token = (data as { csrfToken?: string } | null)?.csrfToken;
    if (typeof token === "string") csrfToken = token;
    noteServerTime(data);
  }
  if (path.endsWith("/payment-status")) noteServerTime(data);
  return requireJsonData<T>(res.status, data);
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `key-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export const api = {
  session: () => request<{ sessionId: string; csrfToken: string; serverTime: string }>("/api/v1/session"),
  airports: async (q: string): Promise<Airport[]> => {
    const data = await request<Airport[] | { airports: Airport[] }>(
      `/api/v1/airports?q=${encodeURIComponent(q)}`);
    return Array.isArray(data) ? data : (data.airports ?? []);
  },
  createSearch: (body: {
    origin: string; destination: string; departureDate: string;
    passengers: PassengerCounts; scenario: Scenario;
    /** OTA-021: cabin + direct-only criteria from the search form. */
    cabinClass?: CabinClass; directOnly?: boolean;
    /** OTA-RT-01: trip type; returnDate is sent only for RT. */
    tripType?: TripType; returnDate?: string;
  }) => request<{
    searchId: string; status?: string; offers?: Offer[];
    tripType?: TripType; returnDate?: string | null;
  }>("/api/v1/flight-searches", {
    method: "POST", body: JSON.stringify(body),
  }),
  getSearch: (searchId: string) =>
    request<SearchResult>(`/api/v1/flight-searches/${encodeURIComponent(searchId)}`),
  createQuote: (body: { searchId: string; offerId: string; packageId: string }) =>
    request<Quote>("/api/v1/flight-quotes", { method: "POST", body: JSON.stringify(body) }),
  acceptQuote: (quoteId: string) =>
    request<Quote>(`/api/v1/flight-quotes/${encodeURIComponent(quoteId)}/accept`, { method: "POST", body: "{}" }),
  createOrder: (body: {
    quoteId: string; passengers: PassengerInput[]; contact: ContactInput; acceptedTerms: true;
    /** OTA-019: total the checkout screen showed the customer; the server
     *  blocks the order (422 TOTAL_MISMATCH) if it no longer matches. */
    expectedTotalPriceVnd?: number;
  }, idempotencyKey: string) => request<Order>("/api/v1/orders", {
    method: "POST", body: JSON.stringify(body), headers: { "Idempotency-Key": idempotencyKey },
  }),
  bookOrder: (orderId: string, idempotencyKey: string) =>
    request<Order>(`/api/v1/orders/${encodeURIComponent(orderId)}/book`, {
      method: "POST", body: "{}", headers: { "Idempotency-Key": idempotencyKey },
    }),
  getOrder: (orderId: string) =>
    request<Order>(`/api/v1/orders/${encodeURIComponent(orderId)}`),
  // #171: customer reports the QR was scanned — queue a provider
  // re-read (retrieve). The API only queues; the worker applies the
  // provider state, so this never re-sends Book or charges anything.
  // Poll GET /orders/:id afterwards for the applied PNR/status.
  requestRetrieve: (orderId: string) =>
    request<{ retrieveId: string; orderId: string; status: string }>(
      `/api/v1/orders/${encodeURIComponent(orderId)}/retrieve`,
      { method: "POST", body: "{}" },
    ),
  // OTA-058: open (or reuse) the payment session. Body is empty on
  // purpose — the amount is the server-side order snapshot, the
  // client never sends one. Reuse returns the same OPEN transaction
  // (with its redirectUrl), which is how a reloaded tab gets the
  // gateway link back.
  createPaymentTransaction: (orderId: string) =>
    request<PaymentTransaction>(
      `/api/v1/orders/${encodeURIComponent(orderId)}/payment-transactions`,
      { method: "POST", body: "{}" },
    ),
  // OTA-058: minimised status read (no redirect/gateway refs). This
  // server answer is the ONLY thing that may report PAID — a
  // gateway return URL parameter never does.
  getPaymentStatus: (orderId: string) =>
    request<PaymentStatusResponse>(
      `/api/v1/orders/${encodeURIComponent(orderId)}/payment-status`,
    ),
  // OTA-046: cross-device lookup over OTA-040. The challenge response
  // is intentionally identical for match/no-match; the grant is a
  // short-lived read-only token the caller keeps in memory only.
  lookupChallenge: (body: { code: string; contact: string }) =>
    request<LookupChallenge>("/api/v1/order-lookup/challenges", {
      method: "POST", body: JSON.stringify(body),
    }),
  lookupVerify: (body: { challengeId: string; otp: string }) =>
    request<LookupGrant>("/api/v1/order-lookup/verify", {
      method: "POST", body: JSON.stringify(body),
    }),
  lookupOrder: (grant: string) =>
    request<LookupOrderView>("/api/v1/order-lookup/order", {
      headers: { "x-lookup-grant": grant },
    }),
};

/** POST tạo search (202) rồi poll GET tới khi có offers / trạng thái kết thúc. */
export async function searchFlights(body: Parameters<typeof api.createSearch>[0]): Promise<SearchResult> {
  const created = await api.createSearch(body);
  if (created.offers) return {
    searchId: created.searchId, status: created.status ?? "COMPLETED",
    offers: created.offers,
    // OTA-RT-01: keep the echoed trip type/return date either way.
    tripType: created.tripType ?? body.tripType,
    returnDate: created.returnDate ?? (body.tripType === "RT" ? body.returnDate ?? null : null),
  };
  const deadline = Date.now() + 20_000;
  for (;;) {
    const result = await api.getSearch(created.searchId);
    const done = ["COMPLETED", "READY", "DONE", "SUCCEEDED"].includes((result.status ?? "").toUpperCase());
    if (done || (result.offers && result.offers.length > 0)) return { ...result, offers: result.offers ?? [] };
    if (["FAILED", "ERROR"].includes((result.status ?? "").toUpperCase()))
      throw new ApiError(502, "Tìm chuyến thất bại. Vui lòng thử lại.");
    if (Date.now() > deadline) return { ...result, offers: result.offers ?? [] };
    await new Promise((r) => setTimeout(r, 800));
  }
}

/** OTA-047: support console calls (OTA-042 API). Staff authenticate
 *  with a bearer token the caller keeps in memory only — deliberately
 *  NOT the guest session cookie/CSRF flow above, and the token never
 *  goes into the URL, storage, or any error message.
 *
 *  OTA-060: recordRefund / issueTicket / reconcileTicketing call the
 *  OTA-055/056 endpoints, which exist only while the matching fake
 *  mode is enabled server-side (otherwise 404) and only for the case
 *  assignee or a lead. Recording a refund moves no money; issuing is
 *  the fake provider. There is still no collect-payment or re-book
 *  call here. */
async function supportRequest<T>(
  token: string, path: string, init?: RequestInit,
): Promise<T> {
  const res = await fetchJsonWithTimeout(path, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...((init?.headers ?? {}) as Record<string, string>),
      },
  });
  if (!res.ok) throw apiErrorFromResponse(res.status, res.data);
  return requireJsonData<T>(res.status, res.data);
}

const supportOrderPath = (orderId: string) =>
  `/api/v1/support/orders/${encodeURIComponent(orderId)}`;

export const supportApi = {
  /** `query` comes from buildSupportQuery (logic.ts) — allowed criteria only. */
  search: (token: string, query: string) =>
    supportRequest<{ orders: SupportOrder[]; count: number }>(
      token, `/api/v1/support/orders?${query}`),
  get: (token: string, orderId: string) =>
    supportRequest<SupportOrderDetail>(token, supportOrderPath(orderId)),
  claim: (token: string, orderId: string) =>
    supportRequest<{ orderId: string; assignee: string | null; previousAssignee: string | null }>(
      token, `${supportOrderPath(orderId)}/claim`, { method: "POST", body: "{}" }),
  release: (token: string, orderId: string) =>
    supportRequest<{ orderId: string; assignee: string | null; previousAssignee: string | null }>(
      token, `${supportOrderPath(orderId)}/release`, { method: "POST", body: "{}" }),
  addNote: (token: string, orderId: string, body: string) =>
    supportRequest<{ note: SupportNote }>(
      token, `${supportOrderPath(orderId)}/notes`,
      { method: "POST", body: JSON.stringify({ body }) }),
  sync: (token: string, orderId: string) =>
    supportRequest<{ retrieveId: string; orderId: string; status: string }>(
      token, `${supportOrderPath(orderId)}/sync`, { method: "POST", body: "{}" }),
  /** OTA-060/055: record refund evidence (recordedOnly — no transfer).
   *  The Idempotency-Key comes from the caller's keeper so a retry of
   *  the same form content replays instead of double-recording. */
  recordRefund: (
    token: string, orderId: string,
    body: {
      paymentTransactionId: string; amountVnd: number;
      reason: SupportRefundReason; evidenceRef: string;
    },
    idempotencyKey: string,
  ) => supportRequest<SupportRefundResponse>(
    token, `${supportOrderPath(orderId)}/payment-refunds`,
    {
      method: "POST", body: JSON.stringify(body),
      headers: { "Idempotency-Key": idempotencyKey },
    }),
  /** #171: record a manual agency refund outcome (recordedOnly —
   *  no cancel/refund API exists, no money moves). */
  recordAgencyRefund: (
    token: string, orderId: string,
    body: { outcome: AgencyRefundOutcome; amountVnd: number; evidenceRef: string },
  ) => supportRequest<SupportAgencyRefundResponse>(
    token, `${supportOrderPath(orderId)}/agency-refunds`,
    { method: "POST", body: JSON.stringify(body) }),
  /** OTA-060/056: initiate fake ticket issuance (single initiator
   *  server-side; UNKNOWN must be reconciled, never re-issued). */
  issueTicket: (
    token: string, orderId: string, paymentTransactionId: string,
    idempotencyKey: string,
  ) => supportRequest<SupportTicketingResponse>(
    token, `${supportOrderPath(orderId)}/ticketing`,
    {
      method: "POST", body: JSON.stringify({ paymentTransactionId }),
      headers: { "Idempotency-Key": idempotencyKey },
    }),
  /** OTA-060/056: query the fake provider for an UNKNOWN attempt. */
  reconcileTicketing: (token: string, orderId: string, attemptId: string) =>
    supportRequest<SupportTicketingResponse>(
      token, `${supportOrderPath(orderId)}/ticketing/reconcile`,
      { method: "POST", body: JSON.stringify({ attemptId }) }),
};
