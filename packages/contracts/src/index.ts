/**
 * Shared contracts between web/api/worker.
 * SystemConfig is stored in PostgreSQL (table `SystemConfig`) and served via
 * GET /api/v1/system-config so the product can run for many users/tenants
 * without hard-coding brand/operations settings (PO decision 2026-12-10).
 * The defaults below are the Muse seed values; the API returns DB values
 * once OTA-004/OTA-005 wire the table up, and the web falls back to these
 * defaults if the config request fails.
 */
export interface SystemConfig {
  version: number;
  brandName: string;
  brandTagline: string;
  logoUrl: string | null;
  primaryColor: string;
  accentColor: string;
  serviceFeeDisplay: "separate" | "included";
  passengerTypesEnabled: { ADT: boolean; CHD: boolean; INF: boolean };
  featuredRoutes: { origin: string; destination: string; roundTrip: boolean }[];
  supportChannelLabel: string;
  supportContactUrl: string | null;
  supportPhone: string | null;
  supportEmail: string | null;
  featureFlags: { hold: boolean; payment: boolean; ticketing: boolean };
  termsVersion: string;
  termsUrl: string | null;
}

export const DEFAULT_SYSTEM_CONFIG: SystemConfig = {
  version: 1,
  brandName: "Muse Travel",
  brandTagline: "Đặt vé máy bay nội địa cùng Muse",
  logoUrl: null,
  primaryColor: "#0B6E63",
  accentColor: "#F26B3A",
  serviceFeeDisplay: "separate",
  passengerTypesEnabled: { ADT: true, CHD: true, INF: true },
  featuredRoutes: [
    { origin: "HAN", destination: "SGN", roundTrip: false },
    { origin: "HAN", destination: "DAD", roundTrip: true },
  ],
  supportChannelLabel: "Hỗ trợ Muse",
  supportContactUrl: null,
  supportPhone: null,
  supportEmail: null,
  featureFlags: { hold: true, payment: false, ticketing: false },
  termsVersion: "2026-12-10",
  termsUrl: null,
};
