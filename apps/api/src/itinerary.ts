/**
 * OTA-057 (#58): itinerary delivery link — a signed, expiring,
 * read-only capability for ONE ticket version of ONE order
 * (see docs/itinerary-delivery.md).
 *
 * Design choices that shape this module:
 *  - The token is minted by the worker at SEND time (mirrored in
 *    apps/worker/src/notify.ts, like the enc:v1: decryption mirror)
 *    and is never stored: not in notification_outbox (payload or
 *    dedupe key), not in order events/audit, not in logs. The only
 *    place the raw token exists is the message handed to the sender
 *    seam and the customer's link. A leaked outbox/backup therefore
 *    contains no usable itinerary link.
 *  - Token = `v1.<orderId>.<attemptId>.<expSeconds>.<sig>` where
 *    attemptId is the verified TICKETED ticketing attempt — the
 *    ticket VERSION. A future re-issue (new attempt) makes every
 *    link for the old version fail the version check in the store,
 *    and the outbox dedupe key carries the same attemptId so the
 *    new version gets exactly one new notification row.
 *  - sig = HMAC-SHA256(secret, "itinerary:v1:<orderId>:<attemptId>:<exp>")
 *    compared with timingSafeEqual. The purpose prefix domain-
 *    separates this use when the secret falls back to SESSION_SECRET
 *    (same pattern as OTP_HASH_SECRET, order-lookup.ts).
 *  - Secret: ITINERARY_LINK_SECRET, else SESSION_SECRET. Production
 *    with neither fails fast at startup (assertItineraryLinkConfigured
 *    in createApp; the worker asserts the same in its main) instead
 *    of signing customer links with the public dev placeholder.
 *    Outside production the placeholder keeps local dev zero-config,
 *    exactly like session.ts. API and worker MUST resolve the same
 *    secret or every emailed link fails verification (fail closed:
 *    generic 404, no itinerary leaks).
 *  - Lifetime: ITINERARY_LINK_TTL_HOURS, default 72, bounded
 *    1..720; a malformed value fails fast rather than silently
 *    minting links with a guessed lifetime.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** Same dev placeholder as session.ts / order-lookup.ts. */
const DEV_PLACEHOLDER = "dev-only-not-a-real-secret-change-me";

export const ITINERARY_LINK_DEFAULT_TTL_HOURS = 72;
export const ITINERARY_LINK_MAX_TTL_HOURS = 720;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ItineraryTokenClaims {
  orderId: string;
  /** Ticket version: the verified TICKETED ticketing attempt id. */
  attemptId: string;
  /** Expiry instant (the caller answers 410 once this has passed). */
  expiresAt: string;
}

/**
 * Signing secret for itinerary links. Throws in production when no
 * real secret is configured — never sign with the dev placeholder
 * there. Rotating the secret invalidates outstanding links (they
 * fail verification with the generic 404); customers then need a
 * fresh link via support / order lookup.
 */
export function itineraryLinkSecret(
  env: NodeJS.ProcessEnv = process.env,
): string {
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
  return DEV_PLACEHOLDER;
}

/** Link lifetime in milliseconds; malformed env fails fast. */
export function itineraryLinkTtlMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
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

/**
 * Optional public origin the worker prefixes to the link path
 * (e.g. https://example.com). Unset -> the email carries the bare
 * path; a real deployment must set it so the link is clickable
 * from an inbox. A malformed value fails fast.
 */
export function itineraryLinkBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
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

/** Fail fast at startup; called by createApp before serving. */
export function assertItineraryLinkConfigured(
  env: NodeJS.ProcessEnv = process.env,
): void {
  itineraryLinkSecret(env);
  itineraryLinkTtlMs(env);
  itineraryLinkBaseUrl(env);
}

function sign(
  orderId: string,
  attemptId: string,
  expSeconds: number,
  env: NodeJS.ProcessEnv,
): string {
  return createHmac("sha256", itineraryLinkSecret(env))
    .update(`itinerary:v1:${orderId}:${attemptId}:${expSeconds}`)
    .digest("base64url");
}

/**
 * Mint a token for one ticket version. The worker calls its mirror
 * of this at send time; the API only verifies. expiresAt is
 * truncated to whole seconds (the token carries seconds).
 */
export function mintItineraryToken(
  claims: ItineraryTokenClaims,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const expSeconds = Math.floor(new Date(claims.expiresAt).getTime() / 1000);
  if (!UUID_RE.test(claims.orderId) || !UUID_RE.test(claims.attemptId) ||
      !Number.isSafeInteger(expSeconds) || expSeconds <= 0) {
    throw new Error("cannot mint itinerary token for malformed claims");
  }
  const sig = sign(claims.orderId, claims.attemptId, expSeconds, env);
  return `v1.${claims.orderId}.${claims.attemptId}.${expSeconds}.${sig}`;
}

/** Path the customer opens; the token is the whole authorisation. */
export function itineraryLinkPath(token: string): string {
  return `/api/v1/itinerary/${token}`;
}

/**
 * Verify shape + signature ONLY. Expiry is deliberately not checked
 * here: the endpoint answers a distinct 410 for a correctly signed
 * but expired link (the holder already proved possession), while
 * every signature/shape failure is one generic 404. Returns null
 * for anything malformed or mis-signed.
 */
export function verifyItineraryToken(
  token: string,
  env: NodeJS.ProcessEnv = process.env,
): ItineraryTokenClaims | null {
  if (typeof token !== "string" || token.length > 512) return null;
  const parts = token.split(".");
  if (parts.length !== 5 || parts[0] !== "v1") return null;
  const [, orderId, attemptId, expRaw, presented] = parts;
  if (!UUID_RE.test(orderId) || !UUID_RE.test(attemptId)) return null;
  if (!/^\d{1,12}$/.test(expRaw) || !presented) return null;
  const expSeconds = Number(expRaw);
  if (!Number.isSafeInteger(expSeconds) || expSeconds <= 0) return null;
  const expected = Buffer.from(sign(orderId, attemptId, expSeconds, env));
  const actual = Buffer.from(presented);
  if (actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)) {
    return null;
  }
  return {
    orderId,
    attemptId,
    expiresAt: new Date(expSeconds * 1000).toISOString(),
  };
}
