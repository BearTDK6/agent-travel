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
 */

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
