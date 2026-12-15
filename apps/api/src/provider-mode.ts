/**
 * OTA-006 (#7) + #162: flight-provider mode (fail closed).
 *
 * Two providers exist:
 * - "fake" (default): the deterministic FakeFlightProvider
 *   (domain.ts offers + worker hold scenarios). Production refuses it
 *   without the explicit demo opt-in
 *   ALLOW_FAKE_FLIGHT_PROVIDER_DEMO=true (exact string), which
 *   docker-compose sets for the internal demo (#77/#78) that runs
 *   with NODE_ENV=production.
 * - "airdata-dev" (#162): the real Airdata **dev** API
 *   (search/book-draft/retrieve, see docs/airdata-adapter.md §10).
 *   It is allowed under NODE_ENV=production — that is the point:
 *   Nguyen's server runs the compose stack in production mode while
 *   talking to the Airdata dev environment — but ONLY against a dev
 *   host: AIRDATA_BASE_URL must be https on an `api-dev.*` hostname,
 *   so a production Airdata host can never be reached by config
 *   accident. AIRDATA_API_KEY is required (fail fast when missing).
 *   Real payment / ticket issuing stay locked off regardless of
 *   provider mode (payment-capability + ticketing guards).
 *
 * Any other PROVIDER_MODE value is a configuration error: startup
 * refuses instead of silently serving fake offers labelled as a
 * real source.
 *
 * The worker carries the same resolver (apps/worker/src/
 * provider-mode.ts) because it executes the book/retrieve calls;
 * both processes must agree or the API could search one provider
 * while the worker books against another.
 */

export type ProviderMode = "fake" | "airdata-dev";

export const AIRDATA_DEFAULT_BASE_URL =
  "https://api-dev.airdata.site/retail/api";

export interface AirdataConfig {
  apiKey: string;
  /** No trailing slash. Always https on an api-dev.* host. */
  baseUrl: string;
  /** Origin header for book (Airdata requires it, 2026-12-14). */
  origin: string;
  /** Referer header for book. */
  referer: string;
  timeoutMs: number;
}

function isProduction(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV?.trim().toLowerCase() === "production";
}

/**
 * Validate + resolve the Airdata dev configuration. Throws with a
 * clear, secret-free message on any problem — callers let it
 * propagate so the process never starts half-configured. The key
 * value itself is never included in errors or logs.
 */
export function resolveAirdataConfig(
  env: NodeJS.ProcessEnv = process.env,
): AirdataConfig {
  const apiKey = env.AIRDATA_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "PROVIDER_MODE=airdata-dev requires AIRDATA_API_KEY in the environment " +
        "(Airdata dev key from the secret store; never commit it) — refusing to start without it (#162)",
    );
  }
  const rawBase = env.AIRDATA_BASE_URL?.trim() || AIRDATA_DEFAULT_BASE_URL;
  let base: URL;
  try {
    base = new URL(rawBase);
  } catch {
    throw new Error(
      `AIRDATA_BASE_URL is not a valid URL (expected e.g. ${AIRDATA_DEFAULT_BASE_URL}) — refusing to start (#162)`,
    );
  }
  // Dev-host guard: airdata-dev must never call a production host,
  // even under NODE_ENV=production (the compose server). Only
  // https://api-dev.<domain> is accepted.
  if (base.protocol !== "https:" || !base.hostname.startsWith("api-dev.")) {
    throw new Error(
      "AIRDATA_BASE_URL must be an https URL on an api-dev.* host " +
        `(dev environment only, e.g. ${AIRDATA_DEFAULT_BASE_URL}); ` +
        "refusing to point airdata-dev at a non-dev host (#162)",
    );
  }
  const origin = env.AIRDATA_ORIGIN?.trim() || "https://api-dev.airdata.site";
  const referer = env.AIRDATA_REFERER?.trim() || `${origin.replace(/\/+$/, "")}/`;
  for (const [name, value] of [["AIRDATA_ORIGIN", origin], ["AIRDATA_REFERER", referer]] as const) {
    try {
      const u = new URL(value);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("scheme");
    } catch {
      throw new Error(`${name} is not a valid http(s) URL — refusing to start (#162)`);
    }
  }
  const timeoutRaw = Number(env.AIRDATA_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw >= 1000 && timeoutRaw <= 120_000
      ? Math.floor(timeoutRaw)
      : 30_000;
  return {
    apiKey,
    baseUrl: rawBase.replace(/\/+$/, ""),
    origin,
    referer,
    timeoutMs,
  };
}

/**
 * Resolve the flight-provider mode from the environment. Throws on an
 * unsupported PROVIDER_MODE value, on production+fake without the
 * explicit demo opt-in, and on airdata-dev without a valid dev
 * config (missing key / non-dev base URL).
 */
export function resolveProviderMode(
  env: NodeJS.ProcessEnv = process.env,
): ProviderMode {
  const raw = env.PROVIDER_MODE?.trim();
  if (raw === "airdata-dev") {
    // Validate now (fail fast at startup, not on first search/book).
    // Allowed in production: still the Airdata DEV API (dev-host
    // guard above), which is how the compose server runs (#162).
    resolveAirdataConfig(env);
    return "airdata-dev";
  }
  if (raw !== undefined && raw !== "" && raw !== "fake") {
    throw new Error(
      `PROVIDER_MODE=${raw} is not supported: supported modes are "fake" and "airdata-dev" ` +
        "(see OTA-006/#162); refusing to serve fake offers under a real-source label",
    );
  }
  if (isProduction(env) && env.ALLOW_FAKE_FLIGHT_PROVIDER_DEMO !== "true") {
    throw new Error(
      "PROVIDER_MODE=fake is refused when NODE_ENV=production " +
        "(the FakeFlightProvider is for development/demo only; set ALLOW_FAKE_FLIGHT_PROVIDER_DEMO=true only for the internal demo, never for a real deployment, see OTA-006)",
    );
  }
  return "fake";
}
