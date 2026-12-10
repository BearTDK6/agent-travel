/**
 * Demo S0 domain logic: airports, deterministic FakeFlightProvider offers,
 * VND pricing and order presentation. Pure functions (no DB) so they are
 * unit-testable without PostgreSQL. Tech debt (demo): no TypeORM /
 * routing-controllers yet; API uses Express + `pg` + plain SQL (OTA-004/005
 * can layer the ORM later without changing this contract).
 */
import { createHash } from "node:crypto";
import type {
  Airport,
  FarePackage,
  FlightOffer,
  OrderStatus,
  PassengerCounts,
  PassengerType,
  PriceBreakdownLine,
} from "@ota/contracts";

export const AIRPORTS: Airport[] = [
  { code: "HAN", name: "Sân bay Quốc tế Nội Bài", city: "Hà Nội" },
  { code: "SGN", name: "Sân bay Quốc tế Tân Sơn Nhất", city: "TP. Hồ Chí Minh" },
  { code: "DAD", name: "Sân bay Quốc tế Đà Nẵng", city: "Đà Nẵng" },
  { code: "CXR", name: "Sân bay Quốc tế Cam Ranh", city: "Nha Trang" },
  { code: "PQC", name: "Sân bay Quốc tế Phú Quốc", city: "Phú Quốc" },
  { code: "HPH", name: "Sân bay Quốc tế Cát Bi", city: "Hải Phòng" },
  { code: "VCA", name: "Sân bay Quốc tế Cần Thơ", city: "Cần Thơ" },
  { code: "HUI", name: "Sân bay Quốc tế Phú Bài", city: "Huế" },
  { code: "VII", name: "Sân bay Quốc tế Vinh", city: "Vinh" },
  { code: "DLI", name: "Sân bay Liên Khương", city: "Đà Lạt" },
];

function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .trim();
}

export function searchAirports(q: string): Airport[] {
  const needle = normalize(q);
  if (!needle) return AIRPORTS;
  return AIRPORTS.filter(
    (a) =>
      normalize(a.code).includes(needle) ||
      normalize(a.name).includes(needle) ||
      normalize(a.city).includes(needle),
  );
}

export const SERVICE_FEE_PER_PASSENGER_VND = 50_000;

export function roundToThousand(vnd: number): number {
  return Math.round(vnd / 1000) * 1000;
}

/**
 * Price a fare package for the passenger mix. ADT 100%, CHD 75%, INF 10%
 * of the adult base fare, rounded to the nearest 1,000 VND.
 * Invariant (QA1): totalPriceVnd = sum(priceBreakdown) + serviceFeeVnd,
 * where the service fee is 50k per ADT/CHD (INF free) shown as its own
 * line "trong đó" within the final total the customer pays.
 */
export function pricePackage(
  adultBaseFareVnd: number,
  passengers: PassengerCounts,
): { totalPriceVnd: number; serviceFeeVnd: number; priceBreakdown: PriceBreakdownLine[] } {
  const unit: Record<PassengerType, number> = {
    ADT: roundToThousand(adultBaseFareVnd),
    CHD: roundToThousand(adultBaseFareVnd * 0.75),
    INF: roundToThousand(adultBaseFareVnd * 0.1),
  };
  const counts: Record<PassengerType, number> = {
    ADT: passengers.adults,
    CHD: passengers.children,
    INF: passengers.infants,
  };
  const priceBreakdown = (Object.keys(counts) as PassengerType[])
    .filter((t) => counts[t] > 0)
    .map((t) => ({
      passengerType: t,
      count: counts[t],
      unitPriceVnd: unit[t],
      totalVnd: unit[t] * counts[t],
    }));
  const serviceFeeVnd =
    SERVICE_FEE_PER_PASSENGER_VND * (passengers.adults + passengers.children);
  return {
    totalPriceVnd: priceBreakdown.reduce((sum, l) => sum + l.totalVnd, 0) + serviceFeeVnd,
    serviceFeeVnd,
    priceBreakdown,
  };
}

/** Price-change scenario: new total = old + ~8%, rounded to 1,000 VND. */
export function increasedPrice(totalPriceVnd: number): number {
  return roundToThousand(totalPriceVnd * 1.08);
}

interface FlightTemplate {
  airlineCode: string;
  airlineName: string;
  flightNumber: string;
  departTime: string; // HH:mm Asia/Ho_Chi_Minh
  durationMinutes: number;
  adultBaseFareVnd: number;
  packages: {
    suffix: string;
    name: string;
    bookingClass: string;
    baggageKg: number;
    cabinBaggageKg: number;
    fareDeltaVnd: number;
    refundable: boolean;
    changeable: boolean;
    description: string;
  }[];
}

const ECO = {
  suffix: "eco",
  name: "Eco Tiết kiệm",
  bookingClass: "Y",
  baggageKg: 0,
  cabinBaggageKg: 7,
  fareDeltaVnd: 0,
  refundable: false,
  changeable: true,
  description: "Không hoàn vé. Đổi ngày có phí. Chưa gồm hành lý ký gửi.",
};
const FLEX = {
  suffix: "flex",
  name: "Eco Linh hoạt",
  bookingClass: "M",
  baggageKg: 23,
  cabinBaggageKg: 10,
  fareDeltaVnd: 350_000,
  refundable: true,
  changeable: true,
  description: "Hoàn vé có phí. Đổi ngày miễn phí chênh lệch. Gồm 23kg ký gửi.",
};

