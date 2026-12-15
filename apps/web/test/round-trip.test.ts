import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  TRIP_TYPE_OPTIONS, adjustReturnDate, comparePackages, directionLabel,
  isRoundTripOffer, offerLegs, orderLegRows, orderTrackingView,
  packageDirectionPrices, packagePriceSummary, retrieveComparisonView,
  validateSearchCriteria,
} from "../src/logic.js";
import type { FarePackage, Offer, Order, RetrieveComparison } from "../src/types.js";

/** OTA-RT-01 (#160) — FE khứ hồi: validate ngày về, cặp leg + tiền
 *  từng chiều (số BE trả, FE chỉ hiển thị/kiểm tra cộng), đơn hai
 *  chiều/PARTIAL khóa thanh toán, khối đối chiếu Retrieve. Nối dây
 *  React/api là source assertion (suite không có trình duyệt, cùng
 *  phong cách OTA-008/010/048). */

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const apiSrc = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");

const rtPackage: FarePackage = {
  packageId: "rt-eco", name: "Eco", bookingClass: "E",
  baggageKg: 0, cabinBaggageKg: 7,
  // BE rule: total = outbound fare + return fare + fee (fee once).
  totalPriceVnd: 1_450_000 + 1_200_000 + 50_000, serviceFeeVnd: 50_000,
  priceBreakdown: [
    { passengerType: "ADT", count: 1, unitPriceVnd: 2_650_000, totalVnd: 2_650_000 },
  ],
  conditions: { refundable: false, changeable: true },
  directionPrices: [
    // Deliberately return-first: helpers must order outbound first.
    { direction: "return", totalPriceVnd: 1_200_000, priceBreakdown: [] },
    { direction: "outbound", totalPriceVnd: 1_450_000, priceBreakdown: [] },
  ],
};

const rtOffer: Offer = {
  offerId: "rt1", airlineCode: "VN", airlineName: "Vietnam Airlines",
  flightNumber: "VN123", origin: "HAN", destination: "SGN",
  departureAt: "2026-12-19T06:30:00", arrivalAt: "2026-12-19T08:40:00",
  durationMinutes: 130, stops: 0, tripType: "RT",
  legs: [
    {
      direction: "return", airlineCode: "VJ", airlineName: "VietJet Air",
      flightNumber: "VJ456", origin: "SGN", destination: "HAN",
      departureAt: "2026-12-22T19:00:00", arrivalAt: "2026-12-22T21:05:00",
      durationMinutes: 125, stops: 0,
    },
    {
      direction: "outbound", airlineCode: "VN", airlineName: "Vietnam Airlines",
      flightNumber: "VN123", origin: "HAN", destination: "SGN",
      departureAt: "2026-12-19T06:30:00", arrivalAt: "2026-12-19T08:40:00",
      durationMinutes: 130, stops: 0,
    },
  ],
  farePackages: [rtPackage],
};

const owOffer: Offer = {
  offerId: "ow1", airlineCode: "VN", airlineName: "Vietnam Airlines",
  flightNumber: "VN123", origin: "HAN", destination: "SGN",
  departureAt: "2026-12-19T06:30:00", arrivalAt: "2026-12-19T08:40:00",
  durationMinutes: 130, stops: 0,
  farePackages: [{ ...rtPackage, directionPrices: undefined }],
};

