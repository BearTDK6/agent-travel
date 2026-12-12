/**
 * OTA-040 (TC-26/TC-27): order lookup by code/PNR + contact, proven by
 * a one-time OTP, granting a short-lived read-only view of one order.
 *
 * Anti-enumeration rules (the acceptance criteria):
 * - POST /order-lookup/challenges always answers the same 202 shape,
 *   whether the code/contact matched, matched nothing, matched several
 *   orders sharing a code, or hit the send limit. Only an exact single
 *   match creates a usable challenge and queues an OTP delivery.
 * - Verify failures are one generic 401: wrong OTP, expired, already
 *   used, too many attempts, decoy challenge and wrong session are
 *   indistinguishable.
 * - The OTP itself is never returned by the API and never logged; at
 *   rest only its HMAC is kept on the challenge. The delivery outbox
 *   holds it encrypted (pii.ts) until the sender (OTA-041 / a real
 *   email/SMS provider) delivers and clears it.
 */
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export const LOOKUP_OTP_TTL_MS = 5 * 60_000;
export const LOOKUP_GRANT_TTL_MS = 15 * 60_000;
export const LOOKUP_MAX_ATTEMPTS = 5;
/** Challenges (real + decoy) per code+contact and per session, per window. */
export const LOOKUP_MAX_CHALLENGES_PER_KEY = 3;
export const LOOKUP_MAX_CHALLENGES_PER_SESSION = 10;
export const LOOKUP_WINDOW_MS = 15 * 60_000;

export const LOOKUP_GENERIC_MESSAGE =
  "Nếu mã và thông tin liên hệ khớp với một đơn, mã OTP sẽ được gửi tới liên hệ đó. Vui lòng kiểm tra và nhập mã trong 5 phút.";

/** Order codes / PNRs compare without case, spaces or hyphens. */
export function normalizeLookupCode(raw: string): string {
  return raw.replace(/[\s-]/g, "").toUpperCase();
}
export function isPlausibleLookupCode(code: string): boolean {
  return /^[A-Z0-9]{4,20}$/.test(code);
}

export type LookupChannel = "email" | "phone";
export interface NormalizedContact {
  channel: LookupChannel;
  /** Canonical form used for matching: lower-cased email, or VN phone
   *  digits with +84 folded to 0. */
  value: string;
}
export function normalizeLookupContact(raw: string): NormalizedContact | null {
  const trimmed = raw.trim();
  if (trimmed.includes("@")) {
    const value = trimmed.toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? { channel: "email", value } : null;
  }
  let digits = trimmed.replace(/\D/g, "");
  if (digits.startsWith("84") && digits.length >= 11) digits = `0${digits.slice(2)}`;
  return digits.length >= 9 && digits.length <= 11 ? { channel: "phone", value: digits } : null;
}
/** Does the contact stored on an order match the normalised input? */
export function contactMatches(
  stored: { email: string; phone: string },
  input: NormalizedContact,
): boolean {
  const storedNorm = normalizeLookupContact(
    input.channel === "email" ? stored.email : stored.phone,
  );
  return storedNorm !== null && storedNorm.value === input.value;
}

function lookupSecret(): string {
  // Dedicated secret when set; otherwise reuse the session secret (same
  // dev-placeholder caveat as csrfTokenFor in app.ts).
  return (
    process.env.OTP_HASH_SECRET ||
    process.env.SESSION_SECRET ||
    "dev-only-not-a-real-secret-change-me"
  );
}
const hmac = (purpose: string, value: string): string =>
  createHmac("sha256", lookupSecret()).update(`${purpose}:${value}`).digest("hex");

/** Rate-limit / audit key for a code+contact pair — never the raw values. */
export const lookupRequestKeyHash = (code: string, contact: NormalizedContact): string =>
  hmac("lookup-request", `${code}|${contact.channel}|${contact.value}`);
export const lookupContactHash = (contact: NormalizedContact): string =>
  hmac("lookup-contact", `${contact.channel}|${contact.value}`);
/** OTP is stored only as this HMAC, bound to its challenge. */
export const hashLookupOtp = (challengeId: string, otp: string): string =>
  hmac("lookup-otp", `${challengeId}|${otp}`);
export const hashLookupGrant = (grant: string): string => hmac("lookup-grant", grant);

export function generateOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}
export function generateGrantToken(): string {
  return randomBytes(32).toString("base64url");
}
export function hashesEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** a***@example.com / ***4567 — enough to recognise, not to reuse. */
export function maskContact(contact: { email: string; phone: string }): string {
  const email = contact.email.trim();
  const at = email.indexOf("@");
  if (at > 0) return `${email[0]}***${email.slice(at)}`;
  const digits = contact.phone.replace(/\D/g, "");
  return digits.length >= 4 ? `***${digits.slice(-4)}` : "***";
}

/**
 * OTP delivery seam. The default sender queues into the store outbox
 * (encrypted) for OTA-041 / a real provider to send; tests inject a
 * capturing sender. Implementations must never log the OTP.
 */
export interface OtpSender {
  send(input: {
    challengeId: string;
    channel: LookupChannel;
    destination: string;
    otp: string;
    expiresAt: string;
  }): Promise<void>;
}
