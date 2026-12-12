/**
 * OTA-045: payment / ticketing capability guard (fail closed).
 *
 * Verification outcome (docs/payment-ticketing-capability.md): there is
 * no payment-gateway contract/sandbox and no agency ticketing right yet,
 * and the PO has not chosen automatic vs staffed collection/ticketing
 * (that decision is OTA-051). Until both exist, the acceptance rule is
 * "no agreed approach -> the collection flag stays off".
 *
 * SystemConfig.featureFlags lives in the DB and can be edited for many
 * tenants, so a stray `payment: true` there must not advertise a
 * capability the deployment cannot actually perform. The API therefore
 * forces payment/ticketing off unless operations explicitly mark the
 * capability verified via PAYMENT_TICKETING_CAPABILITY=verified — which
 * may only be set after OTA-051 (PO decision) and OTA-053..056
 * (gateway transaction, IPN signature, query/refund, ticketing) have
 * passed QA against a real sandbox. Any other value (including unset)
 * keeps the flags off.
 */
import type { SystemConfig } from "@ota/contracts";

export interface PaymentCapability {
  /** "verified" only after PO decision + sandbox QA (OTA-051, OTA-053..056). */
  mode: "disabled" | "verified";
  paymentEnabled: boolean;
  ticketingEnabled: boolean;
  /** Sanitized, operator-facing reasons; never contains secrets/PII. */
  reasons: string[];
}

export function paymentCapabilityFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PaymentCapability {
  if (env.PAYMENT_TICKETING_CAPABILITY === "verified") {
    return {
      mode: "verified",
      paymentEnabled: true,
      ticketingEnabled: true,
      reasons: [],
    };
  }
  return {
    mode: "disabled",
    paymentEnabled: false,
    ticketingEnabled: false,
    reasons: [
      "Chưa có hợp đồng/sandbox cổng thanh toán (OTA-053..055).",
      "Chưa có quyền/quy trình xuất vé qua đại lý đã kiểm chứng (OTA-056).",
      "Chưa có quyết định tự động hay có người trực của PO (OTA-051).",
    ],
  };
}

/**
 * Return the config as it may be advertised to clients: payment and
 * ticketing are forced off while the capability is unverified, whatever
 * the stored SystemConfig says. The stored config itself is untouched,
 * so flipping the capability on later needs no data migration.
 */
export function applyPaymentCapabilityGuard(
  config: SystemConfig,
  capability: PaymentCapability,
): SystemConfig {
  if (capability.mode === "verified") return config;
  if (!config.featureFlags.payment && !config.featureFlags.ticketing) {
    return config;
  }
  return {
    ...config,
    featureFlags: { ...config.featureFlags, payment: false, ticketing: false },
  };
}
