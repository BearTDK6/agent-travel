/**
 * OTA-041 (TC-30): transactional notifications + hold-expiry reminders
 * through a durable outbox (see docs/notifications.md).
 *
 * Rules that shape this module:
 *  - Enqueue happens in the SAME transaction as the order state change
 *    (hold.ts calls enqueueNotification before COMMIT), and
 *    notification_outbox.dedupe_key UNIQUE makes re-runs/restarts
 *    unable to queue the same event twice.
 *  - Sending is a separate step with bounded retries. A send failure
 *    only updates the outbox row — it never changes the order.
 *  - The reminder is re-checked at send time: it goes out only while
 *    the order is still HELD and the hold deadline is still ahead.
 *    Expired, ticketed (any future non-HELD status) or otherwise moved
 *    orders get SKIPPED, never reminded.
 *  - Templates receive masked facts only (masked order code, route,
 *    departure, total, deadline). No PNR, hold code, contact or
 *    passenger data ever reaches renderNotification, so the email
 *    cannot leak it. Brand/support wording is read from SystemConfig
 *    at send time (PO decision: no hard-coded brand).
 *  - No real email/SMS provider is connected yet (needs:external).
 *    NOTIFY_MODE=fake (default) uses FakeNotificationSender, which
 *    logs only kind + masked destination. A real provider implements
 *    NotificationSender and replaces it — nothing else changes.
 *  - The OTA-040 order-lookup OTP queue is drained here too, through
 *    the same sender seam: expired OTPs are never sent, and the
 *    encrypted destination/OTP are cleared once sent or expired.
 *
 * Destination/OTP decryption mirrors apps/api/src/pii.ts (enc:v1:
 * AES-256-GCM, PII_ENCRYPTION_KEY) — the worker owns no api code, the
 * same reason hold.ts mirrors roundToThousand. Keep the two in sync.
 *
 * OTA-057 (#58): TICKET_ISSUED rows are queued by the API store in
 * the TICKETED transaction (dedupe per ticket version = ticketing
 * attempt id); this worker only sends them. The signed itinerary
 * link is minted HERE, at send time, and never stored — the outbox
 * payload/dedupe key carry no token, and the fake sender logs only
 * kind + masked destination, so the raw link exists solely in the
 * message handed to the sender seam. At send time the order must
 * still be TICKETED on the same ticket version, else SKIPPED.
 * Token minting mirrors apps/api/src/itinerary.ts — keep in sync
 * (secret resolution, TTL, token format) or every emailed link
 * fails verification on the API (generic 404, fail closed).
 */
import { createDecipheriv, createHmac, randomUUID } from "node:crypto";
import type { Db, DbClient } from "./hold.js";

/**
 * OTA-068 (#69): a sender/provider error message is stored in
 * notification_outbox.last_error. It must never persist a
 * destination, itinerary link, OTP or credential the provider
 * echoed back — scrub before storing (mirrors the API redactText).
 */
export function scrubStoredError(message: string): string {
  return message
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, "[REDACTED]")
    .replace(/\/itinerary\/[^\s/]+/g, "/itinerary/[REDACTED]")
    .replace(/\bv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.\d+\.[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(otp|pnr|pin|cvv|token|secret|password|api[-_ ]?key|secret[-_ ]?key|access[-_ ]?key|private[-_ ]?key|authorization|cookie|grant|signature|verification[-_ ]?code|passcode)\b\s*[:=]\s*[^\s,;]+/gi,
      "$1=[REDACTED]",
    )
    // QA #129: labelled codes without a separator ("OTP 654321").
    .replace(/\b(otp|pin|verification code|passcode)\s+\d{4,8}\b/gi, "$1=[REDACTED]")
    .replace(/enc:v1:[A-Za-z0-9+/=]+/g, "[REDACTED]")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[REDACTED]")
    // Card-like / VN phone with separators (mirrors API redactText;
    // QA #129 found the worker copy missing these).
    .replace(/\b(?:\d[ -]?){12,18}\d\b/g, "[REDACTED]")
    .replace(/(?:\+84|0)(?:[ .-]?\d){8,10}\b/g, "[REDACTED]")
    .replace(/\b\d{9,}\b/g, "[REDACTED]");
}

export type NotificationKind =
  | "ORDER_HELD"
  | "ORDER_REJECTED"
  | "ORDER_EXPIRED"
  | "HOLD_EXPIRY_REMINDER"
  /** OTA-043: one direction held, the other refused — payment stopped. */
  | "ORDER_PARTIAL"
  /** OTA-043: provider moved the departure — payment stopped. */
  | "SCHEDULE_CHANGED"
  /** OTA-044: confirmed total after hold != accepted — payment stopped. */
  | "PRICE_MISMATCH"
  /** #171: provider already took the money (QR paid) and the order is
   *  HELD with a PNR — confirm receipt, never invite a second payment
   *  (ORDER_HELD / HOLD_EXPIRY_REMINDER wording would). */
  | "PROVIDER_PAID_HELD"
  /** #171: provider already took the money (QR paid) but the hold is
   *  NOT confirmed yet — AWAITING_PAYMENT, or HELD without a PNR.
   *  Confirm receipt, never invite a second payment, never claim a
   *  hold/PNR that does not exist. (REJECTED/PARTIAL/EXPIRED and the
   *  blocked-payment kinds already carry provider-paid variants.) */
  | "PROVIDER_PAID_NOT_HELD"
  /** #171: Airdata draft awaiting QR payment — no PNR/hold yet. The
   *  notice only points back to the OTP order lookup where the QR
   *  lives; the QR/bank details themselves never enter the email. */
  | "AWAITING_PAYMENT_QR"
  /** OTA-057: ticket issued — itinerary link email, queued by the
   *  API in the TICKETED transaction, one row per ticket version. */
  | "TICKET_ISSUED";

/** Reminder goes out this long before hold_until. */
export const REMINDER_LEAD_MS = 30 * 60 * 1000;
/** Bounded send retries; after this the row is FAILED (order untouched). */
export const MAX_SEND_ATTEMPTS = 5;
/** First retry delay; doubles per attempt (30s, 60s, 120s, 240s). */
export const SEND_RETRY_BASE_MS = 30_000;

/** #125: a SENDING claim older than this is abandoned (worker died
 *  after claim-commit, possibly after send) and may be reclaimed —
 *  re-sent with the same idempotency key, never a new one. */
export const STALE_SENDING_MS = 60_000;

export function sendRetryDelayMs(attempt: number): number {
  return Math.min(SEND_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1), 240_000);
}

/** Masked facts the template may see — nothing identifying. */
export interface NotificationPayload {
  maskedOrderCode: string;
  route: string;
  departureAt: string | null;
  totalPriceVnd: number;
  holdUntil: string | null;
  /** OTA-057 (TICKET_ISSUED only): ticket version = verified
   *  ticketing attempt id. The send-time guard compares it with
   *  the order's current TICKETED attempt and binds it into the
   *  signed link minted at send time. Never a token. */
  attemptId?: string;
  /** OTA-057 (TICKET_ISSUED only): masked documents, ***last4. */
  documentsMasked?: string[];
  /** #171: provider already took the money (QR paid) when this row
   *  was queued. Templates whose unpaid wording says "not charged
   *  yet / do not pay yet / book again" switch to a paid variant:
   *  confirm receipt, never pay or book again, support follows up,
   *  cancel/refund manual through the agency. At send time this is
   *  OR-merged with the order's current provider_payment_status —
   *  payment may land after queueing, and the safe direction never
   *  falls back to "you have not been charged". */
  providerPaid?: boolean;
  /** #171/#331: gateway money already recorded for this order
   *  (payment_transactions PAID/LATE_PAID/REFUNDED) when queued.
   *  Same contract as providerPaid for wording: pay-now templates
   *  are skipped at send time and the "not charged yet" variants
   *  switch to the recorded-payment variant. OR-merged at send
   *  time with the order's current transactions. */
  recordedPayment?: boolean;
  /** #361: manual agency refund already recorded by support
   *  (`[agency-refund] outcome=REFUNDED` notes, #349) when queued.
   *  Templates must not keep inviting a manual cancel/refund or
   *  forbid rebooking once the refund is recorded. Captured at
   *  enqueue and max/OR-merged at send time like providerPaid —
   *  the refund may be recorded after queueing. Only ever set on
   *  the agency rail (provider-paid, no gateway money, #355). */
  agencyRefundedTotalVnd?: number;
  /** #361: recorded agency refund covers the agency-held sum
   *  (booked ?? total, mirror of the API confirmation stage). */
  agencyRefundFullyRecorded?: boolean;
  /** #383: gateway refund already recorded by support
   *  (`payment_refunds`, OTA-055) when queued. Same contract as
   *  the agency refund above, on the gateway rail: templates must
   *  not keep inviting a cancel/refund or forbid rebooking once
   *  the refund is recorded, and the wording must stay on the
   *  gateway/bank rail — never claim the agency holds the money.
   *  Captured at enqueue and max/OR-merged at send time. Only
   *  ever set when gateway money was recorded. */
  gatewayRefundedTotalVnd?: number;
  /** #383: recorded gateway refund covers the recorded gateway
   *  sum (PAID/LATE_PAID/REFUNDED transactions). */
  gatewayRefundFullyRecorded?: boolean;
}

export interface OutboundMessage {
  kind: NotificationKind | "ORDER_LOOKUP_OTP";
  channel: string;
  destination: string;
  subject: string;
  body: string;
  /**
   * #125 two-phase outbox: stable key for this logical message
   * (notification dedupe_key / OTP outbox id). The claim commits
   * BEFORE send, so a crash after send replays with the SAME key —
   * a real provider adapter MUST honour it (dedupe server-side) for
   * exactly-once effect; without that, replay is at-least-once.
   */
  idempotencyKey: string;
}

export interface NotificationSender {
  send(message: OutboundMessage): Promise<void>;
}

/** a***@example.com / 090***456 — safe for logs. */
export function maskDestination(destination: string): string {
  const at = destination.indexOf("@");
  if (at > 0) return `${destination[0]}***${destination.slice(at)}`;
  if (destination.length > 6) {
    return `${destination.slice(0, 3)}***${destination.slice(-3)}`;
  }
  return "***";
}

/** OTA123456 -> OTA•••56: recognisable to the customer, useless for lookup. */
export function maskOrderCode(orderCode: string): string {
  if (orderCode.length <= 5) return "***";
  return `${orderCode.slice(0, 3)}•••${orderCode.slice(-2)}`;
}

/**
 * Fake sender for demo/dev: records nothing sensitive, logs only the
 * kind and masked destination. Tests inject their own sender (or this
 * one and inspect `sent`).
 */
export class FakeNotificationSender implements NotificationSender {
  readonly sent: OutboundMessage[] = [];
  private readonly deliveredKeys = new Set<string>();

  async send(message: OutboundMessage): Promise<void> {
    // Model a provider that honours the idempotency key: a replay
    // after a crash-after-send is acknowledged, not delivered twice.
    if (this.deliveredKeys.has(message.idempotencyKey)) return;
    this.deliveredKeys.add(message.idempotencyKey);
    this.sent.push(message);
    console.log(
      `[worker] notify(fake) kind=${message.kind} channel=${message.channel} to=${maskDestination(message.destination)}`,
    );
  }
}

export function senderFromEnv(env: NodeJS.ProcessEnv = process.env): NotificationSender {
  const mode = (env.NOTIFY_MODE ?? "fake").trim().toLowerCase();
  if (mode === "fake") return new FakeNotificationSender();
  throw new Error(
    `NOTIFY_MODE=${mode} is not connected yet (no real email/SMS provider); use fake`,
  );
}

/* ---- enc:v1: decryption, mirrored from apps/api/src/pii.ts ---- */

const PII_CIPHER_PREFIX = "enc:v1:";
const DEV_FALLBACK_KEY = Buffer.from("ota-demo-dev-only-pii-key-000000", "utf8");

function piiKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env.PII_ENCRYPTION_KEY?.trim();
  if (!raw) {
    // OTA-068 (#69): mirror apps/api/src/pii.ts — production must
    // not decrypt customer PII/OTPs with the public dev fallback key.
    if (env.NODE_ENV === "production") {
      throw new Error(
        "PII_ENCRYPTION_KEY is required when NODE_ENV=production " +
          "(refusing to decrypt customer PII with the public dev fallback key)",
      );
    }
    return DEV_FALLBACK_KEY;
  }
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("PII_ENCRYPTION_KEY must be base64 of 32 bytes");
  return key;
}

/** Fail fast at worker startup (called from main), like the
 *  itinerary-link assert, so a production worker without the PII
 *  key never starts polling. */
export function assertPiiKeyConfigured(
  env: NodeJS.ProcessEnv = process.env,
): void {
  piiKey(env);
}

export function decryptField(value: string): string {
  if (value === "") return "";
  if (!value.startsWith(PII_CIPHER_PREFIX)) {
    throw new Error("value is not in enc:v1 format (plaintext at rest?)");
  }
  const raw = Buffer.from(value.slice(PII_CIPHER_PREFIX.length), "base64");
  if (raw.length < 12 + 16 + 1) throw new Error("ciphertext too short");
  const decipher = createDecipheriv("aes-256-gcm", piiKey(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

/* ---- OTA-057 itinerary link minting, mirrored from
 * apps/api/src/itinerary.ts — keep secret resolution, TTL bounds
 * and the token format in sync with the API verifier. ---- */

const ITINERARY_DEV_PLACEHOLDER = "dev-only-not-a-real-secret-change-me";
export const ITINERARY_LINK_DEFAULT_TTL_HOURS = 72;
export const ITINERARY_LINK_MAX_TTL_HOURS = 720;

function itineraryLinkSecret(env: NodeJS.ProcessEnv): string {
  const secret =
    env.ITINERARY_LINK_SECRET?.trim() || env.SESSION_SECRET?.trim();
  if (secret) return secret;
  if (env.NODE_ENV === "production") {
    throw new Error(
      "ITINERARY_LINK_SECRET (or SESSION_SECRET) is required when " +
        "NODE_ENV=production (refusing to sign itinerary links with " +
        "the public dev placeholder, see OTA-057)",
    );
  }
  return ITINERARY_DEV_PLACEHOLDER;
}

function itineraryLinkTtlMs(env: NodeJS.ProcessEnv): number {
  const raw = env.ITINERARY_LINK_TTL_HOURS?.trim();
  if (!raw) return ITINERARY_LINK_DEFAULT_TTL_HOURS * 3600_000;
  const hours = Number(raw);
  if (
    !Number.isInteger(hours) ||
    hours < 1 ||
    hours > ITINERARY_LINK_MAX_TTL_HOURS
  ) {
    throw new Error(
      `ITINERARY_LINK_TTL_HOURS must be an integer 1..${ITINERARY_LINK_MAX_TTL_HOURS} ` +
        `(got "${raw}")`,
    );
  }
  return hours * 3600_000;
}

function itineraryLinkBaseUrl(env: NodeJS.ProcessEnv): string | null {
  const raw = env.ITINERARY_LINK_BASE_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("ITINERARY_LINK_BASE_URL must be a valid http(s) URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("ITINERARY_LINK_BASE_URL must be a valid http(s) URL");
  }
  return raw.replace(/\/+$/, "");
}

/** Fail fast at worker startup (called from main) so a production
 *  worker without a signing secret never mints placeholder links. */
export function assertItineraryLinkConfigured(
  env: NodeJS.ProcessEnv = process.env,
): void {
  itineraryLinkSecret(env);
  itineraryLinkTtlMs(env);
  itineraryLinkBaseUrl(env);
}

export interface MintedItineraryLink {
  /** Full URL when ITINERARY_LINK_BASE_URL is set, else the path. */
  link: string;
  expiresAt: string;
}

/**
 * Mint the signed itinerary link for one ticket version at send
 * time. The raw token is returned only to the caller building the
 * outbound message — never logged, never written back to the
 * outbox. Each send attempt mints a fresh expiry; the dedupe key
 * still guarantees one queued row per version.
 */
export function mintItineraryLink(
  orderId: string,
  attemptId: string,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): MintedItineraryLink {
  const expiresAt = new Date(now.getTime() + itineraryLinkTtlMs(env));
  const expSeconds = Math.floor(expiresAt.getTime() / 1000);
  const sig = createHmac("sha256", itineraryLinkSecret(env))
    .update(`itinerary:v1:${orderId}:${attemptId}:${expSeconds}`)
    .digest("base64url");
  const token = `v1.${orderId}.${attemptId}.${expSeconds}.${sig}`;
  const path = `/api/v1/itinerary/${token}`;
  const base = itineraryLinkBaseUrl(env);
  return {
    link: base ? `${base}${path}` : path,
    expiresAt: new Date(expSeconds * 1000).toISOString(),
  };
}

/* ---- templates (masked data only) ---- */

function formatVnd(vnd: number): string {
  return `${vnd.toLocaleString("vi-VN")}đ`;
}

function formatWhen(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
}

export interface BrandWording {
  brandName: string;
  supportChannelLabel: string;
}

export function renderNotification(
  kind: NotificationKind,
  payload: NotificationPayload,
  brand: BrandWording,
  /** OTA-057: required for TICKET_ISSUED — the link minted at send
   *  time. Rendering a ticket email without it fails closed
   *  instead of sending a link-less (or worse, stale-link) mail. */
  itinerary?: MintedItineraryLink,
): { subject: string; body: string } {
  const route = payload.route ? ` ${payload.route}` : "";
  const depart = payload.departureAt ? `, khởi hành ${formatWhen(payload.departureAt)}` : "";
  const support = `Cần hỗ trợ, vui lòng liên hệ ${brand.supportChannelLabel}.`;
  const sign = `— ${brand.brandName}`;
  // #171: paid variants of the "not charged yet" templates below.
  // #331: gateway-recorded money gates the same templates as
  // provider-QR money; only the rail wording differs (never claim
  // the agency holds gateway money).
  const anyPaid = payload.providerPaid === true ||
    payload.recordedPayment === true;
  const paidReceipt = payload.providerPaid
    ? "Đơn đã được ghi nhận thanh toán qua kênh của hãng/agency. " +
      "Vui lòng KHÔNG thanh toán lại và không đặt lại đơn này."
    : "Đơn đã được ghi nhận thanh toán. " +
      "Vui lòng KHÔNG thanh toán lại và không đặt lại đơn này.";
  // PROVIDER_PAID_* kinds imply the agency rail even when an older
  // queued payload predates the providerPaid flag.
  const agencyRail = payload.providerPaid === true ||
    kind === "PROVIDER_PAID_HELD" || kind === "PROVIDER_PAID_NOT_HELD";
  const paidManual = agencyRail
    ? "Nếu cần hủy/hoàn hoặc xử lý chênh lệch, việc xử lý thực hiện " +
      "thủ công qua agency theo điều kiện gói cước — không tự động " +
      "trên trang và không cam kết trước số tiền/thời gian hoàn."
    : "Nếu cần hủy/hoàn hoặc xử lý chênh lệch, bộ phận hỗ trợ sẽ " +
      "xử lý thủ công theo điều kiện gói cước — không tự động " +
      "trên trang và không cam kết trước số tiền/thời gian hoàn.";
  // #361: a recorded manual agency refund (#349) outranks the paid
  // variants above — never invite a cancel/refund that already
  // happened, and a fully refunded order may be rebooked. Recorded
  // is not proof the money reached the bank: no timing promise.
  const agencyRefundedTotalVnd = agencyRail
    ? Math.max(0, payload.agencyRefundedTotalVnd ?? 0) : 0;
  const agencyRefundFully = agencyRefundedTotalVnd > 0 &&
    payload.agencyRefundFullyRecorded === true;
  const agencyRefundLine = agencyRefundFully
    ? "Toàn bộ số tiền đã trả qua hãng/agency đã được ghi nhận " +
      "hoàn thủ công qua agency. Thời điểm tiền về phụ thuộc " +
      "hãng/agency xử lý. Nếu vẫn cần đi, vui lòng đặt lại chuyến mới."
    : agencyRefundedTotalVnd > 0
      ? `Một phần tiền đã trả qua hãng/agency (${formatVnd(agencyRefundedTotalVnd)}) ` +
        "đã được ghi nhận hoàn thủ công qua agency; phần còn lại " +
        "bộ phận hỗ trợ đang xử lý và sẽ liên hệ với bạn. Thời điểm " +
        "tiền về phụ thuộc hãng/agency xử lý — vui lòng KHÔNG thanh " +
        // #429: partial refund keeps the do-not-rebook guard the
        // web/itinerary surfaces already carry (#417/#419/#421/#427).
        "toán lại cho đơn này và chưa đặt lại cho tới khi bộ phận " +
        "hỗ trợ xác nhận."
      : null;
  // #383: the same recorded-refund rule on the gateway rail
  // (`payment_refunds`, OTA-055) — an email queued before support
  // recorded the gateway refund must not keep inviting a manual
  // cancel/refund or forbid rebooking once it is fully recorded.
  // Wording stays on the gateway/bank rail; recorded is not proof
  // the money reached the bank, so no timing promise. The agency
  // line above wins when both rails somehow carry a refund (the
  // enqueue/claim gates already keep the rails apart, #355).
  const gatewayRefundedTotalVnd = payload.recordedPayment === true
    ? Math.max(0, payload.gatewayRefundedTotalVnd ?? 0) : 0;
  const gatewayRefundFully = gatewayRefundedTotalVnd > 0 &&
    payload.gatewayRefundFullyRecorded === true;
  const gatewayRefundLine = agencyRefundLine ? null
    : gatewayRefundFully
      ? "Toàn bộ số tiền đã thanh toán qua cổng thanh toán đã được " +
        "ghi nhận hoàn. Thời điểm tiền về tài khoản phụ thuộc " +
        "ngân hàng/cổng thanh toán xử lý. Nếu vẫn cần đi, vui lòng " +
        "đặt lại chuyến mới."
      : gatewayRefundedTotalVnd > 0
        ? `Một phần tiền đã thanh toán qua cổng thanh toán (${formatVnd(gatewayRefundedTotalVnd)}) ` +
          "đã được ghi nhận hoàn; phần còn lại bộ phận hỗ trợ đang " +
          "xử lý và sẽ liên hệ với bạn. Thời điểm tiền về tài khoản " +
          "phụ thuộc ngân hàng/cổng thanh toán xử lý — vui lòng " +
          // #429: same do-not-rebook guard on the gateway rail.
          "KHÔNG thanh toán lại cho đơn này và chưa đặt lại cho tới " +
          "khi bộ phận hỗ trợ xác nhận."
        : null;
  const refundLine = agencyRefundLine ?? gatewayRefundLine;
  const refundFully = agencyRefundLine
    ? agencyRefundFully : gatewayRefundFully;
  // #379: the subject must follow the recorded agency refund too
  // (#361 only fixed the body) — a fully refunded traveller scanning
  // the inbox must not read "Đã ghi nhận thanh toán và giữ chỗ" /
  // "Vé điện tử" as a still-usable order. Recorded, not banked: no
  // timing promise. Null keeps every prior subject unchanged.
  const refundSubject = agencyRefundLine
    ? `[${brand.brandName}] Agency đã ghi nhận hoàn thủ công ` +
      `${agencyRefundFully ? "đủ" : "một phần"} đơn ${payload.maskedOrderCode}`
    : gatewayRefundLine
      ? `[${brand.brandName}] Đã ghi nhận hoàn tiền ` +
        `${gatewayRefundFully ? "đủ" : "một phần"} đơn ${payload.maskedOrderCode}`
      : null;
  const receiptLine = refundLine ?? paidReceipt;
  // #473: with a recorded refund a bare "Tổng tiền: …" reads as
  // an amount still due, contradicting the do-not-pay guard —
  // mark it reference-only. No refund keeps the prior wording.
  const total = refundLine
    ? "Tổng tiền của đơn (chỉ để đối chiếu, không phải khoản " +
      `cần thanh toán): ${formatVnd(payload.totalPriceVnd)}.`
    : `Tổng tiền: ${formatVnd(payload.totalPriceVnd)}.`;
  // #401: a gateway-rail partial refund keeps the generic manual
  // follow-up — PROVIDER_PAID_* kinds imply the agency rail for the
  // paid wording, but must not claim the agency holds gateway money.
  // #469: a partial recorded refund must not keep inviting a fresh
  // cancel/refund request ("Nếu cần hủy/hoàn...") while the refund
  // is already being processed — name the remaining refund instead
  // (mirrors the #465/#467 follow-ups), no amount/timing promise.
  const manualLine = refundLine
    ? (refundFully ? null
      : gatewayRefundLine
        ? "Phần hoàn còn lại được bộ phận hỗ trợ xử lý thủ công " +
          "theo điều kiện gói cước — không tự động trên trang và " +
          "không cam kết trước số tiền/thời gian hoàn."
        : "Phần hoàn còn lại được xử lý thủ công qua agency theo " +
          "điều kiện gói cước — không tự động trên trang và không " +
          "cam kết trước số tiền/thời gian hoàn.")
    : paidManual;
  // #401: hold-asserting emails (ORDER_HELD / PROVIDER_PAID_*) must
  // not read as a still-usable hold once a refund is recorded —
  // fully recorded: the hold/booking code is reconciliation-only,
  // never something to check in with (mirrors web #385/#389 and
  // TICKET_ISSUED #383); partial: not usable until support confirms.
  const refundHoldWarning = refundLine
    ? refundFully
      ? "Vui lòng không dựa vào chỗ/mã đặt chỗ của đơn này để làm " +
        "thủ tục bay — mã chỉ để đối chiếu."
      : "Vui lòng chưa dựa vào đơn này để làm thủ tục bay cho tới " +
        "khi bộ phận hỗ trợ xác nhận."
    : null;
  // #461: a partial recorded refund keeps the OTP lookup
  // reference-only for the refund status (mirrors PROVIDER_PAID_*
  // #459) — ORDER_HELD / AWAITING_PAYMENT_QR dropped it entirely
  // in #399, leaving no way to reconcile the partial refund.
  // Fully recorded: no lookup invite at all.
  const refundLookupLine = refundLine && !refundFully
    ? "Bạn có thể tra cứu đơn và xác thực OTP chỉ để đối chiếu " +
      "trạng thái hoàn — không dùng mã đặt chỗ của đơn này để " +
      "làm thủ tục bay."
    : null;
  switch (kind) {
    case "ORDER_HELD":
      // #399: queued before a recorded refund — never urge payment
      // for a hold whose money is already being refunded. #457:
      // the opening names the recorded refund too (mirrors #455).
      return {
        subject: refundSubject ?? `[${brand.brandName}] Đã giữ chỗ đơn ${payload.maskedOrderCode}`,
        body: refundLine ? [
          `Đơn ${payload.maskedOrderCode}${route}${depart} không còn cần thanh toán để giữ chỗ, và đơn đã có khoản hoàn được ghi nhận.`,
          refundLine,
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          ...(refundLookupLine ? [refundLookupLine] : []),
          ...(manualLine ? [manualLine] : []),
          total,
          support,
          sign,
        ].join("\n") : [
          `Đơn ${payload.maskedOrderCode}${route}${depart} đã được giữ chỗ.`,
          payload.holdUntil
            ? `Vui lòng thanh toán trước ${formatWhen(payload.holdUntil)} để không mất chỗ.`
            : "Vui lòng thanh toán sớm để không mất chỗ.",
          total,
          "Mã đặt chỗ đầy đủ chỉ hiển thị khi bạn tra cứu đơn và xác thực OTP.",
          support,
          sign,
        ].join("\n"),
      };
    case "AWAITING_PAYMENT_QR":
      // #399: a recorded refund outranks the QR scan instructions —
      // never tell a refunded traveller to scan/pay again.
      if (refundLine) return {
        subject: refundSubject as string,
        body: [
          `Đơn ${payload.maskedOrderCode}${route}${depart} không còn chờ thanh toán QR, và đơn đã có khoản hoàn được ghi nhận.`,
          refundLine,
          // #447: a QR order paid then refunded may already carry
          // an airline booking code — warn not to fly on it, same
          // as ORDER_HELD (#401) / HOLD_EXPIRY_REMINDER (#407).
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          // #461: partial refund — lookup reconciles the refund
          // status only, never the QR to scan again.
          ...(refundLookupLine ? [refundLookupLine] : []),
          ...(manualLine ? [manualLine] : []),
          total,
          support,
          sign,
        ].join("\n"),
      };
      return {
        subject: `[${brand.brandName}] Đơn ${payload.maskedOrderCode} đang chờ thanh toán QR`,
        body: [
          `Đơn ${payload.maskedOrderCode}${route}${depart} đang chờ thanh toán qua mã QR của hãng/agency. Đơn chưa được giữ chỗ và chưa có mã đặt chỗ cho tới khi hãng xác nhận thanh toán.`,
          "Tra cứu đơn và xác thực OTP để xem mã QR trên trang đơn. Chỉ quét mã QR hiển thị tại đó, kiểm tra đúng số tiền và nội dung chuyển khoản trước khi chuyển — không chuyển khoản theo thông tin từ nguồn khác.",
          `Tổng tiền của đơn: ${formatVnd(payload.totalPriceVnd)}. Số tiền trên mã QR có thể khác tổng tiền của đơn — chuyển đúng số tiền hiển thị trên mã QR, không tự cộng thêm.`,
          ...(payload.holdUntil
            ? [`Hạn thanh toán theo hãng: ${formatWhen(payload.holdUntil)}.`]
            : []),
          "Nếu bạn đã quét mã QR / đã thanh toán rồi, vui lòng KHÔNG thanh toán lại — hệ thống sẽ kiểm tra lại với hãng và xác nhận khi hãng ghi nhận.",
          support,
          sign,
        ].join("\n"),
      };
    case "PROVIDER_PAID_HELD":
      return {
        subject: refundSubject ?? `[${brand.brandName}] Đã ghi nhận thanh toán và giữ chỗ đơn ${payload.maskedOrderCode}`,
        body: [
          // #401: with a recorded refund the opening must not claim
          // a still-usable paid hold; the refund line below carries
          // the rail-specific detail.
          refundLine
            ? `Đơn ${payload.maskedOrderCode}${route}${depart} đã có khoản hoàn được ghi nhận.`
            : `Đơn ${payload.maskedOrderCode}${route}${depart} đã được ghi nhận thanh toán qua kênh của hãng/agency và đã giữ chỗ.`,
          ...(refundLine ? [refundLine] : ["Vui lòng KHÔNG thanh toán lại cho đơn này."]),
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          total,
          // #401: fully refunded — stop inviting an OTP lookup for
          // a booking code that must not be flown on. #459: a
          // partial refund keeps the lookup reference-only instead
          // of inviting the traveller to fetch the full code.
          ...(refundFully
            ? []
            : refundLine
              ? ["Bạn có thể tra cứu đơn và xác thực OTP chỉ để đối chiếu trạng thái hoàn — không dùng mã đặt chỗ của đơn này để làm thủ tục bay."]
              : ["Mã đặt chỗ đầy đủ chỉ hiển thị khi bạn tra cứu đơn và xác thực OTP."]),
          ...(manualLine ? [manualLine] : []),
          support,
          sign,
        ].join("\n"),
      };
    case "PROVIDER_PAID_NOT_HELD":
      return {
        subject: refundSubject ?? `[${brand.brandName}] Đã ghi nhận thanh toán đơn ${payload.maskedOrderCode} — đang chờ hãng xác nhận giữ chỗ`,
        body: [
          refundLine
            ? `Đơn ${payload.maskedOrderCode}${route}${depart} đã có khoản hoàn được ghi nhận.`
            : `Đơn ${payload.maskedOrderCode}${route}${depart} đã được ghi nhận thanh toán qua kênh của hãng/agency, nhưng hãng chưa xác nhận giữ chỗ/mã đặt chỗ cho đơn này.`,
          ...(refundLine
            ? [refundLine]
            : ["Vui lòng KHÔNG thanh toán lại và không đặt lại đơn này. Hệ thống đang kiểm tra lại với hãng và bộ phận hỗ trợ sẽ liên hệ nếu cần."]),
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          total,
          // #459: same lookup rule as PROVIDER_PAID_HELD — fully
          // refunded drops the OTP invite, partial keeps it
          // reference-only for the refund status.
          ...(refundFully
            ? []
            : refundLine
              ? ["Bạn có thể tra cứu đơn và xác thực OTP chỉ để đối chiếu trạng thái hoàn — không dùng mã đặt chỗ của đơn này để làm thủ tục bay."]
              : ["Tra cứu đơn và xác thực OTP để xem trạng thái mới nhất của đơn."]),
          ...(manualLine ? [manualLine] : []),
          support,
          sign,
        ].join("\n"),
      };
    case "HOLD_EXPIRY_REMINDER":
      // #399: no "pay now" reminder once a refund is recorded.
      return {
        subject: refundSubject ?? `[${brand.brandName}] Sắp hết hạn giữ chỗ đơn ${payload.maskedOrderCode}`,
        body: refundLine ? [
          `Đơn ${payload.maskedOrderCode}${route}${depart} không cần thanh toán để giữ chỗ nữa, và đơn đã có khoản hoàn được ghi nhận.`,
          refundLine,
          // #407: the reminded order does hold a seat/code — a
          // recorded refund must warn not to fly on it, same as
          // ORDER_HELD (#401); #399 only dropped the pay-urging.
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          // #463: partial refund keeps the OTP lookup reference-only
          // for the refund status (mirrors #459/#461).
          ...(refundLookupLine ? [refundLookupLine] : []),
          ...(manualLine ? [manualLine] : []),
          total,
          support,
          sign,
        ].join("\n") : [
          `Đơn ${payload.maskedOrderCode}${route}${depart} sắp hết hạn giữ chỗ` +
            (payload.holdUntil ? ` (${formatWhen(payload.holdUntil)})` : "") +
            ".",
          "Thanh toán ngay để giữ chỗ; sau hạn, chỗ sẽ được nhả và không nhắc lại.",
          total,
          support,
          sign,
        ].join("\n"),
      };
    case "ORDER_REJECTED":
      return {
        subject: refundSubject ?? `[${brand.brandName}] Chưa giữ được chỗ đơn ${payload.maskedOrderCode}`,
        body: [
          // #455: with a recorded refund the opening must name it
          // up front, not only in the refund line below (#449).
          refundLine
            ? `Rất tiếc, hãng chưa giữ được chỗ cho đơn ${payload.maskedOrderCode}${route}${depart}, và đơn đã có khoản hoàn được ghi nhận.`
            : `Rất tiếc, hãng chưa giữ được chỗ cho đơn ${payload.maskedOrderCode}${route}${depart}.`,
          anyPaid
            ? receiptLine
            : "Bạn chưa bị thu tiền cho đơn này. Vui lòng chọn chuyến khác.",
          // #449: a paid-then-rejected order may already carry an
          // airline-side code — a recorded refund must warn not to
          // fly on it, same as ORDER_HELD (#401) / QR (#447).
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          // #463: partial refund keeps the OTP lookup reference-only
          // for the refund status (mirrors #459/#461).
          ...(refundLookupLine ? [refundLookupLine] : []),
          // #393: fully recorded refund — no paid amount left for
          // support to contact about; the refund line above already
          // says to book a new trip. #467: partial keeps a follow-up,
          // but about the remaining refund, not the paid amount.
          ...(anyPaid && !refundFully
            ? [refundLine
                ? "Bộ phận hỗ trợ sẽ liên hệ với bạn về phần hoàn còn lại của đơn này."
                : "Bộ phận hỗ trợ sẽ liên hệ với bạn về khoản đã thanh toán.",
              ...(manualLine ? [manualLine] : [])]
            : []),
          support,
          sign,
        ].join("\n"),
      };
    case "ORDER_PARTIAL":
      return {
        subject: refundSubject ?? `[${brand.brandName}] Đơn ${payload.maskedOrderCode} mới giữ được một chiều`,
        body: [
          // #453: with a recorded refund the opening must not read
          // as a still-usable held leg (mirrors TICKET_ISSUED #451).
          refundLine
            ? `Đơn ${payload.maskedOrderCode}${route}${depart} mới giữ được một chiều, nhưng đơn đã có khoản hoàn được ghi nhận.`
            : `Đơn ${payload.maskedOrderCode}${route}${depart} mới giữ được một chiều; chiều còn lại hãng chưa giữ được.`,
          anyPaid
            ? receiptLine
            : "Vui lòng chưa thanh toán và không đặt lại — bộ phận hỗ trợ đang xử lý và sẽ liên hệ với bạn.",
          // #403: a recorded refund outranks the held-leg /
          // new-time / confirmed-price opening above — warn not
          // to fly on this order (mirrors #401).
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          // #463: partial refund keeps the OTP lookup reference-only
          // for the refund status (mirrors #459/#461).
          ...(refundLookupLine ? [refundLookupLine] : []),
          // #393: fully recorded refund — nothing left to process
          // on this order. #467: partial keeps a follow-up naming
          // the remaining refund instead of a vague processing note.
          ...(anyPaid && !refundFully
            ? [refundLine
                ? "Bộ phận hỗ trợ sẽ liên hệ với bạn về phần hoàn còn lại của đơn này."
                : "Bộ phận hỗ trợ đang xử lý và sẽ liên hệ với bạn.",
              ...(manualLine ? [manualLine] : [])]
            : []),
          support,
          sign,
        ].join("\n"),
      };
    case "SCHEDULE_CHANGED":
      return {
        subject: refundSubject ?? `[${brand.brandName}] Giờ bay của đơn ${payload.maskedOrderCode} đã thay đổi`,
        body: [
          // #453: a new departure time is not an invitation to fly
          // once a refund is recorded — name it in the opening.
          refundLine
            ? `Hãng đã thay đổi giờ khởi hành của đơn ${payload.maskedOrderCode}${route}, nhưng đơn đã có khoản hoàn được ghi nhận.`
            : `Hãng đã thay đổi giờ khởi hành của đơn ${payload.maskedOrderCode}${route}.`,
          anyPaid
            ? receiptLine
            : "Vui lòng chưa thanh toán — bộ phận hỗ trợ sẽ liên hệ để xác nhận giờ bay mới với bạn.",
          // #403: a recorded refund outranks the held-leg /
          // new-time / confirmed-price opening above — warn not
          // to fly on this order (mirrors #401).
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          // #463: partial refund keeps the OTP lookup reference-only
          // for the refund status (mirrors #459/#461).
          ...(refundLookupLine ? [refundLookupLine] : []),
          // #391: fully recorded refund — no new departure time
          // left to confirm; the refund line above already says
          // to book a new trip. #465: partial keeps a follow-up,
          // but about the remaining refund — confirming the new
          // departure time would read as still flying this order.
          ...(anyPaid && !refundFully
            ? [refundLine
                ? "Bộ phận hỗ trợ sẽ liên hệ với bạn về phần hoàn còn lại của đơn này."
                : "Bộ phận hỗ trợ sẽ liên hệ để xác nhận giờ bay mới với bạn.",
              ...(manualLine ? [manualLine] : [])]
            : []),
          support,
          sign,
        ].join("\n"),
      };
    case "PRICE_MISMATCH":
      return {
        subject: refundSubject ?? `[${brand.brandName}] Giá xác nhận của đơn ${payload.maskedOrderCode} có thay đổi`,
        body: [
          // #453: a confirmed-price difference is not a sum to
          // settle once a refund is recorded — name it up front.
          refundLine
            ? `Tổng tiền hãng xác nhận cho đơn ${payload.maskedOrderCode}${route}${depart} khác với tổng tiền bạn đã đồng ý, nhưng đơn đã có khoản hoàn được ghi nhận.`
            : `Tổng tiền hãng xác nhận cho đơn ${payload.maskedOrderCode}${route}${depart} khác với tổng tiền bạn đã đồng ý.`,
          anyPaid
            ? receiptLine
            : "Vui lòng chưa thanh toán và không đặt lại — bộ phận hỗ trợ đang kiểm tra chênh lệch và sẽ liên hệ với bạn trước khi thu tiền.",
          // #403: a recorded refund outranks the held-leg /
          // new-time / confirmed-price opening above — warn not
          // to fly on this order (mirrors #401).
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          // #463: partial refund keeps the OTP lookup reference-only
          // for the refund status (mirrors #459/#461).
          ...(refundLookupLine ? [refundLookupLine] : []),
          // #391: fully recorded refund — no fare difference left
          // to check or collect. #465: partial keeps a follow-up,
          // but about the remaining refund — checking the fare
          // difference would read as a sum still to settle.
          ...(anyPaid && !refundFully
            ? [refundLine
                ? "Bộ phận hỗ trợ sẽ liên hệ với bạn về phần hoàn còn lại của đơn này — vui lòng không thanh toán thêm bất kỳ khoản nào cho đơn này."
                : "Bộ phận hỗ trợ đang kiểm tra chênh lệch và sẽ liên hệ với bạn — vui lòng không thanh toán thêm phần chênh lệch.",
              ...(manualLine ? [manualLine] : [])]
            : []),
          support,
          sign,
        ].join("\n"),
      };
    case "ORDER_EXPIRED":
      return {
        subject: refundSubject ?? `[${brand.brandName}] Đơn ${payload.maskedOrderCode} đã hết hạn giữ chỗ`,
        body: [
          // #455: an expired hold is not a sum to settle once a
          // refund is recorded — name it in the opening.
          refundLine
            ? `Đơn ${payload.maskedOrderCode}${route}${depart} đã hết hạn giữ chỗ và chỗ đã được nhả, và đơn đã có khoản hoàn được ghi nhận.`
            : `Đơn ${payload.maskedOrderCode}${route}${depart} đã hết hạn giữ chỗ và chỗ đã được nhả.`,
          anyPaid
            ? receiptLine
            : "Nếu vẫn cần đi, vui lòng đặt lại chuyến mới.",
          // #449: the expired order once carried a hold code/PNR
          // from an earlier email — a recorded refund must warn
          // not to fly on it, same as HOLD_EXPIRY_REMINDER (#407).
          ...(refundHoldWarning ? [refundHoldWarning] : []),
          // #463: partial refund keeps the OTP lookup reference-only
          // for the refund status (mirrors #459/#461).
          ...(refundLookupLine ? [refundLookupLine] : []),
          // #393: fully recorded refund — no paid amount left for
          // support to contact about. #467: partial keeps a
          // follow-up about the remaining refund.
          ...(anyPaid && !refundFully
            ? [refundLine
                ? "Bộ phận hỗ trợ sẽ liên hệ với bạn về phần hoàn còn lại của đơn này."
                : "Bộ phận hỗ trợ sẽ liên hệ với bạn về khoản đã thanh toán.",
              ...(manualLine ? [manualLine] : [])]
            : []),
          support,
          sign,
        ].join("\n"),
      };
    case "TICKET_ISSUED": {
      if (!itinerary) {
        throw new Error(
          "TICKET_ISSUED notification requires an itinerary link minted at send time",
        );
      }
      const documents = payload.documentsMasked?.length
        ? refundLine
          ? `Chứng từ vé (che một phần, chỉ để đối chiếu): ${payload.documentsMasked.join(", ")}.`
          : `Chứng từ vé (che một phần): ${payload.documentsMasked.join(", ")}.`
        : "";
      return {
        subject: refundSubject ?? `[${brand.brandName}] Vé điện tử đơn ${payload.maskedOrderCode}`,
        body: [
          // #451: with a recorded refund the opening must not read
          // as a still-usable ticket and the documents/link below
          // are reference-only (mirrors the PROVIDER_PAID_HELD
          // opening #401 and the web documents note #423); the
          // refund line + guard #405 below carry the detail.
          refundLine
            ? `Vé cho đơn ${payload.maskedOrderCode}${route}${depart} đã được xuất, nhưng đơn đã có khoản hoàn được ghi nhận.`
            : `Vé cho đơn ${payload.maskedOrderCode}${route}${depart} đã được xuất.`,
          ...(documents ? [documents] : []),
          refundLine
            ? `Xem hành trình (chỉ để đối chiếu) tại: ${itinerary.link}`
            : `Xem hành trình tại: ${itinerary.link}`,
          `Đường dẫn có hiệu lực đến ${formatWhen(itinerary.expiresAt)} và là đường dẫn cá nhân — vui lòng không chia sẻ cho người khác.`,
          total,
          // #345: ticket paid through the provider QR — the money
          // sits with the airline/agency, so cancel/refund is the
          // manual agency flow (mirrors the web notice in #341 and
          // PROVIDER_PAID_HELD). Gateway-recorded money alone never
          // claims the agency holds it.
          ...(refundLine
            ? [refundLine,
               // #405: a partial recorded refund must not leave the
               // ticket/itinerary above reading as still flyable —
               // same guard as refundHoldWarning (#401/#403).
               refundFully
                 ? "Vui lòng không dựa vào vé/hành trình này để bay."
                 : "Vui lòng chưa dựa vào vé/hành trình này để bay " +
                   "cho tới khi bộ phận hỗ trợ xác nhận.",
               // #471: a partial recorded refund names the
               // remaining refund's manual handling, same manual
               // line as every other kind (#469) — TICKET_ISSUED
               // was excluded from that slice. Full: manualLine
               // is null, nothing added.
               ...(manualLine ? [manualLine] : [])]
            : payload.providerPaid
              ? ["Khoản đã trả cho đơn này đang do hãng/agency giữ. Nếu cần hủy/hoàn, việc xử lý thực hiện thủ công qua agency theo điều kiện gói cước — không tự động trên trang và không cam kết trước số tiền/thời gian hoàn."]
              : []),
          support,
          sign,
        ].join("\n"),
      };
    }
  }
}

export function renderOtpMessage(
  otp: string,
  brand: BrandWording,
): { subject: string; body: string } {
  return {
    subject: `[${brand.brandName}] Mã OTP tra cứu đơn`,
    body: [
      `Mã OTP tra cứu đơn của bạn: ${otp}`,
      "Mã có hiệu lực 5 phút và chỉ dùng một lần. Không chia sẻ mã này cho bất kỳ ai.",
      `— ${brand.brandName}`,
    ].join("\n"),
  };
}

/* ---- enqueue (same transaction as the state change) ---- */

interface OrderNotifyRow {
  order_code: string;
  contact: { email?: string } | null;
  offer: { origin?: string; destination?: string; departureAt?: string } | null;
  total_price_vnd: unknown;
  hold_until: string | Date | null;
  /** #171: provider payment deadline (awaiting-QR payload deadline). */
  pay_by: string | Date | null;
  /** #171: captured into the payload so paid wording survives queueing. */
  provider_payment_status: string | null;
  /** #331: gateway money recorded (PAID/LATE_PAID/REFUNDED). */
  recorded_payment: boolean | null;
  /** #361: recorded manual agency refund total / agency-held sum. */
  agency_refunded_total_vnd: unknown;
  agency_held_vnd: unknown;
  /** #383: recorded gateway refund total / recorded gateway sum. */
  gateway_refunded_total_vnd: unknown;
  gateway_paid_vnd: unknown;
}

// #361: recorded manual agency refund total for an order row,
// mirroring the API derivation (#355/#356): provider-paid status
// only, exact structured note shape with the 15-digit amount cap.
// The no-gateway-money half of the agency rail is gated in JS on
// the recorded-payment flag read alongside. `alias` = orders alias.
function agencyRefundedTotalSql(alias: string): string {
  return `CASE WHEN regexp_replace(upper(trim(COALESCE(${alias}.provider_payment_status, ''))), '[\\s_-]+', '_', 'g')
             IN ('PAID', 'PAID_FULL', 'PAID_IN_FULL', 'FULLY_PAID', 'PAYMENT_IN_FULL', 'SUCCESS', 'SUCCESSFUL', 'PAYMENT_SUCCESS', 'PAYMENT_SUCCESSFUL', 'PAYMENT_PAID', 'PAYMENT_COMPLETED', 'PAYMENT_COMPLETE', 'PAYMENT_DONE', 'COMPLETED', 'COMPLETE', 'DONE', 'SETTLED', 'FULLY_SETTLED', 'PAYMENT_SETTLED')
           THEN COALESCE((SELECT SUM(
                  (substring(btrim(n.body) from
                    '^\\[agency-refund\\] outcome=REFUNDED amountVnd=([0-9]{1,15}) evidenceRef=[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'))::bigint)
                  FROM support_notes n WHERE n.order_id = ${alias}.id), 0)
           ELSE 0 END`;
}

// #383: recorded gateway refund total / recorded gateway sum for
// an order row, mirroring the API confirmation derivation: refunds
// are the `payment_refunds` evidence rows (OTA-055), the paid sum
// is every PAID/LATE_PAID/REFUNDED transaction. `alias` = orders.
function gatewayRefundedTotalSql(alias: string): string {
  return `COALESCE((SELECT SUM(r.amount_vnd) FROM payment_refunds r
                    WHERE r.order_id = ${alias}.id), 0)`;
}
function gatewayPaidTotalSql(alias: string): string {
  return `COALESCE((SELECT SUM(pt.amount_vnd)
                    FROM payment_transactions pt
                    WHERE pt.order_id = ${alias}.id
                      AND pt.status IN ('PAID', 'LATE_PAID', 'REFUNDED')), 0)`;
}

const SELECT_ORDER_FOR_NOTIFY_SQL = `
  SELECT order_code, contact, offer, total_price_vnd, hold_until, pay_by,
         provider_payment_status,
         EXISTS (SELECT 1 FROM payment_transactions pt
                 WHERE pt.order_id = orders.id
                   AND pt.status IN ('PAID', 'LATE_PAID', 'REFUNDED'))
           AS recorded_payment,
         ${agencyRefundedTotalSql("orders")} AS agency_refunded_total_vnd,
         COALESCE(booked_total_price_vnd, total_price_vnd)
           AS agency_held_vnd,
         ${gatewayRefundedTotalSql("orders")} AS gateway_refunded_total_vnd,
         ${gatewayPaidTotalSql("orders")} AS gateway_paid_vnd
  FROM orders WHERE id = $1`;

const INSERT_NOTIFICATION_SQL = `
  INSERT INTO notification_outbox
    (id, order_id, kind, dedupe_key, channel, destination_encrypted, payload, scheduled_for)
  VALUES ($1, $2, $3, $4, 'email', $5, $6::jsonb, $7::timestamptz)
  ON CONFLICT (dedupe_key) DO NOTHING`;

/**
 * Queue one customer notification for an order event. Must be called
 * inside the transaction that changed the order. Returns true when a
 * new row was queued; false when the event was already queued
 * (dedupe), the order has no contact email, or a reminder would
 * already be past the hold deadline. TICKET_ISSUED is excluded:
 * the API store queues it in the TICKETED transaction with a
 * per-ticket-version dedupe key (OTA-057); the worker only sends.
 */
export async function enqueueNotification(
  client: DbClient,
  orderId: string,
  kind: Exclude<NotificationKind, "TICKET_ISSUED">,
  now: Date = new Date(),
): Promise<boolean> {
  const { rows } = await client.query<OrderNotifyRow>(SELECT_ORDER_FOR_NOTIFY_SQL, [orderId]);
  if (rows.length === 0) return false;
  const row = rows[0];
  const destinationEncrypted = row.contact?.email ?? "";
  if (!destinationEncrypted) return false;

  const holdUntil = row.hold_until ? new Date(row.hold_until) : null;
  let scheduledFor = now;
  let dedupeKey = `order:${orderId}:${kind}`;
  if (kind === "HOLD_EXPIRY_REMINDER") {
    if (!holdUntil || holdUntil.getTime() <= now.getTime()) return false;
    scheduledFor = new Date(Math.max(now.getTime(), holdUntil.getTime() - REMINDER_LEAD_MS));
    dedupeKey = `order:${orderId}:${kind}:${holdUntil.toISOString()}`;
  }

  const payload: NotificationPayload = {
    maskedOrderCode: maskOrderCode(row.order_code),
    route:
      row.offer?.origin && row.offer?.destination
        ? `${row.offer.origin} → ${row.offer.destination}`
        : "",
    departureAt: row.offer?.departureAt ?? null,
    totalPriceVnd: Number(row.total_price_vnd),
    // #171: the awaiting-QR email shows the provider payment
    // deadline (pay_by first, mirroring the lookup page); other
    // kinds keep the hold deadline.
    holdUntil: (kind === "AWAITING_PAYMENT_QR"
      ? (row.pay_by ? new Date(row.pay_by) : holdUntil)
      : holdUntil)?.toISOString() ?? null,
    providerPaid: isProviderPaidStatus(row.provider_payment_status),
    recordedPayment: row.recorded_payment === true,
    agencyRefundedTotalVnd: row.recorded_payment === true
      ? 0 : Number(row.agency_refunded_total_vnd ?? 0),
    agencyRefundFullyRecorded: row.recorded_payment !== true &&
      Number(row.agency_refunded_total_vnd ?? 0) > 0 &&
      Number(row.agency_refunded_total_vnd ?? 0) >=
        Number(row.agency_held_vnd ?? 0),
    gatewayRefundedTotalVnd: row.recorded_payment === true
      ? Number(row.gateway_refunded_total_vnd ?? 0) : 0,
    gatewayRefundFullyRecorded: row.recorded_payment === true &&
      Number(row.gateway_refunded_total_vnd ?? 0) > 0 &&
      Number(row.gateway_paid_vnd ?? 0) > 0 &&
      Number(row.gateway_refunded_total_vnd ?? 0) >=
        Number(row.gateway_paid_vnd ?? 0),
  };
  const inserted = await client.query(INSERT_NOTIFICATION_SQL, [
    randomUUID(),
    orderId,
    kind,
    dedupeKey,
    destinationEncrypted,
    JSON.stringify(payload),
    scheduledFor,
  ]);
  return (inserted.rowCount ?? 0) > 0;
}

/** #171: provider paymentStatus values that mean the airline/agency
 *  already took the money (mirrors the API/web PAID-like checks).
 *  DONE is the Airdata Order enum's paid state (spec: PENDING_PAYMENT|
 *  DONE|CANCELED|CONFIRMING) — without it a paid QR order still
 *  invited a second payment. */
export function isProviderPaidStatus(
  status: string | null | undefined,
): boolean {
  return /^(PAID|PAID[_\s-]+(IN[_\s-]+)?FULL|FULLY[_\s-]+(PAID|SETTLED)|SUCCESS|SUCCESSFUL|PAYMENT[_\s-]+(SUCCESS(FUL)?|PAID|COMPLETED|COMPLETE|DONE|SETTLED|IN[_\s-]+FULL)|COMPLETED|COMPLETE|DONE|SETTLED)$/.test(
    (status ?? "").trim().toUpperCase(),
  );
}

/**
 * #171: is there a provider QR the customer can actually scan on
 * the OTP lookup page? Mirrors the API's defensive read of
 * orders.provider_payment_instructions (parseProviderPaymentInstructions
 * in apps/api/src/store.ts): credential-free https qrCodeUrl
 * (<= 2048 chars) + finite positive paymentAmountVnd. Anything else
 * — missing, malformed, http, zero/negative/NaN amount — means the
 * page shows no QR, so the AWAITING_PAYMENT_QR notice must not be
 * queued or sent: it would point the customer at a QR that is not
 * there AND burn the dedupe key, so the notice could never go out
 * once a valid QR lands on a later retrieve.
 */
export function hasValidProviderQrInstructions(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  const qrCodeUrl = typeof rec.qrCodeUrl === "string"
    ? rec.qrCodeUrl.trim() : "";
  let url: URL;
  try {
    url = new URL(qrCodeUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || !url.hostname ||
      url.username || url.password || qrCodeUrl.length > 2048) {
    return false;
  }
  const amount = rec.paymentAmountVnd;
  // #171: mirror the worker amount() rule — a sub-đồng value that
  // rounds to 0 (0.4) is no amount, not a 0đ QR the notice points
  // at (burning the dedupe), and an amount past MAX_SAFE_INTEGER
  // cannot be matched exactly.
  return typeof amount === "number" && Number.isFinite(amount) &&
    Math.round(amount) >= 1 &&
    Math.round(amount) <= Number.MAX_SAFE_INTEGER;
}

/**
 * #171: queue the customer notice for an order that just became (or
 * was confirmed) HELD, in the same transaction as the state change.
 * The stored provider_payment_status decides the wording — it is read
 * here, after recordProviderPaymentStatus wrote the fresh value in
 * this transaction, so a stale caller-side copy cannot mislabel:
 *  - provider already paid (QR): only PROVIDER_PAID_HELD — never
 *    ORDER_HELD / HOLD_EXPIRY_REMINDER, whose "pay before the
 *    deadline" wording invites a duplicate payment. Queued even when
 *    the status did not change this sync (HELD -> HELD with PAID
 *    appearing) and even when schedule/price flags block payment:
 *    "we recorded your payment, do not pay again" stays true.
 *    dedupe_key keeps re-retrieves from re-sending it.
 *  - not paid: ORDER_HELD + HOLD_EXPIRY_REMINDER as before, only on
 *    a real transition into HELD (statusChanged) and only while
 *    payment is not blocked (schedule change / price mismatch queue
 *    their own notices instead).
 */
export async function enqueueHeldNotifications(
  client: DbClient,
  orderId: string,
  now: Date,
  opts: { paymentBlocked: boolean; statusChanged?: boolean },
): Promise<void> {
  const { rows } = await client.query<{
    provider_payment_status: string | null;
    pnr: string | null;
    price_mismatch_at: string | Date | null;
    schedule_changed_at: string | Date | null;
    recorded_payment: boolean | null;
  }>(
    `SELECT provider_payment_status, pnr, price_mismatch_at,
            schedule_changed_at,
            EXISTS (SELECT 1 FROM payment_transactions pt
                    WHERE pt.order_id = orders.id
                      AND pt.status IN ('PAID', 'LATE_PAID', 'REFUNDED'))
              AS recorded_payment
     FROM orders WHERE id = $1`,
    [orderId],
  );
  if (rows.length === 0) return;
  if (isProviderPaidStatus(rows[0].provider_payment_status)) {
    // #171: HELD without a PNR is not a confirmed hold — the
    // PROVIDER_PAID_HELD wording ("đã giữ chỗ") would claim one.
    if (rows[0].pnr?.trim()) {
      await enqueueNotification(client, orderId, "PROVIDER_PAID_HELD", now);
    } else if (
      !opts.paymentBlocked &&
      !rows[0].price_mismatch_at &&
      !rows[0].schedule_changed_at
    ) {
      // Blocked-payment orders keep their own provider-paid variants;
      // queueing here would only burn the dedupe key on a row the
      // send guard skips.
      await enqueueNotification(client, orderId, "PROVIDER_PAID_NOT_HELD", now);
    }
    return;
  }
  // #331: gateway money already recorded — ORDER_HELD / reminder
  // "pay before the deadline" wording would invite a second payment.
  if (rows[0].recorded_payment === true) return;
  if (opts.paymentBlocked || opts.statusChanged === false) return;
  await enqueueNotification(client, orderId, "ORDER_HELD", now);
  await enqueueNotification(client, orderId, "HOLD_EXPIRY_REMINDER", now);
}

/** #171: the awaiting-QR notice only reaches orders created inside
 *  this window (mirrors the auto-retrieve bound in hold.ts) — an old
 *  draft's QR may long be dead, and inviting payment on it would be
 *  worse than silence; those belong to the support queue. Applies at
 *  enqueue (dispatch/reconcile/retrieve + sweep backfill) and again
 *  at send time, so a row queued while the order was fresh is still
 *  not sent once the order has aged past the window. */
export const AWAITING_PAYMENT_QR_BACKFILL_MAX_AGE_MS = 48 * 60 * 60 * 1000;

/** #171: is this order still inside the awaiting-QR notice window?
 *  A missing/unparseable created_at fails closed — without a
 *  trustworthy age we cannot tell a live QR from a dead one. */
export function isAwaitingQrNoticeFresh(
  createdAt: string | Date | null | undefined,
  now: Date,
): boolean {
  if (!createdAt) return false;
  const createdMs = new Date(createdAt).getTime();
  if (Number.isNaN(createdMs)) return false;
  return now.getTime() - createdMs <= AWAITING_PAYMENT_QR_BACKFILL_MAX_AGE_MS;
}

/** #171: has the provider payment deadline for the awaiting QR
 *  already passed? The deadline is pay_by first, then hold_until —
 *  the same precedence the lookup page uses to hide the QR and tell
 *  the traveller not to pay (awaitingPaymentPanelView). No recorded
 *  deadline (or an unparseable one, which the page also treats as
 *  "none") is not passed: the notice must never invent a deadline,
 *  and the 48h window above still bounds it. */
export function isAwaitingQrDeadlinePassed(
  payBy: string | Date | null | undefined,
  holdUntil: string | Date | null | undefined,
  now: Date,
): boolean {
  const raw = payBy ?? holdUntil ?? null;
  if (!raw) return false;
  const deadlineMs = new Date(raw).getTime();
  if (Number.isNaN(deadlineMs)) return false;
  return deadlineMs <= now.getTime();
}

/**
 * #171: queue the "awaiting QR payment" notice for an order that is
 * (now) AWAITING_PAYMENT, in the same transaction as the state
 * change. Without it a customer who closes the page has no trace
 * back to the OTP lookup where the QR lives. The stored row decides:
 *  - provider already paid (PAID-like): never invite another QR
 *    payment — the paid confirmation / support flow owns it;
 *  - payment blocked (price mismatch / schedule change, stored flag
 *    or the caller's fresh delta): those notices say do-not-pay, so
 *    this pay-via-QR notice must not be queued alongside;
 *  - no valid provider QR stored yet: the notice points at the QR
 *    on the lookup page, so queueing it now would send the customer
 *    to a page with no QR and burn the dedupe key — a later
 *    retrieve/sweep that lands a valid QR queues it then instead;
 *  - order older than the notice window: its QR may long be dead
 *    (the backfill bound below) — a late retrieve must not invite
 *    payment on it, and must not burn the dedupe key either;
 *  - provider payment deadline (pay_by ?? hold_until, as on the
 *    lookup page) already passed: the page hides the QR and says
 *    do-not-pay, so queueing would only burn the dedupe key on a
 *    row the send guard skips — if the provider extends the
 *    deadline, a later sync can still queue the one notice;
 *  - otherwise queue once — dedupe_key makes dispatch/reconcile/
 *    retrieve re-applies harmless, so callers need not gate on the
 *    status actually changing (an order that entered
 *    AWAITING_PAYMENT before this kind shipped still gets its one
 *    notice on the next sync or the sweep backfill below).
 * Returns true when a new row was queued.
 */
export async function enqueueAwaitingPaymentNotification(
  client: DbClient,
  orderId: string,
  now: Date,
  opts: { paymentBlocked?: boolean } = {},
): Promise<boolean> {
  if (opts.paymentBlocked) return false;
  const { rows } = await client.query<{
    status: string;
    provider_payment_status: string | null;
    price_mismatch_at: string | Date | null;
    schedule_changed_at: string | Date | null;
    provider_payment_instructions: unknown;
    created_at: string | Date | null;
    pay_by: string | Date | null;
    hold_until: string | Date | null;
    recorded_payment: boolean | null;
  }>(
    `SELECT status, provider_payment_status, price_mismatch_at,
            schedule_changed_at, provider_payment_instructions, created_at,
            pay_by, hold_until,
            EXISTS (SELECT 1 FROM payment_transactions pt
                    WHERE pt.order_id = orders.id
                      AND pt.status IN ('PAID', 'LATE_PAID', 'REFUNDED'))
              AS recorded_payment
     FROM orders WHERE id = $1`,
    [orderId],
  );
  if (rows.length === 0) return false;
  const row = rows[0];
  if (row.status !== "AWAITING_PAYMENT") return false;
  if (isProviderPaidStatus(row.provider_payment_status)) {
    // #171: QR already paid but no confirmed hold yet — never invite
    // another QR payment, and never stay silent either: confirm
    // receipt / do-not-pay-again. Price-mismatch / schedule-change
    // orders keep their own provider-paid variants instead.
    if (row.price_mismatch_at || row.schedule_changed_at) return false;
    return enqueueNotification(client, orderId, "PROVIDER_PAID_NOT_HELD", now);
  }
  if (row.price_mismatch_at || row.schedule_changed_at) return false;
  // #331: gateway money recorded — never invite a QR payment on top.
  if (row.recorded_payment === true) return false;
  if (!hasValidProviderQrInstructions(row.provider_payment_instructions)) {
    return false;
  }
  if (!isAwaitingQrNoticeFresh(row.created_at, now)) return false;
  if (isAwaitingQrDeadlinePassed(row.pay_by, row.hold_until, now)) {
    return false;
  }
  return enqueueNotification(client, orderId, "AWAITING_PAYMENT_QR", now);
}

/**
 * Queue the expiry reminder for HELD orders that entered the reminder
 * window without one (e.g. held before OTA-041 shipped). Dedupe makes
 * repeated sweeps harmless. Runs in its own transaction.
 *
 * #171: provider-paid orders (QR already collected) are excluded from
 * the reminder sweep in SQL, before the LIMIT — the reminder's
 * "pay now" wording must never even be queued for them (the send-time
 * guard would only skip it later, wasting the sweep). The same sweep
 * backfills PROVIDER_PAID_HELD for HELD provider-paid orders that
 * have no such row yet (e.g. held before that kind shipped, or the
 * paid status landed without a retrieve sync): the customer still
 * gets the "payment recorded, do not pay again" confirmation, and
 * the dedupe_key / NOT EXISTS pair keeps re-sweeps from re-sending.
 * The same sweep backfills AWAITING_PAYMENT_QR for recent
 * AWAITING_PAYMENT orders with no such row (entered the state before
 * that kind shipped, or an enqueue was missed): provider-paid,
 * payment-blocked (price mismatch / schedule change) and
 * no-valid-QR orders are excluded in SQL before the LIMIT, only
 * orders created inside AWAITING_PAYMENT_QR_BACKFILL_MAX_AGE_MS are
 * reached, and orders whose provider payment deadline
 * (pay_by ?? hold_until) has passed are excluded the same way.
 */
export async function enqueueDueReminders(db: Db, now: Date = new Date()): Promise<number> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // SQL mirror of isProviderPaidStatus (keep the two in step).
    const providerPaidSql =
      "regexp_replace(upper(trim(COALESCE(provider_payment_status, ''))), '[\\s_-]+', '_', 'g') IN ('PAID', 'PAID_FULL', 'PAID_IN_FULL', 'FULLY_PAID', 'PAYMENT_IN_FULL', 'SUCCESS', 'SUCCESSFUL', 'PAYMENT_SUCCESS', 'PAYMENT_SUCCESSFUL', 'PAYMENT_PAID', 'PAYMENT_COMPLETED', 'PAYMENT_COMPLETE', 'PAYMENT_DONE', 'COMPLETED', 'COMPLETE', 'DONE', 'SETTLED', 'FULLY_SETTLED', 'PAYMENT_SETTLED')";
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM orders
       WHERE status = 'HELD' AND schedule_changed_at IS NULL AND price_mismatch_at IS NULL AND hold_until IS NOT NULL
         AND NOT (${providerPaidSql})
         AND NOT EXISTS (SELECT 1 FROM payment_transactions pt
                         WHERE pt.order_id = orders.id
                           AND pt.status IN ('PAID', 'LATE_PAID', 'REFUNDED'))
         AND hold_until > $1::timestamptz
         AND hold_until <= $2::timestamptz
       ORDER BY hold_until ASC LIMIT 20`,
      [now, new Date(now.getTime() + REMINDER_LEAD_MS)],
    );
    let queued = 0;
    for (const r of rows) {
      if (await enqueueNotification(client, r.id, "HOLD_EXPIRY_REMINDER", now)) queued += 1;
    }
    const { rows: paidRows } = await client.query<{ id: string }>(
      `SELECT id FROM orders
       WHERE status = 'HELD' AND ${providerPaidSql}
         AND pnr IS NOT NULL AND btrim(pnr) <> ''
         AND NOT EXISTS (
           SELECT 1 FROM notification_outbox n
           WHERE n.dedupe_key = 'order:' || orders.id::text || ':PROVIDER_PAID_HELD'
         )
       ORDER BY created_at ASC LIMIT 20`,
    );
    for (const r of paidRows) {
      if (await enqueueNotification(client, r.id, "PROVIDER_PAID_HELD", now)) queued += 1;
    }
    // #171: backfill PROVIDER_PAID_NOT_HELD for provider-paid orders
    // whose hold is not confirmed (AWAITING_PAYMENT, or HELD without
    // a PNR) with no such row yet — e.g. the paid status landed
    // before this kind shipped. Blocked-payment orders keep their
    // own provider-paid variants. NOT EXISTS + dedupe own re-sweeps.
    const { rows: paidNotHeldRows } = await client.query<{ id: string }>(
      `SELECT id FROM orders
       WHERE ${providerPaidSql}
         AND price_mismatch_at IS NULL AND schedule_changed_at IS NULL
         AND (status = 'AWAITING_PAYMENT'
              OR (status = 'HELD' AND (pnr IS NULL OR btrim(pnr) = '')))
         AND NOT EXISTS (
           SELECT 1 FROM notification_outbox n
           WHERE n.dedupe_key = 'order:' || orders.id::text || ':PROVIDER_PAID_NOT_HELD'
         )
       ORDER BY created_at ASC LIMIT 20`,
    );
    for (const r of paidNotHeldRows) {
      if (await enqueueNotification(client, r.id, "PROVIDER_PAID_NOT_HELD", now)) queued += 1;
    }
    // SQL pre-filter mirrors hasValidProviderQrInstructions (https
    // QR URL + positive numeric amount) so orders with no scannable
    // QR do not consume the LIMIT; the helper re-checks in JS and
    // stays the authority (credential/length rules live there).
    const { rows: awaitingRows } = await client.query<{ id: string }>(
      `SELECT id FROM orders
       WHERE status = 'AWAITING_PAYMENT'
         AND NOT (${providerPaidSql})
         AND NOT EXISTS (SELECT 1 FROM payment_transactions pt
                         WHERE pt.order_id = orders.id
                           AND pt.status IN ('PAID', 'LATE_PAID', 'REFUNDED'))
         AND price_mismatch_at IS NULL AND schedule_changed_at IS NULL
         AND created_at >= $1::timestamptz
         AND (COALESCE(pay_by, hold_until) IS NULL
              OR COALESCE(pay_by, hold_until) > $2::timestamptz)
         AND jsonb_typeof(provider_payment_instructions -> 'qrCodeUrl') = 'string'
         AND provider_payment_instructions ->> 'qrCodeUrl' LIKE 'https://%'
         AND jsonb_typeof(provider_payment_instructions -> 'paymentAmountVnd') = 'number'
         AND (provider_payment_instructions ->> 'paymentAmountVnd')::numeric >= 0.5
         AND (provider_payment_instructions ->> 'paymentAmountVnd')::numeric <= 9007199254740991
         AND NOT EXISTS (
           SELECT 1 FROM notification_outbox n
           WHERE n.dedupe_key = 'order:' || orders.id::text || ':AWAITING_PAYMENT_QR'
         )
       ORDER BY created_at ASC LIMIT 20`,
      [new Date(now.getTime() - AWAITING_PAYMENT_QR_BACKFILL_MAX_AGE_MS), now],
    );
    for (const r of awaitingRows) {
      if (await enqueueAwaitingPaymentNotification(client, r.id, now)) queued += 1;
    }
    await client.query("COMMIT");
    return queued;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/* ---- sending ---- */

export type NotifyOutcome =
  | { action: "idle" }
  | {
      action: "sent" | "skipped" | "retry" | "failed";
      notificationId: string;
      orderId: string;
      kind: NotificationKind;
      attempts: number;
    };

interface NotificationRow {
  id: string;
  dedupe_key: string;
  status: string;
  order_id: string;
  kind: NotificationKind;
  channel: string;
  destination_encrypted: string;
  payload: NotificationPayload;
  attempts: number;
  order_status: string;
  hold_until: string | Date | null;
  schedule_changed_at: string | Date | null;
  /** OTA-044: post-hold price mismatch flag (send-time guard). */
  price_mismatch_at: string | Date | null;
  /** OTA-057: current ticket version (latest TICKETED attempt), or
   *  null when the order has none — TICKET_ISSUED send-time guard. */
  current_ticket_attempt_id: string | null;
  /** #171: current provider paymentStatus (send-time guard). */
  provider_payment_status: string | null;
  /** #171: current stored QR instructions (send-time guard — the
   *  awaiting-QR notice is only sent while a valid QR is stored). */
  provider_payment_instructions: unknown;
  /** #171: order creation time (send-time guard — the awaiting-QR
   *  notice is only sent while the order is inside its window). */
  order_created_at: string | Date | null;
  /** #171: provider payment deadline (send-time guard — the
   *  awaiting-QR notice is only sent before pay_by ?? hold_until). */
  pay_by: string | Date | null;
  /** #171: current PNR (send-time guard — PROVIDER_PAID_NOT_HELD is
   *  only sent while no confirmed hold exists). Never rendered. */
  pnr: string | null;
  /** #331: gateway money recorded now (send-time guard + wording). */
  gateway_recorded_payment: boolean | null;
  /** #361: recorded agency refund now (send-time wording). */
  agency_refunded_total_vnd: unknown;
  agency_held_vnd: unknown;
  /** #383: recorded gateway refund now (send-time wording). */
  gateway_refunded_total_vnd: unknown;
  gateway_paid_vnd: unknown;
}

const CLAIM_NOTIFICATION_SQL = `
  SELECT n.id, n.dedupe_key, n.status, n.order_id, n.kind, n.channel, n.destination_encrypted,
         n.payload, n.attempts, o.status AS order_status, o.hold_until, o.schedule_changed_at, o.price_mismatch_at,
         t.id AS current_ticket_attempt_id, o.provider_payment_status,
         o.provider_payment_instructions, o.created_at AS order_created_at,
         o.pay_by, o.pnr,
         EXISTS (SELECT 1 FROM payment_transactions pt
                 WHERE pt.order_id = o.id
                   AND pt.status IN ('PAID', 'LATE_PAID', 'REFUNDED'))
           AS gateway_recorded_payment,
         ${agencyRefundedTotalSql("o")} AS agency_refunded_total_vnd,
         COALESCE(o.booked_total_price_vnd, o.total_price_vnd)
           AS agency_held_vnd,
         ${gatewayRefundedTotalSql("o")} AS gateway_refunded_total_vnd,
         ${gatewayPaidTotalSql("o")} AS gateway_paid_vnd
  FROM notification_outbox n
  JOIN orders o ON o.id = n.order_id
  LEFT JOIN LATERAL (
    SELECT id FROM ticketing_attempts
    WHERE order_id = o.id AND status = 'TICKETED'
    ORDER BY created_at DESC, id DESC LIMIT 1
  ) t ON true
  WHERE ((n.status = 'PENDING'
    AND n.scheduled_for <= $1::timestamptz
    AND (n.next_attempt_at IS NULL OR n.next_attempt_at <= $1::timestamptz))
    OR (n.status = 'SENDING'
    AND n.updated_at <= $1::timestamptz - ($2::bigint * interval '1 millisecond')))
  ORDER BY n.scheduled_for ASC, n.created_at ASC
  LIMIT 1
  FOR UPDATE OF n SKIP LOCKED`;

/**
 * Send-time guard (TC-30): a notification only goes out while it still
 * describes the order. In particular the reminder requires HELD +
 * deadline ahead — expired/ticketed/otherwise-moved orders are never
 * reminded. Returns a skip reason, or null to send.
 */
export function skipReason(
  kind: NotificationKind,
  orderStatus: string,
  holdUntil: Date | null,
  now: Date,
  scheduleChangedAt: Date | null = null,
  priceMismatchAt: Date | null = null,
  /** OTA-057 (TICKET_ISSUED): version the row was queued for vs the
   *  order's current TICKETED attempt. Both must be present and
   *  equal — a superseded version's email is never sent. */
  ticket?: {
    payloadAttemptId: string | null;
    currentAttemptId: string | null;
  },
  /** #171: provider already took the money — pay-now wording must
   *  never go out, and the paid confirmation must not go out for an
   *  order that is no longer provider-paid. */
  providerPaymentStatus: string | null = null,
  /** #171 (AWAITING_PAYMENT_QR): the order's currently stored QR
   *  instructions — the notice points at the QR on the lookup page,
   *  so it only goes out while a valid QR is actually stored. */
  providerPaymentInstructions: unknown = null,
  /** #171 (AWAITING_PAYMENT_QR): when the order was created — the
   *  notice only goes out inside the notice window; a row queued
   *  while the order was fresh must not invite payment on a QR
   *  that may have died while the row waited. */
  orderCreatedAt: string | Date | null = null,
  /** #171 (AWAITING_PAYMENT_QR): the provider payment deadline —
   *  pay_by first, then holdUntil, as on the lookup page; once it
   *  passes the page hides the QR, so the notice must not invite
   *  payment either. */
  providerPayBy: string | Date | null = null,
  /** #171 (PROVIDER_PAID_NOT_HELD): the order's current PNR — once a
   *  confirmed hold exists, PROVIDER_PAID_HELD owns the confirmation
   *  and this "hold not confirmed yet" notice must not go out. */
  providerPnr: string | null | undefined = undefined,
  /** #331: gateway money already recorded — pay-now wording must
   *  never go out, exactly as for provider-QR money. */
  recordedPayment: boolean = false,
): string | null {
  switch (kind) {
    case "AWAITING_PAYMENT_QR":
      // #171: QR paid after queueing — never invite another payment;
      // the paid confirmation / support flow owns the order now.
      if (isProviderPaidStatus(providerPaymentStatus)) {
        return "provider already paid, do not invite payment again";
      }
      if (recordedPayment) {
        return "gateway payment already recorded, do not invite payment again";
      }
      if (scheduleChangedAt) return "schedule changed, payment stopped";
      if (priceMismatchAt) return "price mismatch after hold, payment stopped";
      if (orderStatus !== "AWAITING_PAYMENT") {
        return `order is ${orderStatus}, not AWAITING_PAYMENT`;
      }
      if (isAwaitingQrDeadlinePassed(providerPayBy, holdUntil, now)) {
        return "provider payment deadline passed";
      }
      // QR removed/invalid after queueing — the lookup page shows
      // no QR to scan, so the notice would only mislead.
      if (!hasValidProviderQrInstructions(providerPaymentInstructions)) {
        return "no valid provider QR stored, nothing to scan";
      }
      // Order aged past the notice window while the row waited —
      // its QR may be dead; the support queue owns it now.
      if (!isAwaitingQrNoticeFresh(orderCreatedAt, now)) {
        return "awaiting QR notice window passed, QR may be dead";
      }
      return null;
    case "PROVIDER_PAID_NOT_HELD":
      if (!isProviderPaidStatus(providerPaymentStatus)) {
        return "provider payment no longer recorded as paid";
      }
      if (scheduleChangedAt) return "schedule changed, payment stopped";
      if (priceMismatchAt) return "price mismatch after hold, payment stopped";
      if (orderStatus === "HELD" && providerPnr?.trim()) {
        return "hold confirmed with PNR, PROVIDER_PAID_HELD owns it";
      }
      return orderStatus === "AWAITING_PAYMENT" || orderStatus === "HELD"
        ? null
        : `order is ${orderStatus}, not awaiting payment or held without PNR`;
    case "PROVIDER_PAID_HELD":
      if (orderStatus !== "HELD") return `order is ${orderStatus}, not HELD`;
      if (!isProviderPaidStatus(providerPaymentStatus)) {
        return "provider payment no longer recorded as paid";
      }
      // Rows queued before the PNR gate shipped must not claim a
      // confirmed hold that does not exist; PROVIDER_PAID_NOT_HELD
      // owns HELD-without-PNR. (Production always passes o.pnr;
      // undefined only from legacy direct calls.)
      if (providerPnr !== undefined && !providerPnr?.trim()) {
        return "hold not confirmed with PNR, PROVIDER_PAID_NOT_HELD owns it";
      }
      return null;
    case "ORDER_HELD":
      // #171: QR paid after this row was queued — PROVIDER_PAID_HELD
      // confirms receipt instead; never invite a second payment.
      if (isProviderPaidStatus(providerPaymentStatus)) {
        return "provider already paid, do not invite payment again";
      }
      if (recordedPayment) {
        return "gateway payment already recorded, do not invite payment again";
      }
      // OTA-043: a schedule-changed hold gets SCHEDULE_CHANGED instead.
      if (scheduleChangedAt) return "schedule changed, payment stopped";
      // OTA-044: a price-mismatch hold gets PRICE_MISMATCH instead.
      if (priceMismatchAt) return "price mismatch after hold, payment stopped";
      return orderStatus === "HELD" ? null : `order is ${orderStatus}, no longer HELD`;
    case "ORDER_PARTIAL":
      return orderStatus === "PARTIAL" ? null : `order is ${orderStatus}, not PARTIAL`;
    case "SCHEDULE_CHANGED":
      if (orderStatus !== "HELD") return `order is ${orderStatus}, not HELD`;
      return scheduleChangedAt ? null : "no schedule change recorded";
    case "PRICE_MISMATCH":
      // #171: the mismatch is also flagged (and this notice queued)
      // while the Airdata draft is still AWAITING_PAYMENT — book and
      // retrieve both call applyPriceMismatch there. Requiring HELD
      // skipped that row and burned the dedupe key, and the later
      // HELD transition never re-queues (flag already set), so the
      // customer got no mismatch notice at all. The template claims
      // no hold and carries provider-paid / unpaid variants, so it
      // is truthful in both states; terminal states keep their own
      // notices (ORDER_EXPIRED / ORDER_REJECTED).
      if (orderStatus !== "HELD" && orderStatus !== "AWAITING_PAYMENT") {
        return `order is ${orderStatus}, not HELD or AWAITING_PAYMENT`;
      }
      return priceMismatchAt ? null : "no price mismatch recorded";
    case "HOLD_EXPIRY_REMINDER":
      if (isProviderPaidStatus(providerPaymentStatus)) {
        return "provider already paid, do not invite payment again";
      }
      if (recordedPayment) {
        return "gateway payment already recorded, do not invite payment again";
      }
      if (scheduleChangedAt) return "schedule changed, payment stopped";
      if (priceMismatchAt) return "price mismatch after hold, payment stopped";
      if (orderStatus !== "HELD") return `order is ${orderStatus}, not HELD`;
      if (!holdUntil || holdUntil.getTime() <= now.getTime()) return "hold deadline passed";
      return null;
    case "ORDER_REJECTED":
      return orderStatus === "REJECTED" ? null : `order is ${orderStatus}, not REJECTED`;
    case "ORDER_EXPIRED":
      return orderStatus === "EXPIRED" ? null : `order is ${orderStatus}, not EXPIRED`;
    case "TICKET_ISSUED":
      // TC-38: paid-but-unticketed (or no-longer-ticketed) orders
      // never get a ticket email, and neither does a superseded
      // ticket version.
      if (orderStatus !== "TICKETED") {
        return `order is ${orderStatus}, not TICKETED`;
      }
      if (!ticket?.payloadAttemptId || !ticket.currentAttemptId ||
          ticket.payloadAttemptId !== ticket.currentAttemptId) {
        return "ticket version superseded";
      }
      return null;
  }
}

async function readBrand(client: DbClient): Promise<BrandWording> {
  const { rows } = await client.query<{ config: Record<string, unknown> }>(
    `SELECT config FROM "SystemConfig" WHERE id = 'global'`,
  );
  const config = rows[0]?.config ?? {};
  return {
    brandName: typeof config.brandName === "string" ? config.brandName : "Muse Travel",
    supportChannelLabel:
      typeof config.supportChannelLabel === "string" ? config.supportChannelLabel : "Hỗ trợ Muse",
  };
}

/**
 * Process at most one due notification — two-phase outbox (#125):
 *   tx1: claim (PENDING due, or stale SENDING) -> commit SENDING +
 *        attempts, so the claim survives a crash;
 *   send OUTSIDE any transaction, with idempotencyKey = dedupe_key;
 *   tx2: record SENT / retry-PENDING / FAILED, only while the row
 *        is still SENDING.
 * A crash after send but before tx2 leaves a stale SENDING row that
 * is re-sent with the SAME idempotency key (provider must dedupe);
 * it can never roll back to an unclaimed PENDING. Send errors never
 * touch the order.
 */
export async function processNotificationOnce(
  db: Db,
  sender: NotificationSender,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<NotifyOutcome> {
  const client = await db.connect();
  try {
    // ---- tx1: claim + commit ----
    let row: NotificationRow;
    let attempts: number;
    let brand: BrandWording;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<NotificationRow>(CLAIM_NOTIFICATION_SQL, [
        now,
        STALE_SENDING_MS,
      ]);
      if (rows.length === 0) {
        await client.query("COMMIT");
        return { action: "idle" };
      }
      row = rows[0];
      const holdUntil = row.hold_until ? new Date(row.hold_until) : null;
      const reason = skipReason(row.kind, row.order_status, holdUntil, now,
        row.schedule_changed_at ? new Date(row.schedule_changed_at) : null,
        row.price_mismatch_at ? new Date(row.price_mismatch_at) : null,
        {
          payloadAttemptId: row.payload?.attemptId ?? null,
          currentAttemptId: row.current_ticket_attempt_id ?? null,
        },
        row.provider_payment_status ?? null,
        row.provider_payment_instructions ?? null,
        row.order_created_at ?? null,
        row.pay_by ?? null,
        row.pnr ?? null,
        row.gateway_recorded_payment === true);
      if (reason) {
        await client.query(
          `UPDATE notification_outbox
           SET status = 'SKIPPED', destination_encrypted = '', last_error = $2,
               updated_at = $3::timestamptz
           WHERE id = $1 AND status IN ('PENDING', 'SENDING')`,
          [row.id, reason, now],
        );
        await client.query("COMMIT");
        return {
          action: "skipped",
          notificationId: row.id,
          orderId: row.order_id,
          kind: row.kind,
          attempts: row.attempts,
        };
      }
      if (row.status === "SENDING" && row.attempts >= MAX_SEND_ATTEMPTS) {
        // Abandoned claim with no attempts left: outcome unknown,
        // do not send again.
        await client.query(
          `UPDATE notification_outbox
           SET status = 'FAILED', destination_encrypted = '',
               last_error = 'send outcome unknown after abandoned claim',
               updated_at = $2::timestamptz
           WHERE id = $1 AND status = 'SENDING'`,
          [row.id, now],
        );
        await client.query("COMMIT");
        return {
          action: "failed",
          notificationId: row.id,
          orderId: row.order_id,
          kind: row.kind,
          attempts: row.attempts,
        };
      }
      attempts = row.attempts + 1;
      await client.query(
        `UPDATE notification_outbox
         SET status = 'SENDING', attempts = $2, updated_at = $3::timestamptz
         WHERE id = $1 AND status IN ('PENDING', 'SENDING')`,
        [row.id, attempts, now],
      );
      brand = await readBrand(client);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    }

    // ---- send outside any transaction ----
    try {
      // OTA-057: mint the signed itinerary link only now, for the
      // verified current ticket version (guard above). It goes
      // into the outbound message and nowhere else — not the
      // outbox row, not the log. A mint failure (e.g. secret
      // removed in production) is a send failure: retry/backoff
      // on the outbox row, order untouched.
      const itinerary = row.kind === "TICKET_ISSUED"
        ? mintItineraryLink(
            row.order_id, row.payload.attemptId as string, now, env,
          )
        : undefined;
      // #171: QR payment may land after queueing — merge the flag
      // captured at enqueue with the current provider status (OR:
      // once paid is known, wording never falls back to unpaid).
      const { subject, body } = renderNotification(
        row.kind,
        {
          ...row.payload,
          providerPaid:
            row.payload?.providerPaid === true ||
            isProviderPaidStatus(row.provider_payment_status),
          recordedPayment:
            row.payload?.recordedPayment === true ||
            row.gateway_recorded_payment === true,
          // #361: refund recorded after queueing wins the wording
          // (max/OR merge, never back to "invite cancel/refund").
          agencyRefundedTotalVnd: Math.max(
            row.payload?.agencyRefundedTotalVnd ?? 0,
            row.gateway_recorded_payment === true
              ? 0 : Number(row.agency_refunded_total_vnd ?? 0),
          ),
          agencyRefundFullyRecorded:
            row.payload?.agencyRefundFullyRecorded === true ||
            (row.gateway_recorded_payment !== true &&
              Number(row.agency_refunded_total_vnd ?? 0) > 0 &&
              Number(row.agency_refunded_total_vnd ?? 0) >=
                Number(row.agency_held_vnd ?? 0)),
          // #383: gateway refund recorded after queueing wins the
          // wording the same way (max/OR merge).
          gatewayRefundedTotalVnd: Math.max(
            row.payload?.gatewayRefundedTotalVnd ?? 0,
            row.gateway_recorded_payment === true
              ? Number(row.gateway_refunded_total_vnd ?? 0) : 0,
          ),
          gatewayRefundFullyRecorded:
            row.payload?.gatewayRefundFullyRecorded === true ||
            (row.gateway_recorded_payment === true &&
              Number(row.gateway_refunded_total_vnd ?? 0) > 0 &&
              Number(row.gateway_paid_vnd ?? 0) > 0 &&
              Number(row.gateway_refunded_total_vnd ?? 0) >=
                Number(row.gateway_paid_vnd ?? 0)),
        },
        brand,
        itinerary,
      );
      await sender.send({
        kind: row.kind,
        channel: row.channel,
        destination: decryptField(row.destination_encrypted),
        subject,
        body,
        idempotencyKey: row.dedupe_key ?? row.id,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "send failed";
      const exhausted = attempts >= MAX_SEND_ATTEMPTS;
      // ---- tx2: record the failure ----
      try {
        await client.query("BEGIN");
        await client.query(
          `UPDATE notification_outbox
           SET status = $2, attempts = $3,
               next_attempt_at = $4::timestamptz, last_error = $5,
               destination_encrypted = CASE WHEN $2 = 'FAILED' THEN '' ELSE destination_encrypted END,
               updated_at = $6::timestamptz
           WHERE id = $1 AND status = 'SENDING'`,
          [
            row.id,
            exhausted ? "FAILED" : "PENDING",
            attempts,
            exhausted ? null : new Date(now.getTime() + sendRetryDelayMs(attempts)),
            scrubStoredError(message).slice(0, 500),
            now,
          ],
        );
        await client.query("COMMIT");
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw txErr;
      }
      return {
        action: exhausted ? "failed" : "retry",
        notificationId: row.id,
        orderId: row.order_id,
        kind: row.kind,
        attempts,
      };
    }

    // ---- tx2: record success ----
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE notification_outbox
         SET status = 'SENT', attempts = $2, destination_encrypted = '',
             sent_at = $3::timestamptz, last_error = NULL, updated_at = $3::timestamptz
         WHERE id = $1 AND status = 'SENDING'`,
        [row.id, attempts, now],
      );
      await client.query("COMMIT");
    } catch (err) {
      // Row stays SENDING; stale reclaim re-sends with the same
      // idempotency key instead of duplicating the message.
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    }
    return {
      action: "sent",
      notificationId: row.id,
      orderId: row.order_id,
      kind: row.kind,
      attempts,
    };
  } finally {
    client.release();
  }
}

