/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-011 (#12) — dữ liệu chuẩn + test hợp đồng.
 * Acceptance: có ví dụ thành công và thất bại dựng hoàn toàn từ dữ
 * liệu chuẩn dùng chung (@ota/contracts/fixtures), không dữ liệu khách
 * thật. Ba lớp kiểm chứng:
 *  1. Bảng giá chuẩn khớp đúng FakeFlightProvider (fakeOffers) — lệch
 *     là test đỏ, fixture và provider không trôi khỏi nhau âm thầm.
 *  2. Ví dụ thành công qua API thật (in-memory): khách mẫu ADT+CHD+INF,
 *     đồng hồ giả cho ngày bay, search -> quote -> order.
 *  3. Ví dụ thất bại: sold-out 409 SOLD_OUT, price-change chưa chấp
 *     nhận 422 PRICE_NOT_ACCEPTED, khách sai băng tuổi 400 — mọi lỗi
 *     đúng shape ApiError {code,message,traceId,action,retryable}.
 * Không gọi BGT/Airdata, không vé/tiền thật.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import {
  FIXTURE_CONTACT,
  FIXTURE_FARE_TABLE,
  FIXTURE_ROUTE,
  FIXTURE_SCENARIOS,
  FakeClock,
  fixturePassengers,
  fixtureUnitFareVnd,
} from "@ota/contracts/fixtures";
import { createApp } from "../src/app.js";
import { fakeOffers } from "../src/domain.js";
import { InMemoryStore } from "../src/store.js";

const clock = new FakeClock();
const departureDate = clock.departureDate();
const counts = { adults: 1, children: 1, infants: 1 };

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp(new InMemoryStore()).listen(0);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => server.close());

async function newClient() {
  const res = await fetch(`${base}/api/v1/session`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await res.json();
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json", cookie,
        ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
}

async function searchAndQuote(scenario: string) {
  const call = await newClient();
  const created = await call("POST", "/api/v1/flight-searches", {
    ...FIXTURE_ROUTE, departureDate, passengers: counts, scenario,
  });
  expect(created.status).toBe(202);
  const search = await call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  expect(search.status).toBe(200);
  const offer = search.body.offers[0];
  const pkg = offer.farePackages[0];
  const quote = await call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId, packageId: pkg.packageId,
  });
  return { call, search: search.body, offer, pkg, quote };
}

function expectApiError(body: any, code: string) {
  expect(Object.keys(body).sort()).toEqual(
    ["action", "code", "message", "retryable", "traceId"],
  );
  expect(body.code).toBe(code);
  expect(typeof body.message).toBe("string");
  expect(body.traceId).toBeTruthy();
  expect(typeof body.retryable).toBe("boolean");
}

describe("OTA-011 bảng giá chuẩn khớp FakeFlightProvider", () => {
  it("mọi chuyến/gói/đơn giá ADT-CHD-INF khớp fixture, tổng = breakdown + phí", () => {
    const offers = fakeOffers(FIXTURE_ROUTE.origin, FIXTURE_ROUTE.destination, departureDate, counts);
    expect(offers).toHaveLength(FIXTURE_FARE_TABLE.length);
    for (const [i, flight] of FIXTURE_FARE_TABLE.entries()) {
      const offer = offers[i];
      expect(offer.flightNumber).toBe(flight.flightNumber);
      expect(offer.airlineCode).toBe(flight.airlineCode);
      expect(offer.departureAt).toContain(`T${flight.departTime}:00+07:00`);
      expect(offer.durationMinutes).toBe(flight.durationMinutes);
      expect(offer.farePackages).toHaveLength(flight.packages.length);
      for (const [j, pkg] of flight.packages.entries()) {
        const live = offer.farePackages[j];
        expect(live.packageId.endsWith(`-${pkg.suffix}`)).toBe(true);
        expect(live.fareGroup).toBe(pkg.fareGroup);
        expect(live.bookingClass).toBe(pkg.bookingClass);
        expect(live.baggageKg).toBe(pkg.baggageKg);
        for (const line of live.priceBreakdown) {
          expect(line.unitPriceVnd).toBe(fixtureUnitFareVnd(flight, pkg, line.passengerType));
          expect(line.totalVnd).toBe(line.unitPriceVnd * line.count);
        }
        // Phí dịch vụ là cấu hình vận hành (SystemConfig), fixture không
        // chốt số — chỉ chốt bất biến tổng tiền BE tính.
        const breakdownSum = live.priceBreakdown.reduce((s, l) => s + l.totalVnd, 0);
        expect(live.totalPriceVnd).toBe(breakdownSum + live.serviceFeeVnd);
      }
    }
  });

  it("danh mục kịch bản chuẩn khớp enum scenario API chấp nhận", async () => {
    const call = await newClient();
    for (const { scenario } of FIXTURE_SCENARIOS) {
      const res = await call("POST", "/api/v1/flight-searches", {
        ...FIXTURE_ROUTE, departureDate, passengers: counts, scenario,
      });
      expect(res.status, scenario).toBe(202);
    }
    const bogus = await call("POST", "/api/v1/flight-searches", {
      ...FIXTURE_ROUTE, departureDate, passengers: counts, scenario: "khong-co-that",
    });
    expect(bogus.status).toBe(400);
    expectApiError(bogus.body, "VALIDATION_ERROR");
  });
});

