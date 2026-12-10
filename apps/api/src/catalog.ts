/**
 * OTA-015 (#16): Vietnam airport + airline catalog.
 *
 * Source/limit: hand-curated list of the main Vietnamese commercial
 * airports and VN carriers for the S0 demo / S1 development. This is NOT
 * a licensed reference dataset — before production sales, replace/verify
 * against a licensed source or the provider (BGT/Airdata) mapping and
 * record that approval on the issue. See docs/catalog.md.
 *
 * The catalog in code is the serving source of truth for now;
 * `runMigrations` mirrors it into PostgreSQL tables `airports`/`airlines`
 * (idempotent upsert) so provider mapping/admin work can build on DB rows
 * later without changing the API contract.
 */
import type { Airline, Airport } from "@ota/contracts";

export interface AirportCatalogEntry extends Airport {
  countryCode: string;
  timezone: string;
  active: boolean;
  /** Extra search terms (with or without diacritics). Not served by API. */
  aliases: string[];
}

export interface AirlineCatalogEntry extends Airline {
  active: boolean;
  aliases: string[];
}

const VN = { countryCode: "VN", timezone: "Asia/Ho_Chi_Minh", active: true } as const;

export const AIRPORT_CATALOG: AirportCatalogEntry[] = [
  { code: "HAN", name: "Sân bay Quốc tế Nội Bài", city: "Hà Nội", ...VN, aliases: ["nội bài", "hanoi", "ha noi"] },
  { code: "SGN", name: "Sân bay Quốc tế Tân Sơn Nhất", city: "TP. Hồ Chí Minh", ...VN, aliases: ["tân sơn nhất", "sài gòn", "saigon", "hcm", "tp hcm", "ho chi minh"] },
  { code: "DAD", name: "Sân bay Quốc tế Đà Nẵng", city: "Đà Nẵng", ...VN, aliases: ["da nang"] },
  { code: "CXR", name: "Sân bay Quốc tế Cam Ranh", city: "Nha Trang", ...VN, aliases: ["cam ranh", "nha trang", "khánh hòa"] },
  { code: "PQC", name: "Sân bay Quốc tế Phú Quốc", city: "Phú Quốc", ...VN, aliases: ["phu quoc", "kiên giang"] },
  { code: "HPH", name: "Sân bay Quốc tế Cát Bi", city: "Hải Phòng", ...VN, aliases: ["cát bi", "hai phong"] },
  { code: "VCA", name: "Sân bay Quốc tế Cần Thơ", city: "Cần Thơ", ...VN, aliases: ["can tho"] },
  { code: "HUI", name: "Sân bay Quốc tế Phú Bài", city: "Huế", ...VN, aliases: ["phú bài", "hue", "thừa thiên huế"] },
  { code: "VII", name: "Sân bay Quốc tế Vinh", city: "Vinh", ...VN, aliases: ["vinh", "nghệ an"] },
  { code: "DLI", name: "Sân bay Liên Khương", city: "Đà Lạt", ...VN, aliases: ["liên khương", "da lat", "lâm đồng"] },
  { code: "VDO", name: "Sân bay Quốc tế Vân Đồn", city: "Vân Đồn", ...VN, aliases: ["vân đồn", "quảng ninh", "hạ long"] },
  { code: "THD", name: "Sân bay Thọ Xuân", city: "Thanh Hóa", ...VN, aliases: ["thọ xuân", "thanh hoa"] },
  { code: "VDH", name: "Sân bay Đồng Hới", city: "Đồng Hới", ...VN, aliases: ["đồng hới", "quảng bình"] },
  { code: "VCL", name: "Sân bay Chu Lai", city: "Chu Lai", ...VN, aliases: ["chu lai", "quảng nam", "tam kỳ"] },
  { code: "UIH", name: "Sân bay Phù Cát", city: "Quy Nhơn", ...VN, aliases: ["phù cát", "quy nhon", "bình định"] },
  { code: "TBB", name: "Sân bay Tuy Hòa", city: "Tuy Hòa", ...VN, aliases: ["tuy hoa", "phú yên"] },
  { code: "PXU", name: "Sân bay Pleiku", city: "Pleiku", ...VN, aliases: ["pleiku", "gia lai"] },
  { code: "BMV", name: "Sân bay Buôn Ma Thuột", city: "Buôn Ma Thuột", ...VN, aliases: ["buôn ma thuột", "buon me thuot", "đắk lắk"] },
  { code: "VCS", name: "Sân bay Côn Đảo", city: "Côn Đảo", ...VN, aliases: ["côn đảo", "cỏ ống"] },
  { code: "VKG", name: "Sân bay Rạch Giá", city: "Rạch Giá", ...VN, aliases: ["rạch giá", "kiên giang"] },
  { code: "CAH", name: "Sân bay Cà Mau", city: "Cà Mau", ...VN, aliases: ["ca mau"] },
  { code: "DIN", name: "Sân bay Điện Biên Phủ", city: "Điện Biên Phủ", ...VN, aliases: ["điện biên"] },
  // Inactive example: Nà Sản has no scheduled commercial service; kept in
  // the catalog (active=false) so search/validation must exclude it
  // instead of silently treating an unknown code as valid.
  { code: "SQH", name: "Sân bay Nà Sản", city: "Sơn La", countryCode: "VN", timezone: "Asia/Ho_Chi_Minh", active: false, aliases: ["nà sản", "sơn la"] },
];