describe("OTA-RT-01 validate khứ hồi (logic thuần, chặn trước khi gọi API)", () => {
  const today = new Date(2026, 11, 12);
  const base = {
    origin: "HAN", destination: "SGN", departureDate: "2026-12-19",
    counts: { adults: 1, children: 0, infants: 0 },
  };
  it("nhãn loại vé tiếng Việt", () => {
    expect(TRIP_TYPE_OPTIONS).toEqual([
      { id: "OW", label: "Một chiều" },
      { id: "RT", label: "Khứ hồi" },
    ]);
    expect(directionLabel("outbound")).toBe("Chiều đi");
    expect(directionLabel("return")).toBe("Chiều về");
  });
  it("RT hợp lệ: ngày về sau ngày đi, và về cùng ngày đi", () => {
    expect(validateSearchCriteria(
      { ...base, tripType: "RT", returnDate: "2026-12-22" }, today)).toBeNull();
    expect(validateSearchCriteria(
      { ...base, tripType: "RT", returnDate: "2026-12-19" }, today)).toBeNull();
  });
  it("RT thiếu ngày về / ngày về sai định dạng / không có thật => lỗi tiếng Việt", () => {
    expect(validateSearchCriteria({ ...base, tripType: "RT" }, today))
      .toMatch(/chọn ngày về/);
    expect(validateSearchCriteria({ ...base, tripType: "RT", returnDate: "" }, today))
      .toMatch(/chọn ngày về/);
    expect(validateSearchCriteria({ ...base, tripType: "RT", returnDate: "22/12/2026" }, today))
      .toMatch(/Ngày về chưa đúng định dạng/);
    expect(validateSearchCriteria({ ...base, tripType: "RT", returnDate: "2027-02-31" }, today))
      .toMatch(/Ngày về chưa đúng định dạng/);
  });
  it("RT ngày về trước ngày đi => lỗi, không gọi API", () => {
    expect(validateSearchCriteria(
      { ...base, tripType: "RT", returnDate: "2026-12-18" }, today))
      .toMatch(/Ngày về không được trước ngày đi/);
  });
  it("OW bỏ qua returnDate (kể cả ngày về cũ còn sót trong form)", () => {
    expect(validateSearchCriteria({ ...base, tripType: "OW" }, today)).toBeNull();
    expect(validateSearchCriteria(
      { ...base, tripType: "OW", returnDate: "2026-12-01" }, today)).toBeNull();
    expect(validateSearchCriteria(base, today)).toBeNull();
  });
  it("đổi ngày đi qua ngày về thì tự đẩy ngày về lên ngày đi", () => {
    expect(adjustReturnDate("2026-12-25", "2026-12-22")).toBe("2026-12-25");
    expect(adjustReturnDate("2026-12-20", "2026-12-22")).toBe("2026-12-22");
    expect(adjustReturnDate("2026-12-22", "2026-12-22")).toBe("2026-12-22");
    // Ngày về bị xóa/rỗng: không tự bịa ngày, validate sẽ báo lỗi.
    expect(adjustReturnDate("2026-12-25", "")).toBe("");
    expect(adjustReturnDate("", "2026-12-22")).toBe("2026-12-22");
  });
});

describe("OTA-RT-01 offer khứ hồi: cặp leg + tiền từng chiều + tổng", () => {
  it("offerLegs xếp chiều đi trước chiều về, đủ hãng/chuyến/sân bay/giờ", () => {
    const legs = offerLegs(rtOffer);
    expect(legs.map((l) => l.direction)).toEqual(["outbound", "return"]);
    expect(legs[0]).toMatchObject({
      airlineName: "Vietnam Airlines", flightNumber: "VN123",
      origin: "HAN", destination: "SGN", departureAt: "2026-12-19T06:30:00",
    });
    expect(legs[1]).toMatchObject({
      airlineName: "VietJet Air", flightNumber: "VJ456",
      origin: "SGN", destination: "HAN", departureAt: "2026-12-22T19:00:00",
    });
    expect(isRoundTripOffer(rtOffer)).toBe(true);
  });
  it("OW (payload cũ, không legs/tripType) vẫn 1 leg outbound từ field top-level", () => {
    expect(isRoundTripOffer(owOffer)).toBe(false);
    expect(offerLegs(owOffer)).toEqual([{
      direction: "outbound", airlineCode: "VN",
      airlineName: "Vietnam Airlines", flightNumber: "VN123",
      origin: "HAN", destination: "SGN",
      departureAt: "2026-12-19T06:30:00", arrivalAt: "2026-12-19T08:40:00",
      durationMinutes: 130, stops: 0,
    }]);
  });
  it("tiền từng chiều từ directionPrices; phí 1 lần; tổng là số BE", () => {
    expect(packageDirectionPrices(rtPackage).map((d) => [d.direction, d.totalPriceVnd]))
      .toEqual([["outbound", 1_450_000], ["return", 1_200_000]]);
    const s = packagePriceSummary(rtPackage);
    expect(s.serviceFeeVnd).toBe(50_000);
    expect(s.totalPriceVnd).toBe(2_700_000);
    // Cộng kiểm tra hiển thị khớp tổng BE: 1.450.000 + 1.200.000 + 50.000.
    expect(s.displayCheckSumVnd).toBe(2_700_000);
    expect(s.displayCheckMatches).toBe(true);
    const rows = comparePackages(rtOffer);
    expect(rows[0].directionPrices.map((d) => d.direction))
      .toEqual(["outbound", "return"]);
    expect(rows[0].totalPriceVnd).toBe(2_700_000);
  });
  it("tổng BE lệch cộng kiểm tra thì cờ mismatch bật, tổng vẫn lấy số BE", () => {
    const s = packagePriceSummary({ ...rtPackage, totalPriceVnd: 2_750_000 });
    expect(s.totalPriceVnd).toBe(2_750_000);
    expect(s.displayCheckSumVnd).toBe(2_700_000);
    expect(s.displayCheckMatches).toBe(false);
  });
  it("gói OW không directionPrices: không có cộng kiểm tra", () => {
    const s = packagePriceSummary(owOffer.farePackages[0]);
    expect(s.directionPrices).toEqual([]);
    expect(s.displayCheckSumVnd).toBeNull();
    expect(s.displayCheckMatches).toBeNull();
  });
});

