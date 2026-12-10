import { DEFAULT_SYSTEM_CONFIG, type SystemConfig } from "@ota/contracts";

/** Brand/operations config comes from the API (DB SystemConfig); fall back
 *  to the Muse seed defaults so the page never breaks if the API is down. */
export async function fetchSystemConfig(
  fetchFn: typeof fetch = fetch,
): Promise<SystemConfig> {
  try {
    const res = await fetchFn("/api/v1/system-config");
    if (!res.ok) return DEFAULT_SYSTEM_CONFIG;
    return (await res.json()) as SystemConfig;
  } catch {
    return DEFAULT_SYSTEM_CONFIG;
  }
}
