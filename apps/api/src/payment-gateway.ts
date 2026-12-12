/**
 * OTA-053 (#54): payment-gateway mode (fail closed, fake only).
 *
 * There is still no payment-gateway contract/sandbox and no PO decision
 * on collection (OTA-045 guard, OTA-051), so the only gateway that may
 * exist is a fake one for development/tests. It is OFF by default: the
 * payment-transaction endpoint answers 404 exactly like an unknown
 * route (the OTA-045 behaviour) unless operations explicitly set
 * PAYMENT_GATEWAY_MODE=fake. Any other value — unset, empty, a typo, a
 * future provider name — keeps it disabled.
 *
 * Fake mode in production is a configuration error, not a mode: startup
 * fails fast (same pattern as SESSION_SECRET, #110) so a demo setting
 * can never leak into a production deployment and start handing out
 * payable-looking sessions. Note docker-compose runs the API with
 * NODE_ENV=production and does not forward PAYMENT_GATEWAY_MODE at all.
 *
 * This module deliberately does NOT touch the OTA-045 capability guard
 * or the SystemConfig payment/ticketing flags: enabling the fake
 * gateway for a test must not advertise payment to clients.
 *
 * OTA-054 (#55) adds the fake gateway's IPN callback verification
 * (config + HMAC signature) at the bottom of this module — see
 * docs/payment-ipn.md. Still fake only: no real gateway is connected,
 * no money moves, and a verified IPN records the result on the
 * transaction only (ticketing is OTA-056).
 *
 * OTA-055 (#56) reuses the same canonical-v1 signed payload for the
 * staff reconciliation query result (lost-IPN path) — see
 * docs/payment-reconciliation.md. The browser return URL is never
 * trusted: only a signature-verified result (IPN or query) may record
 * PAID/FAILED/LATE_PAID.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { PaymentIpnStatus } from "@ota/contracts";

export type PaymentGatewayMode = "disabled" | "fake";

/** A gateway session lives at most this long (OTA-053). */
export const PAYMENT_TRANSACTION_TTL_MS = 15 * 60_000;
/**
 * Safety buffer before the payment deadline (payBy ?? holdUntil): a
 * transaction must expire at least this long before the hold deadline
 * so an IPN/confirmation can still land inside the hold (OTA-054/055).
 * A deadline this close (or closer) cannot open a transaction at all.
 */
export const PAYMENT_SAFETY_BUFFER_MS = 10 * 60_000;

/**
 * Resolve the gateway mode from an injected option (tests) or the
 * environment, and refuse fake mode under NODE_ENV=production.
 * Throws on the production+fake combination — callers (createApp) let
 * it propagate so the process never starts serving.
 */
export function resolvePaymentGatewayMode(
  injected?: PaymentGatewayMode,
  env: NodeJS.ProcessEnv = process.env,
): PaymentGatewayMode {
  const mode: PaymentGatewayMode =
    injected ?? (env.PAYMENT_GATEWAY_MODE === "fake" ? "fake" : "disabled");
  if (mode === "fake" && env.NODE_ENV === "production") {
    throw new Error(
      "PAYMENT_GATEWAY_MODE=fake is refused when NODE_ENV=production " +
        "(the fake gateway is for development/tests only; no real gateway is connected, see OTA-045/OTA-053)",
    );
  }
  return mode;
}

/**
 * Redirect target handed to the client. `.invalid` never resolves, so
 * this can never become a real collection page by accident; a real
 * gateway (post OTA-051 + sandbox QA) replaces it with its own URL.
 */
export function fakeGatewayRedirectUrl(paymentTransactionId: string): string {
  return `https://fake-gateway.invalid/pay/${paymentTransactionId}`;
}