export const AIRLINE_CATALOG: AirlineCatalogEntry[] = [
  { code: "VN", name: "Vietnam Airlines", countryCode: "VN", active: true, aliases: ["vietnam airlines", "vna"] },
  { code: "VJ", name: "Vietjet Air", countryCode: "VN", active: true, aliases: ["vietjet", "viet jet"] },
  { code: "QH", name: "Bamboo Airways", countryCode: "VN", active: true, aliases: ["bamboo"] },
  { code: "VU", name: "Vietravel Airlines", countryCode: "VN", active: true, aliases: ["vietravel"] },
  { code: "BL", name: "Pacific Airlines", countryCode: "VN", active: true, aliases: ["pacific"] },
];

/** Lowercase, strip diacritics (incl. đ), collapse punctuation/spaces. */
export function normalizeSearchText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function rank(needle: string, code: string, fields: string[]): number {
  const normCode = normalizeSearchText(code);
  if (normCode === needle) return 0;
  if (normCode.startsWith(needle)) return 1;
  const normFields = fields.map(normalizeSearchText);
  if (normFields.some((f) => f === needle)) return 2;
  if (normFields.some((f) => f.startsWith(needle))) return 3;
  if (normFields.some((f) => f.includes(needle))) return 4;
  return -1;
}

function publicAirport(a: AirportCatalogEntry): Airport {
  return {
    code: a.code, name: a.name, city: a.city,
    countryCode: a.countryCode, timezone: a.timezone, active: a.active,
  };
}

function publicAirline(a: AirlineCatalogEntry): Airline {
  return { code: a.code, name: a.name, countryCode: a.countryCode, active: a.active };
}

/** Active airports only, in catalog order (HAN, SGN first for the demo). */
export const AIRPORTS: Airport[] = AIRPORT_CATALOG.filter((a) => a.active).map(publicAirport);
export const AIRLINES: Airline[] = AIRLINE_CATALOG.filter((a) => a.active).map(publicAirline);

/**
 * Search by IATA code, airport name, city or alias — with or without
 * diacritics ("HAN", "Hà Nội", "ha noi", "noi bai" all find Nội Bài).
 * Empty query returns the full active catalog. Unknown/inactive codes
 * return no match.
 */
export function searchAirports(q: string): Airport[] {
  const needle = normalizeSearchText(q);
  if (!needle) return AIRPORTS;
  return AIRPORT_CATALOG
    .filter((a) => a.active)
    .map((a) => ({ a, r: rank(needle, a.code, [a.name, a.city, ...a.aliases]) }))
    .filter((x) => x.r >= 0)
    .sort((x, y) => x.r - y.r)
    .map((x) => publicAirport(x.a));
}

export function searchAirlines(q: string): Airline[] {
  const needle = normalizeSearchText(q);
  if (!needle) return AIRLINES;
  return AIRLINE_CATALOG
    .filter((a) => a.active)
    .map((a) => ({ a, r: rank(needle, a.code, [a.name, ...a.aliases]) }))
    .filter((x) => x.r >= 0)
    .sort((x, y) => x.r - y.r)
    .map((x) => publicAirline(x.a));
}

/** True only for a well-formed IATA code present and active in catalog. */
export function isValidAirportCode(code: string): boolean {
  return /^[A-Z]{3}$/.test(code) && AIRPORTS.some((a) => a.code === code);
}

export function isValidAirlineCode(code: string): boolean {
  return /^[A-Z0-9]{2}$/.test(code) && AIRLINES.some((a) => a.code === code);
}
