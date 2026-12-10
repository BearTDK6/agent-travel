import type {
  Airport, ContactInput, Offer, Order, PassengerCounts, PassengerInput, Quote, Scenario, SearchResult,
} from "./types.js";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: "include",
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
      ...init,
    });
  } catch {
    throw new ApiError(0, "Không kết nối được tới máy chủ. Vui lòng kiểm tra mạng và thử lại.");
  }
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* giữ null */ }
  if (!res.ok) {
    const msg = (data as { message?: string; error?: string } | null)?.message
      ?? (data as { error?: string } | null)?.error
      ?? `Máy chủ trả lỗi ${res.status}. Vui lòng thử lại.`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `key-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export const api = {
  session: () => request<{ sessionId: string; serverTime: string }>("/api/v1/session"),
  airports: async (q: string): Promise<Airport[]> => {
    const data = await request<Airport[] | { airports: Airport[] }>(
      `/api/v1/airports?q=${encodeURIComponent(q)}`);
    return Array.isArray(data) ? data : (data.airports ?? []);
  },
  createSearch: (body: {
    origin: string; destination: string; departureDate: string;
    passengers: PassengerCounts; scenario: Scenario;
  }) => request<{ searchId: string; status?: string; offers?: Offer[] }>("/api/v1/flight-searches", {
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
  }, idempotencyKey: string) => request<Order>("/api/v1/orders", {
    method: "POST", body: JSON.stringify(body), headers: { "Idempotency-Key": idempotencyKey },
  }),
  bookOrder: (orderId: string, idempotencyKey: string) =>
    request<Order>(`/api/v1/orders/${encodeURIComponent(orderId)}/book`, {
      method: "POST", body: "{}", headers: { "Idempotency-Key": idempotencyKey },
    }),
  getOrder: (orderId: string) =>
    request<Order>(`/api/v1/orders/${encodeURIComponent(orderId)}`),
};

/** POST tạo search (202) rồi poll GET tới khi có offers / trạng thái kết thúc. */
export async function searchFlights(body: Parameters<typeof api.createSearch>[0]): Promise<SearchResult> {
  const created = await api.createSearch(body);
  if (created.offers) return { searchId: created.searchId, status: created.status ?? "COMPLETED", offers: created.offers };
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
