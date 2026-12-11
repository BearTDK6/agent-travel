import type { CabinClass } from "@ota/contracts";
import type { Offer, PassengerCounts, PassengerType } from "./types.js";

/** OTA-021: the search form never allows more than 9 travellers in total
 *  (the API rejects larger groups with the same limit). */
export const MAX_PASSENGERS = 9;

/** OTA-021: cabin options shown on the search form (Vietnamese labels). */
export const CABIN_OPTIONS: { id: CabinClass; label: string }[] = [
  { id: "ECONOMY", label: "Phổ thông" },
  { id: "PREMIUM_ECONOMY", label: "Phổ thông đặc biệt" },
  { id: "BUSINESS", label: "Thương gia" },
  { id: "FIRST", label: "Hạng nhất" },
];
export const CABIN_LABELS: Record<CabinClass, string> = Object.fromEntries(
  CABIN_OPTIONS.map((o) => [o.id, o.label]),
) as Record<CabinClass, string>;

export interface SearchCriteria {
  origin: string;
  destination: string;
  departureDate: string; // YYYY-MM-DD, may be "" while the user edits
  counts: PassengerCounts;
}
/** OTA-021 (TC-02/TC-03): the search form's own guard, mirroring the API
 *  rules so a bad date or an oversized group is blocked before any
 *  request is sent. Returns the Vietnamese error to show, or null when
 *  the criteria are valid. `today` is injectable for tests. */
export function validateSearchCriteria(c: SearchCriteria, today = new Date()): string | null {
  if (!c.origin || !c.destination) return "Vui lòng chọn điểm đi và điểm đến.";
  if (c.origin === c.destination) return "Điểm đi và điểm đến không được trùng nhau.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.departureDate)) return "Ngày bay chưa đúng định dạng ngày.";
  const dep = new Date(`${c.departureDate}T00:00:00`);
  if (Number.isNaN(dep.getTime())) return "Ngày bay chưa đúng định dạng ngày.";
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (dep < startOfToday) return "Ngày bay không được ở quá khứ.";
  const total = totalPassengers(c.counts);
  if (total < 1) return "Vui lòng chọn ít nhất 1 hành khách.";
  if (total > MAX_PASSENGERS) return `Tối đa ${MAX_PASSENGERS} hành khách cho một lần tìm kiếm.`;
  if (c.counts.infants > c.counts.adults) return "Số em bé không được nhiều hơn số người lớn.";
  if (c.counts.adults < 1) return "Cần ít nhất 1 người lớn.";
  return null;
}

export type TimeBucket = "early" | "morning" | "afternoon" | "evening";
export const TIME_BUCKETS: { id: TimeBucket; label: string; from: number; to: number }[] = [
  { id: "early", label: "Sáng sớm (00–06h)", from: 0, to: 6 },
  { id: "morning", label: "Buổi sáng (06–12h)", from: 6, to: 12 },
  { id: "afternoon", label: "Buổi chiều (12–18h)", from: 12, to: 18 },
  { id: "evening", label: "Buổi tối (18–24h)", from: 18, to: 24 },
];
export function bucketOf(iso: string): TimeBucket {
  const h = new Date(iso).getHours();
  if (h < 6) return "early"; if (h < 12) return "morning";
  if (h < 18) return "afternoon"; return "evening";
}
export function cheapestPrice(offer: Offer): number {
  return Math.min(...offer.farePackages.map((p) => p.totalPriceVnd));
}
/** OTA-022 (TC-05): which empty state the results screen is in.
 *  - "results": at least one offer survives the active filters.
 *  - "no-offers": the source itself returned no offers for this route/day
 *    (not an error — the search succeeded, there is simply nothing to sell).
 *  - "no-match": offers exist, but every one is excluded by the active
 *    filters. The UI must tell these apart, because the fix differs
 *    (change the date/cabin vs. clear the filters). */
export type ResultsEmptyState = "results" | "no-offers" | "no-match";
export function resultsEmptyState(totalOffers: number, filteredCount: number): ResultsEmptyState {
  if (filteredCount > 0) return "results";
  if (totalOffers === 0) return "no-offers";
  return "no-match";
}
export type SortMode = "price" | "departure" | "duration";
export function filterAndSortOffers(
  offers: Offer[],
  opts: { airlines: Set<string>; buckets: Set<TimeBucket>; sort: SortMode },
): Offer[] {
  const filtered = offers.filter((o) =>
    (opts.airlines.size === 0 || opts.airlines.has(o.airlineCode)) &&
    (opts.buckets.size === 0 || opts.buckets.has(bucketOf(o.departureAt))));
  const sorted = [...filtered];
  if (opts.sort === "price") sorted.sort((a, b) => cheapestPrice(a) - cheapestPrice(b));
  else if (opts.sort === "departure") sorted.sort((a, b) => a.departureAt.localeCompare(b.departureAt));
  else sorted.sort((a, b) => a.durationMinutes - b.durationMinutes);
  return sorted;
}
export function totalPassengers(c: PassengerCounts): number {
  return c.adults + c.children + c.infants;
}
export function passengerTypeList(c: PassengerCounts): PassengerType[] {
  return [
    ...Array<PassengerType>(c.adults).fill("ADT"),
    ...Array<PassengerType>(c.children).fill("CHD"),
    ...Array<PassengerType>(c.infants).fill("INF"),
  ];
}
/** Tuổi (năm tròn) tại ngày bay; null nếu ngày sinh không hợp lệ. */
export function ageAt(dateOfBirth: string, atDate: string): number | null {
  const dob = new Date(`${dateOfBirth}T00:00:00`);
  const at = new Date(atDate);
  if (Number.isNaN(dob.getTime()) || Number.isNaN(at.getTime())) return null;
  let age = at.getFullYear() - dob.getFullYear();
  const m = at.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && at.getDate() < dob.getDate())) age -= 1;
  return age;
}
/** Cảnh báo (không chặn) khi tuổi không khớp loại khách đã chọn. */
export function ageWarning(type: PassengerType, dateOfBirth: string, departureDate: string): string | null {
  const age = ageAt(dateOfBirth, departureDate);
  if (age === null) return null;
  if (type === "ADT" && age < 12) return "Khách này dưới 12 tuổi tại ngày bay — có thể thuộc loại Trẻ em.";
  if (type === "CHD" && (age < 2 || age >= 12)) return "Trẻ em thường từ 2 đến dưới 12 tuổi tại ngày bay.";
  if (type === "INF" && age >= 2) return "Em bé thường dưới 2 tuổi tại ngày bay.";
  return null;
}