/* ---- OTA-040 OTP queue, drained through the same seam ---- */

export type OtpOutcome =
  | { action: "idle" }
  | { action: "otp-sent" | "otp-expired" | "otp-failed"; outboxId: string; channel: string };

interface OtpRow {
  id: string;
  status: string;
  channel: string;
  destination_encrypted: string;
  otp_encrypted: string;
  expires_at: string | Date;
}

const CLAIM_OTP_SQL = `
  SELECT id, status, channel, destination_encrypted, otp_encrypted, expires_at
  FROM order_lookup_otp_outbox
  WHERE status = 'PENDING'
     OR (status = 'SENDING'
         AND updated_at <= $1::timestamptz - ($2::bigint * interval '1 millisecond'))
  ORDER BY created_at ASC
  LIMIT 1
  FOR UPDATE SKIP LOCKED`;

/**
 * Deliver at most one queued order-lookup OTP — two-phase (#125):
 * claim commits SENDING before send; send runs outside any
 * transaction with idempotencyKey = outbox id; outcome is recorded
 * in a separate transaction. A stale SENDING row (crash after
 * claim, possibly after send) is reclaimed and re-sent with the
 * same key/code while still live. Expired rows are marked EXPIRED
 * and never sent; sent/expired/failed rows have their encrypted
 * destination + OTP cleared. The OTP itself is never logged.
 */
