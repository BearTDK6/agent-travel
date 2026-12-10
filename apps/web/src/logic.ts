import type { Offer, PassengerCounts, PassengerType } from "./types.js";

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
