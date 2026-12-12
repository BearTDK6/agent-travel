/**
 * OTA-006 (#7): flight-provider mode (fail closed, fake only).
 *
 * The only flight provider that exists is the deterministic
 * FakeFlightProvider (domain.ts offers + worker hold scenarios): no
 * real BGT/Airdata adapter is connected for booking (OTA-002), so any
 * PROVIDER_MODE other than unset/empty/"fake" is a configuration
 * error — startup refuses instead of silently serving fake offers
 * labelled as a real source (the previous behaviour: PROVIDER_MODE
 * was only a label on /health and provider samples).
 *
 * Production refuses the fake provider (acceptance OTA-006): with
 * NODE_ENV=production the process fails fast, same pattern as the
 * fake payment gateway (OTA-053) and fake ticketing (OTA-056). The
 * one exception is an explicit demo opt-in,
 * ALLOW_FAKE_FLIGHT_PROVIDER_DEMO=true (exact string), which
 * docker-compose sets for the internal demo (#77/#78) that runs with
 * NODE_ENV=production. A real production deployment must not set it:
 * without a real provider connected, refusing to start is the safe
 * state — never sell against fake inventory by accident.
 *
 * The worker carries the same resolver (apps/worker/src/
 * provider-mode.ts) because it executes the hold scenarios; both
 * processes must agree or the API could search fake while the worker
 * holds against a different assumption.
 */

export type ProviderMode = "fake";

/**
 * Resolve the flight-provider mode from the environment. Throws on an
 * unsupported PROVIDER_MODE value and on production+fake without the
 * explicit demo opt-in — callers (createApp) let it propagate so the
 * process never starts serving.
 */
export function resolveProviderMode(
  env: NodeJS.ProcessEnv = process.env,
): ProviderMode {
  const raw = env.PROVIDER_MODE?.trim();
  if (raw !== undefined && raw !== "" && raw !== "fake") {
    throw new Error(
      `PROVIDER_MODE=${raw} is not supported: no real flight provider is connected yet ` +
        "(only the FakeFlightProvider exists, see OTA-002/OTA-006); refusing to serve fake offers under a real-source label",
    );
  }
  if (
    env.NODE_ENV?.trim().toLowerCase() === "production" &&
    env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO !== "true"
  ) {
    throw new Error(
      "PROVIDER_MODE=fake is refused when NODE_ENV=production " +
        "(the FakeFlightProvider is for development/demo only; set ALLOW_FAKE_FLIGHT_PROVIDER_DEMO=true only for the internal demo, never for a real deployment, see OTA-006)",
    );
  }
  return "fake";
}