const rtOrder: Order = {
  orderId: "ord-rt", orderCode: "OTA-RT01", status: "HELD",
  totalPriceVnd: 2_700_000, serviceFeeVnd: 50_000,
  holdCode: "HOLD-OUT", pnr: "PNROUT", bookedTotalPriceVnd: 2_700_000,
  offer: rtOffer,
  legs: [
    {
      direction: "return", status: "HELD", pnr: "PNRRET",
      passengerCount: 1, departureAt: "2026-12-22T19:00:00",
      scheduleChanged: false, holdCode: "HOLD-RET",
      totalPriceVnd: 1_200_000,
      holdUntil: "2026-12-15T10:00:00", payBy: "2026-12-15T10:00:00",
    },
    {
      direction: "outbound", status: "HELD", pnr: "PNROUT",
      passengerCount: 1, departureAt: "2026-12-19T06:30:00",
      scheduleChanged: false, holdCode: "HOLD-OUT",
      totalPriceVnd: 1_450_000,
      holdUntil: "2026-12-15T09:00:00", payBy: "2026-12-15T09:00:00",
    },
  ],
};

describe("OTA-RT-01 đơn hai chiều / PARTIAL / Retrieve", () => {
  it("orderLegRows ghép trạng thái/PNR/mã giữ/tiền/hạn từng chiều với chuyến bay", () => {
    const rows = orderLegRows(rtOrder);
    expect(rows.map((r) => r.label)).toEqual(["Chiều đi", "Chiều về"]);
    expect(rows[0]).toMatchObject({
      status: "HELD", pnr: "PNROUT", holdCode: "HOLD-OUT",
      totalPriceVnd: 1_450_000, holdUntil: "2026-12-15T09:00:00",
      payBy: "2026-12-15T09:00:00",
    });
    expect(rows[0].flight?.flightNumber).toBe("VN123");
    expect(rows[1]).toMatchObject({
      status: "HELD", pnr: "PNRRET", holdCode: "HOLD-RET",
      totalPriceVnd: 1_200_000,
    });
    expect(rows[1].flight?.flightNumber).toBe("VJ456");
  });
  it("leg chưa xác nhận: field nullable giữ null, không bịa số", () => {
    const rows = orderLegRows({
      offer: rtOffer,
      legs: [{
        direction: "return", status: "PENDING", pnr: null,
        passengerCount: 1, departureAt: null, scheduleChanged: false,
        holdCode: null, totalPriceVnd: null, holdUntil: null, payBy: null,
      }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      label: "Chiều về", status: "PENDING", pnr: null, holdCode: null,
      totalPriceVnd: null, holdUntil: null, payBy: null,
      // Giờ khởi hành lấy từ offer leg khi order leg chưa có.
      departureAt: "2026-12-22T19:00:00",
    });
  });
  it("chưa có order.legs (quote/review) thì hiện leg hành trình, chưa có trạng thái", () => {
    const rows = orderLegRows({ offer: rtOffer, legs: undefined });
    expect(rows.map((r) => [r.label, r.status, r.flight?.flightNumber]))
      .toEqual([["Chiều đi", null, "VN123"], ["Chiều về", null, "VJ456"]]);
  });
  it("PARTIAL / paymentBlocked khứ hồi vẫn khóa thanh toán như hiện tại", () => {
    const partial = orderTrackingView({
      ...rtOrder, status: "PARTIAL", paymentBlocked: true,
    });
    expect(partial.category).toBe("partial");
    expect(partial.showPayment).toBe(false);
    expect(partial.doNotRebook).toBe(true);
    const blockedHeld = orderTrackingView({ ...rtOrder, paymentBlocked: true });
    expect(blockedHeld.showPayment).toBe(false);
    // Đủ hai chiều HELD, không chặn: mới được hiện thanh toán.
    expect(orderTrackingView(rtOrder).showPayment).toBe(true);
  });

  const comparison: RetrieveComparison = {
    orderCode: "OTA-RT01", status: "HELD", matched: true,
    checkedAt: "2026-12-14T17:00:00", retrieveVersion: 2,
    totalPriceVnd: 2_700_000, serviceFeeVnd: 50_000,
    bookedTotalPriceVnd: 2_700_000,
    legs: [
      {
        direction: "return", status: "HELD", pnr: "PNRRET",
        holdCode: "HOLD-RET", totalPriceVnd: 1_200_000,
        departureAt: "2026-12-22T19:00:00",
        segments: [{
          flightNumber: "VJ456", origin: "SGN", destination: "HAN",
          departureAt: "2026-12-22T19:00:00", arrivalAt: "2026-12-22T21:05:00",
        }],
      },
      {
        direction: "outbound", status: "HELD", pnr: "PNROUT",
        holdCode: "HOLD-OUT", totalPriceVnd: 1_450_000,
        departureAt: "2026-12-19T06:30:00",
        segments: [{
          flightNumber: "VN123", origin: "HAN", destination: "SGN",
          departureAt: "2026-12-19T06:30:00", arrivalAt: "2026-12-19T08:40:00",
        }],
      },
    ],
    passengers: [{
      passengerIndex: 0, type: "ADT", firstName: "VAN A", lastName: "NGUYEN",
      directions: ["outbound", "return"],
    }],
  };
  it("retrieveComparisonView: khớp, từng chiều/chặng/khách/tổng", () => {
    const view = retrieveComparisonView(comparison);
    expect(view?.matched).toBe(true);
    expect(view?.label).toMatch(/khớp/);
    expect(view?.legs.map((l) => [l.label, l.pnr, l.holdCode, l.totalPriceVnd]))
      .toEqual([
        ["Chiều đi", "PNROUT", "HOLD-OUT", 1_450_000],
        ["Chiều về", "PNRRET", "HOLD-RET", 1_200_000],
      ]);
    expect(view?.legs[1].segments[0].flightNumber).toBe("VJ456");
    expect(view?.passengers[0].directionLabels).toEqual(["Chiều đi", "Chiều về"]);
    expect(view?.totalPriceVnd).toBe(2_700_000);
    expect(view?.bookedTotalPriceVnd).toBe(2_700_000);
  });
  it("chưa retrieve (null/thiếu) thì không có khối đối chiếu; chưa khớp thì ghi rõ", () => {
    expect(retrieveComparisonView(null)).toBeNull();
    expect(retrieveComparisonView(undefined)).toBeNull();
    const view = retrieveComparisonView({ ...comparison, matched: false });
    expect(view?.label).toMatch(/chưa khớp/);
  });
});

describe("OTA-RT-01 nối dây UI/api (source assertion)", () => {
  it("form: radio Một chiều/Khứ hồi + ô Ngày về min=ngày đi, validate trước khi gọi API", () => {
    expect(app).toContain('name="trip-type"');
    expect(app).toContain("TRIP_TYPE_OPTIONS.map");
    expect(app).toContain('id="ret-date" type="date" min={p.departureDate}');
    // #170 slice 9: ô date + chip nhanh dùng chung changeDeparture.
    expect(app).toContain("adjustReturnDate(date, p.returnDate)");
    expect(app).toContain("onChange={(e) => changeDeparture(e.target.value)}");
    // Validate chặn trước searchFlights và returnDate chỉ gửi khi RT.
    const search = app.slice(app.indexOf("async function handleSearch"));
    expect(search.indexOf("validateSearchCriteria")).toBeLessThan(
      search.indexOf("searchFlights({"));
    expect(app).toContain('...(tripType === "RT" ? { returnDate } : {})');
  });
  it("api: createSearch/searchFlights nhận tripType + returnDate", () => {
    expect(apiSrc).toContain("tripType?: TripType; returnDate?: string;");
    expect(apiSrc).toContain("tripType: created.tripType ?? body.tripType");
  });
  it("kết quả/quote/đơn hiện cặp chiều + phí tính 1 lần; PARTIAL không có nút thanh toán", () => {
    expect(app).toContain("function DirectionPriceList");
    expect(app).toContain("Phí dịch vụ (tính 1 lần cho cả đơn khứ hồi)");
    expect(app).toContain("function OrderLegsPanel");
    expect(app).toContain("function RetrieveComparisonPanel");
    expect(app).toContain("<RetrieveComparisonPanel order={order} />");
    // Thanh toán chỉ render khi tracking.showPayment (PARTIAL/blocked = false).
    expect(app).toContain("{tracking.showPayment &&");
  });
});