/**
 * OTA-054 (#55): IPN (server-to-server payment notification) config for
 * the fake gateway. The callback carries no guest session/CSRF — the
 * HMAC signature is its authentication — so fake mode without a secret
 * and merchant id must not start at all: there is deliberately NO dev
 * placeholder secret here (unlike SESSION_SECRET), because a public
 * placeholder would let anyone forge a "PAID" callback against a
 * dev/demo deployment that enabled the fake gateway. Same fail-fast
 * spirit as SESSION_SECRET in production; fake mode is already refused
 * in production above. The secret is read from the environment (or
 * injected by tests), never logged, never stored.
 */
export interface PaymentGatewayIpnConfig {
  merchantId: string;
  secret: string;
}

/** Minimum accepted IPN secret length (fake/test secrets included). */
export const PAYMENT_GATEWAY_SECRET_MIN_LENGTH = 16;

/**
 * Resolve the IPN config. Disabled mode needs none (null — the IPN
 * endpoint 404s). Fake mode requires PAYMENT_GATEWAY_MERCHANT_ID and
 * PAYMENT_GATEWAY_SECRET (or the injected pair); missing/short values
 * throw so createApp fails fast instead of serving an IPN endpoint
 * that cannot verify signatures. Error messages name the variables,
 * never their values.
 */
export function resolvePaymentGatewayIpnConfig(
  mode: PaymentGatewayMode,
  injected?: PaymentGatewayIpnConfig,
  env: NodeJS.ProcessEnv = process.env,
): PaymentGatewayIpnConfig | null {
  if (mode !== "fake") return null;
  const merchantId = (injected?.merchantId ?? env.PAYMENT_GATEWAY_MERCHANT_ID ?? "").trim();
  const secret = (injected?.secret ?? env.PAYMENT_GATEWAY_SECRET ?? "").trim();
  if (!merchantId || secret.length < PAYMENT_GATEWAY_SECRET_MIN_LENGTH) {
    throw new Error(
      "PAYMENT_GATEWAY_MODE=fake requires PAYMENT_GATEWAY_MERCHANT_ID and " +
        `PAYMENT_GATEWAY_SECRET (at least ${PAYMENT_GATEWAY_SECRET_MIN_LENGTH} characters) ` +
        "so IPN callbacks can be verified (OTA-054); refusing to start the fake gateway without them",
    );
  }
  return { merchantId, secret };
}

/** The signed IPN fields (everything except the signature itself). */
export interface PaymentIpnSignedPayload {
  merchantId: string;
  /** Our payment_transactions id — the reconciliation code. */
  paymentTransactionId: string;
  /** The gateway's own transaction reference (fake value in tests). */
  gatewayTransactionId: string;
  amountVnd: number;
  currency: string;
  status: PaymentIpnStatus;
}

/**
 * Canonical string that is HMAC-signed, versioned so a future real
 * gateway scheme can never be confused with this fake one. Field
 * values are validated by the endpoint to exclude newlines/control
 * characters, so the newline join is unambiguous.
 */
export function paymentIpnCanonicalString(payload: PaymentIpnSignedPayload): string {
  return [
    "v1",
    payload.merchantId,
    payload.paymentTransactionId,
    payload.gatewayTransactionId,
    String(payload.amountVnd),
    payload.currency,
    payload.status,
  ].join("\n");
}

/** HMAC-SHA256 hex signature — used by the fake gateway/tests to sign. */
export function signPaymentIpn(payload: PaymentIpnSignedPayload, secret: string): string {
  return createHmac("sha256", secret)
    .update(paymentIpnCanonicalString(payload))
    .digest("hex");
}

/**
 * Timing-safe signature check. A malformed signature (not 64 hex
 * chars) is simply invalid; the comparison itself never short-circuits
 * on the first differing byte. The presented signature is never logged.
 */
export function verifyPaymentIpnSignature(
  payload: PaymentIpnSignedPayload,
  presentedSignature: string,
  secret: string,
): boolean {
  if (!/^[0-9a-f]{64}$/.test(presentedSignature)) return false;
  const expected = Buffer.from(signPaymentIpn(payload, secret), "hex");
  const presented = Buffer.from(presentedSignature, "hex");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