/**
 * Deterministic fake schedule. Deliberately includes the hard cases:
 * VN210 twice at different times (same flight number, different offerId)
 * and VJ120 with two packages sharing bookingClass "E" but different
 * baggage/price (packageId is the key, never flight number/class).
 */
const TEMPLATES: FlightTemplate[] = [
  { airlineCode: "VN", airlineName: "Vietnam Airlines", flightNumber: "VN210", departTime: "06:00", durationMinutes: 125, adultBaseFareVnd: 1_450_000, packages: [ECO, FLEX] },
  { airlineCode: "VJ", airlineName: "Vietjet Air", flightNumber: "VJ120", departTime: "08:15", durationMinutes: 130, adultBaseFareVnd: 990_000, packages: [
    { suffix: "eco-light", name: "Eco Light", bookingClass: "E", baggageKg: 0, cabinBaggageKg: 7, fareDeltaVnd: 0, refundable: false, changeable: true, description: "Không hoàn vé. Chưa gồm hành lý ký gửi, xách tay 7kg." },
    { suffix: "eco-plus", name: "Eco Plus", bookingClass: "E", baggageKg: 20, cabinBaggageKg: 7, fareDeltaVnd: 180_000, refundable: false, changeable: true, description: "Không hoàn vé. Gồm 20kg hành lý ký gửi, xách tay 7kg." },
  ] },
  { airlineCode: "QH", airlineName: "Bamboo Airways", flightNumber: "QH202", departTime: "10:45", durationMinutes: 120, adultBaseFareVnd: 1_150_000, packages: [ECO, FLEX] },
  { airlineCode: "VN", airlineName: "Vietnam Airlines", flightNumber: "VN210", departTime: "13:30", durationMinutes: 125, adultBaseFareVnd: 1_290_000, packages: [ECO, FLEX] },
  { airlineCode: "VU", airlineName: "Vietravel Airlines", flightNumber: "VU301", departTime: "19:20", durationMinutes: 135, adultBaseFareVnd: 1_090_000, packages: [ECO, FLEX] },
];

function routeFareOffset(origin: string, destination: string): number {
  if (origin === "HAN" && destination === "SGN") return 0;
  const hash = createHash("sha256").update(`${origin}-${destination}`).digest();
  return (hash[0] % 9 - 4) * 50_000; // deterministic ±200k by route
}

export function fakeOffers(
  origin: string,
  destination: string,
  departureDate: string,
  passengers: PassengerCounts,
): FlightOffer[] {
  const offset = routeFareOffset(origin, destination);
  return TEMPLATES.map((t, i) => {
    const departure = new Date(`${departureDate}T${t.departTime}:00+07:00`);
    const arrival = new Date(departure.getTime() + t.durationMinutes * 60_000);
    const isoVn = (d: Date) =>
      `${new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 19)}+07:00`;
    const offerId = `offer-${origin}-${destination}-${departureDate}-${i + 1}-${t.flightNumber}-${t.departTime.replace(":", "")}`;
    const farePackages: FarePackage[] = t.packages.map((p) => {
      const priced = pricePackage(t.adultBaseFareVnd + offset + p.fareDeltaVnd, passengers);
      return {
        packageId: `${offerId}-${p.suffix}`,
        name: p.name,
        bookingClass: p.bookingClass,
        baggageKg: p.baggageKg,
        cabinBaggageKg: p.cabinBaggageKg,
        totalPriceVnd: priced.totalPriceVnd,
        serviceFeeVnd: priced.serviceFeeVnd,
        priceBreakdown: priced.priceBreakdown,
        conditions: {
          refundable: p.refundable,
          changeable: p.changeable,
          description: p.description,
        },
      };
    });
    return {
      offerId,
      airlineCode: t.airlineCode,
      airlineName: t.airlineName,
      flightNumber: t.flightNumber,
      origin,
      destination,
      departureAt: isoVn(departure),
      arrivalAt: isoVn(arrival),
      durationMinutes: t.durationMinutes,
      stops: 0,
      farePackages,
    };
  });
}

/** Stable hash of a JSON payload for idempotency conflict detection. */
export function payloadHash(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function orderPresentation(status: OrderStatus): { nextStep: string; actions: string[] } {
  switch (status) {
    case "DRAFT":
      return { nextStep: "Đơn đã được lưu. Vui lòng xác nhận giữ chỗ để hoàn tất đặt vé.", actions: ["BOOK"] };
    case "PENDING":
      return { nextStep: "Đang xử lý giữ chỗ, vui lòng chờ trong giây lát và không đặt lại.", actions: ["WAIT"] };
    case "HELD":
      return { nextStep: "Đã giữ chỗ thành công. Vui lòng thanh toán trước hạn giữ chỗ để xuất vé.", actions: [] };
    case "UNKNOWN":
      return { nextStep: "Đang xác minh trạng thái giữ chỗ với hãng, vui lòng không đặt lại.", actions: ["WAIT"] };
    case "REJECTED":
      return { nextStep: "Hãng đã từ chối giữ chỗ. Vui lòng chọn chuyến khác.", actions: ["SEARCH_AGAIN"] };
  }
}
