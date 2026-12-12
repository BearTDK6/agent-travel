import { DEFAULT_SYSTEM_CONFIG, type SystemConfig } from "@ota/contracts";
import { normalizeSystemConfig } from "./logic.js";
import { API_TIMEOUT_MS } from "./api.js";

/** Brand/operations config comes from the API (DB SystemConfig); fall back
 *  to the Muse seed defaults so the page never breaks if the API is down.
 *
 *  OTA-071: a reachable API that returns a malformed payload is NOT the
 *  same as the API being down. The payload is normalized field by field
 *  (normalizeSystemConfig): mistyped fields fall back to the seed, and
 *  featureFlags fail closed — a broken payload can never switch hold,
 *  payment or ticketing on. Only a transport failure / non-OK response
 *  returns the seed defaults wholesale (demo behaviour, hold on). */
export async function fetchSystemConfig(
  fetchFn: typeof fetch = fetch,
): Promise<SystemConfig> {
  // QA #144: same 30s timeout as every API call (OTA-008) — a hung
  // config read must not strand the session/config retry path. The
  // timer covers the body read too.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await fetchFn("/api/v1/system-config", { signal: controller.signal });
    } catch {
      return DEFAULT_SYSTEM_CONFIG;
    }
    if (!res.ok) return DEFAULT_SYSTEM_CONFIG;
    try {
      return normalizeSystemConfig(await res.json());
    } catch {
      // 200 but unreadable JSON: treat as a broken payload, flags off.
      return normalizeSystemConfig(null);
    }
  } finally {
    clearTimeout(timer);
  }
}
