/**
 * OTA-042 (#43): support console backend — staff authentication and
 * masking helpers. See docs/support-console.md.
 *
 * Staff are configured out-of-band via env SUPPORT_STAFF, a
 * comma-separated list of `id:role:token` entries (role `support` or
 * `support_lead`). There is no real IdP/SSO yet: tokens are long random
 * secrets issued from the secret store, never committed. Fail closed:
 * missing/invalid config is a distinct result (the route answers 503,
 * support is simply not enabled) and a missing/wrong bearer token is
 * 401. Token comparison hashes both sides with sha256 and compares the
 * digests with timingSafeEqual, so neither token length nor prefix
 * leaks through timing.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export type SupportRole = "support" | "support_lead";
export interface SupportStaff {
  id: string;
  role: SupportRole;
}

export type SupportAuthResult =
  | { kind: "ok"; staff: SupportStaff }
  | { kind: "unconfigured" }
  | { kind: "unauthorized" };

const STAFF_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MIN_TOKEN_LENGTH = 16;

interface ConfiguredStaff extends SupportStaff {
  tokenHash: Buffer;
}

/**
 * Parse SUPPORT_STAFF. Returns null when the config is absent or any
 * entry is malformed (bad id/role, short token, duplicate id or token)
 * — one bad entry disables the whole console rather than silently
 * dropping a person.
 */
function parseSupportStaff(raw: string | undefined): ConfiguredStaff[] | null {
  if (!raw || !raw.trim()) return null;
  const staff: ConfiguredStaff[] = [];
  const ids = new Set<string>();
  const tokenHashes = new Set<string>();
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    // Token is everything after the second colon, so it may itself
    // contain colons.
    const first = trimmed.indexOf(":");
    const second = first < 0 ? -1 : trimmed.indexOf(":", first + 1);
    if (first < 0 || second < 0) return null;
    const id = trimmed.slice(0, first).trim();
    const role = trimmed.slice(first + 1, second).trim();
    const token = trimmed.slice(second + 1).trim();
    if (!STAFF_ID_RE.test(id)) return null;
    if (role !== "support" && role !== "support_lead") return null;
    if (token.length < MIN_TOKEN_LENGTH) return null;
    const tokenHash = createHash("sha256").update(token).digest();
    if (ids.has(id) || tokenHashes.has(tokenHash.toString("hex"))) return null;
    ids.add(id);
    tokenHashes.add(tokenHash.toString("hex"));
    staff.push({ id, role, tokenHash });
  }
  return staff.length > 0 ? staff : null;
}

/**
 * Authenticate an `Authorization: Bearer <token>` header against
 * SUPPORT_STAFF (read per call so config rotation needs no code change
 * and tests can set the env). Every configured token is compared, with
 * no early exit on a match, so timing does not reveal which entry hit.
 */
export function authenticateSupport(
  authorizationHeader: string | undefined,
  rawConfig: string | undefined = process.env.SUPPORT_STAFF,
): SupportAuthResult {
  const configured = parseSupportStaff(rawConfig);
  if (!configured) return { kind: "unconfigured" };
  const match = authorizationHeader ? /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim()) : null;
  if (!match) return { kind: "unauthorized" };
  const presentedHash = createHash("sha256").update(match[1].trim()).digest();
  let found: SupportStaff | null = null;
  for (const entry of configured) {
    if (timingSafeEqual(presentedHash, entry.tokenHash)) {
      found = { id: entry.id, role: entry.role };
    }
  }
  return found ? { kind: "ok", staff: found } : { kind: "unauthorized" };
}

/** X***9 — enough to confirm with the customer, not enough to reuse.
 *  Null (not yet booked) stays null; very short values hide entirely. */
export function maskPnr(pnr: string | null): string | null {
  if (pnr === null) return null;
  const value = pnr.trim();
  if (value.length <= 3) return "***";
  return `${value[0]}***${value[value.length - 1]}`;
}

/** "Nguyen" + "Van A" -> "N*** V***": initials only, never the full name. */
export function maskPassengerName(firstName: string, lastName: string): string {
  const initial = (name: string): string => {
    const trimmed = name.trim();
    return trimmed ? `${trimmed[0].toUpperCase()}***` : "***";
  };
  return `${initial(lastName)} ${initial(firstName)}`;
}

/** Audit key for a searched code/PNR — the raw code never enters the log. */
export function hashSupportCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}
