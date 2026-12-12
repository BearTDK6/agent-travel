/**
 * Guest session cookie signing (OTA-049 follow-up, #110).
 *
 * The `ota_session` cookie carries `sessionId.signature` where the
 * signature is HMAC-SHA256(sessionId) keyed by SESSION_SECRET. A cookie
 * without a valid signature (hand-made, tampered, or minted before
 * signing existed) is not a session: the caller mints a fresh one, so a
 * planted/fixated id can never be adopted and knowing a sessionId alone
 * is not enough to replay it.
 *
 * Production must set SESSION_SECRET: with NODE_ENV=production and no
 * secret the API refuses to start instead of silently falling back to
 * the public dev placeholder (which would make cookie signatures and
 * CSRF tokens computable by anyone). Outside production the placeholder
 * keeps local dev/demo zero-config. Compose sets a demo-only default;
 * set a real secret before any non-demo deployment (.env.example).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const DEV_PLACEHOLDER = "dev-only-not-a-real-secret-change-me";

export function sessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.SESSION_SECRET?.trim();
  if (secret) return secret;
  // Trim + lowercase like provider-mode (QA #142): NODE_ENV=Production
  // is still production and must not fall back to the placeholder.
  if (env.NODE_ENV?.trim().toLowerCase() === "production") {
    throw new Error(
      "SESSION_SECRET is required when NODE_ENV=production (refusing to sign guest sessions/CSRF with the public dev placeholder)",
    );
  }
  return DEV_PLACEHOLDER;
}

/** Fail fast at startup; called by createApp before serving. */
export function assertSessionSecretConfigured(env: NodeJS.ProcessEnv = process.env): void {
  sessionSecret(env);
}

function sign(sessionId: string, env: NodeJS.ProcessEnv): string {
  return createHmac("sha256", sessionSecret(env))
    .update(`session:${sessionId}`)
    .digest("base64url");
}

/** Cookie value for a session id: `sessionId.signature`. */
export function signedSessionCookieValue(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${sessionId}.${sign(sessionId, env)}`;
}

/**
 * Session id from a presented cookie value, or null when the value is
 * unsigned, malformed, or the signature does not verify.
 */
export function verifiedSessionId(
  cookieValue: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!cookieValue) return null;
  const dot = cookieValue.lastIndexOf(".");
  if (dot <= 0) return null;
  const sessionId = cookieValue.slice(0, dot);
  const presented = cookieValue.slice(dot + 1);
  if (!/^[A-Za-z0-9-]{8,128}$/.test(sessionId) || !presented) return null;
  const expected = Buffer.from(sign(sessionId, env));
  const actual = Buffer.from(presented);
  return actual.length === expected.length && timingSafeEqual(actual, expected)
    ? sessionId
    : null;
}