describe("OTA-011 ví dụ thành công từ dữ liệu chuẩn", () => {
  it("khách mẫu ADT+CHD+INF: search -> quote ACTIVE -> tạo đơn DRAFT", async () => {
    const { call, quote } = await searchAndQuote("success");
    expect(quote.status).toBe(201);
    expect(quote.body.status).toBe("ACTIVE");
    const order = await call("POST", "/api/v1/orders", {
      quoteId: quote.body.quoteId,
      expectedTotalPriceVnd: quote.body.totalPriceVnd,
      passengers: fixturePassengers(counts, departureDate),
      contact: FIXTURE_CONTACT,
      acceptedTerms: true,
    }, { "Idempotency-Key": "ota011-success" });
    expect(order.status).toBe(201);
    expect(order.body.status).toBe("DRAFT");
    expect(order.body.totalPriceVnd).toBe(quote.body.totalPriceVnd);
    expect(order.body.passengers.map((p: any) => p.type)).toEqual(["ADT", "CHD", "INF"]);
    expect(order.body.contact.email).toBe("khach.mau@example.com");
    expect(order.body.pnr).toBeNull();
  });
});

describe("OTA-011 ví dụ thất bại từ dữ liệu chuẩn", () => {
  it("sold-out: báo giá 409 SOLD_OUT đúng shape lỗi, không tạo quote", async () => {
    const { quote } = await searchAndQuote("sold-out");
    expect(quote.status).toBe(409);
    expectApiError(quote.body, "SOLD_OUT");
    expect(quote.body.retryable).toBe(false);
  });

  it("price-change: chưa chấp nhận giá mới thì tạo đơn 422, chấp nhận xong tạo được", async () => {
    const { call, quote } = await searchAndQuote("price-change");
    expect(quote.status).toBe(201);
    expect(quote.body.status).toBe("PRICE_CHANGED");
    expect(quote.body.totalPriceVnd).toBeGreaterThan(quote.body.previousTotalPriceVnd);
    const body = {
      quoteId: quote.body.quoteId,
      expectedTotalPriceVnd: quote.body.totalPriceVnd,
      passengers: fixturePassengers(counts, departureDate),
      contact: FIXTURE_CONTACT,
      acceptedTerms: true,
    };
    const refused = await call("POST", "/api/v1/orders", body,
      { "Idempotency-Key": "ota011-price-change" });
    expect(refused.status).toBe(422);
    expectApiError(refused.body, "PRICE_NOT_ACCEPTED");

    const accepted = await call("POST", `/api/v1/flight-quotes/${quote.body.quoteId}/accept`, {});
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe("ACTIVE");
    const order = await call("POST", "/api/v1/orders", body,
      { "Idempotency-Key": "ota011-price-change" });
    expect(order.status).toBe(201);
    expect(order.body.totalPriceVnd).toBe(quote.body.totalPriceVnd);
  });

  it("khách mẫu bị sửa sai băng tuổi: 400 VALIDATION_ERROR, không tạo đơn", async () => {
    const { call, quote } = await searchAndQuote("success");
    const passengers = fixturePassengers(counts, departureDate);
    // CHD mẫu 7 tuổi bị sửa thành 30 tuổi tại ngày bay -> sai băng CHD.
    passengers[1] = { ...passengers[1], dateOfBirth: passengers[0].dateOfBirth };
    const res = await call("POST", "/api/v1/orders", {
      quoteId: quote.body.quoteId,
      expectedTotalPriceVnd: quote.body.totalPriceVnd,
      passengers,
      contact: FIXTURE_CONTACT,
      acceptedTerms: true,
    }, { "Idempotency-Key": "ota011-wrong-age-band" });
    expect(res.status).toBe(400);
    expectApiError(res.body, "VALIDATION_ERROR");
  });
});