export async function processOtpOnce(
  db: Db,
  sender: NotificationSender,
  now: Date = new Date(),
): Promise<OtpOutcome> {
  const client = await db.connect();
  try {
    // ---- tx1: claim + commit ----
    let row: OtpRow;
    let brand: BrandWording;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<OtpRow>(CLAIM_OTP_SQL, [now, STALE_SENDING_MS]);
      if (rows.length === 0) {
        await client.query("COMMIT");
        return { action: "idle" };
      }
      row = rows[0];
      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        await client.query(
          `UPDATE order_lookup_otp_outbox
           SET status = 'EXPIRED', destination_encrypted = '', otp_encrypted = '',
               updated_at = $2::timestamptz
           WHERE id = $1 AND status IN ('PENDING', 'SENDING')`,
          [row.id, now],
        );
        await client.query("COMMIT");
        return { action: "otp-expired", outboxId: row.id, channel: row.channel };
      }
      await client.query(
        `UPDATE order_lookup_otp_outbox
         SET status = 'SENDING', updated_at = $2::timestamptz
         WHERE id = $1 AND status IN ('PENDING', 'SENDING')`,
        [row.id, now],
      );
      brand = await readBrand(client);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    }

    // ---- send outside any transaction ----
    let sendFailed = false;
    try {
      const { subject, body } = renderOtpMessage(decryptField(row.otp_encrypted), brand);
      await sender.send({
        kind: "ORDER_LOOKUP_OTP",
        channel: row.channel,
        destination: decryptField(row.destination_encrypted),
        subject,
        body,
        idempotencyKey: `otp:${row.id}`,
      });
    } catch {
      // One shot: the OTP lives 5 minutes, a retry queue would mostly
      // deliver dead codes. The customer can request a new OTP.
      sendFailed = true;
    }

    // ---- tx2: record outcome ----
    try {
      await client.query("BEGIN");
      if (sendFailed) {
        await client.query(
          `UPDATE order_lookup_otp_outbox
           SET status = 'FAILED', destination_encrypted = '', otp_encrypted = '',
               updated_at = $2::timestamptz
           WHERE id = $1 AND status = 'SENDING'`,
          [row.id, now],
        );
      } else {
        await client.query(
          `UPDATE order_lookup_otp_outbox
           SET status = 'SENT', destination_encrypted = '', otp_encrypted = '',
               sent_at = $2::timestamptz, updated_at = $2::timestamptz
           WHERE id = $1 AND status = 'SENDING'`,
          [row.id, now],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      // Row stays SENDING; stale reclaim re-sends the same code
      // with the same idempotency key while it is still live.
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    }
    return {
      action: sendFailed ? "otp-failed" : "otp-sent",
      outboxId: row.id,
      channel: row.channel,
    };
  } finally {
    client.release();
  }
}
