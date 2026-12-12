import { test, expect, type Response } from "@playwright/test";
// OTA-011 standard fixtures (built contracts dist — `pnpm build`
// first, see docs/e2e-playwright.md). Relative import on purpose:
// @ota/contracts is not a root dependency, and the fixture entry
// must never ship in the web bundle. All values are invented
// (example.com contact, sample passenger) — no real PNR/OTP/secret,
// and the API under test runs PROVIDER_MODE=fake, so this flow can
// never book or charge anything real.
import {
  FIXTURE_CONTACT,
  FakeClock,
  fixturePassenger,
} from "../packages/contracts/dist/fixtures.js";

/**
 * OTA-012 (#13): the S0 demo flow through the real UI, desktop +
 * mobile (playwright.config.ts projects).
 *
 * The point of this spec is the wrong-fare-code failure mode: it
 * deliberately picks a package that is NOT the first one on screen
 * (second offer, its last package), records that package's
 * packageId/booking class/total from the search API response, then
 * asserts the quote request the UI sends carries exactly that
 * packageId, the checkout/review screens show that package and the
 * quote total, and the held order keeps the same total. A UI that
 * silently quotes the first/cheapest package fails here even
 * though the flow would still "work".
 */

interface FarePackage {
  packageId: string;
  name: string;
  bookingClass: string;
  totalPriceVnd: number;
}
interface Offer {
  offerId: string;
  flightNumber: string;
  departureAt: string;
  farePackages: FarePackage[];
}
interface SearchResult {
  searchId: string;
  offers: Offer[];
}
interface Quote {
  quoteId: string;
  status: string;
  totalPriceVnd: number;
  offer?: { selectedPackage?: FarePackage };
}
interface Order {
  orderId: string;
  orderCode?: string;
  status: string;
  totalPriceVnd?: number;
  holdCode?: string | null;
}

/** Mirrors apps/web/src/format.ts formatVnd (vi-VN grouping + ₫). */
function formatVnd(amount: number): string {
  return `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(amount)} ₫`;
}

async function jsonOf<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

test("demo HAN→SGN: chọn gói không phải gói đầu, giữ chỗ HELD, tải lại vẫn thấy đơn", async ({ page }) => {
  // Count Book calls for the whole test: exactly one, and the
  // reload at the end must not send another (anti-duplicate, OTA-007).
  let bookRequests = 0;
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/api\/v1\/orders\/[^/]+\/book$/.test(new URL(req.url()).pathname)) {
      bookRequests += 1;
    }
  });

  const departureDate = new FakeClock().departureDate(7);
  const passenger = fixturePassenger("ADT", departureDate);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Tìm vé máy bay nội địa" })).toBeVisible();
  await expect(page.getByText("Dữ liệu giả lập — bản demo, không đặt vé thật")).toBeVisible();

  // Defaults are HAN→SGN, 1 adult, scenario "success"; pin the date
  // (+7 days) and the scenario explicitly so the run is stable.
  await page.getByLabel("Ngày bay").fill(departureDate);
  await page.locator('input[name="scenario"][value="success"]').check();

  // Search: capture whichever response carries the offers (the API
  // may answer the POST directly or via the poll GET).
  const searchResponse = page.waitForResponse(async (res) => {
    if (!res.ok() || !res.url().includes("/api/v1/flight-searches")) return false;
    try {
      const body = (await res.json()) as Partial<SearchResult>;
      return Array.isArray(body.offers) && body.offers.length > 0;
    } catch {
      return false;
    }
  });
  await page.getByRole("button", { name: "Tìm chuyến HAN → SGN", exact: true }).click();
  const search = await jsonOf<SearchResult>(await searchResponse);
  expect(search.offers.length).toBeGreaterThanOrEqual(2);

  // Target: second offer's last package — never the first package
  // on screen, and not the first package of its own offer either.
  const targetOffer = search.offers[1];
  const targetPkg = targetOffer.farePackages[targetOffer.farePackages.length - 1];
  expect(targetOffer.farePackages.length).toBeGreaterThanOrEqual(2);
  expect(targetPkg.packageId).not.toBe(search.offers[0].farePackages[0].packageId);
  expect(targetPkg.packageId).not.toBe(targetOffer.farePackages[0].packageId);

  await expect(page.getByText(`${search.offers.length} chuyến phù hợp`)).toBeVisible();

  // Locate the exact card/package in the DOM by flight + departure
  // time (browser zone pinned to Asia/Ho_Chi_Minh in the config),
  // then by package name + formatted total. If the UI ever renders
  // a different package under this button, these checks fail here
  // instead of quoting the wrong fare code downstream.
  const departTime = targetOffer.departureAt.slice(11, 16);
  const cards = page.locator("article.card.offer");
  let targetCard = null;
  for (let i = 0; i < (await cards.count()); i += 1) {
    const text = await cards.nth(i).innerText();
    if (text.includes(targetOffer.flightNumber) && text.includes(departTime)) {
      expect(targetCard, "flight+time must identify exactly one offer card").toBeNull();
      targetCard = cards.nth(i);
    }
  }
  expect(targetCard, `offer card ${targetOffer.flightNumber} ${departTime} not found`).not.toBeNull();

  const packageBox = targetCard!
    .locator(".package")
    .filter({ hasText: targetPkg.name })
    .filter({ hasText: formatVnd(targetPkg.totalPriceVnd) });
  await expect(packageBox).toHaveCount(1);
  await expect(packageBox).toContainText(`Hạng ${targetPkg.bookingClass}`);

  // Quote: assert the request the UI sends names the clicked
  // package, and the quote that comes back is for that package at
  // the search total (success scenario: no price change).
  const quoteRequest = page.waitForRequest(
    (req) => req.method() === "POST" && req.url().includes("/api/v1/flight-quotes"),
  );
  const quoteResponse = page.waitForResponse(
    (res) => res.request().method() === "POST" && res.url().includes("/api/v1/flight-quotes"),
  );
  await packageBox.getByRole("button", { name: "Chọn gói này", exact: true }).click();

  const quoteBody = (await quoteRequest).postDataJSON() as {
    searchId: string; offerId: string; packageId: string;
  };
  expect(quoteBody).toEqual({
    searchId: search.searchId,
    offerId: targetOffer.offerId,
    packageId: targetPkg.packageId,
  });

  const quoteRes = await quoteResponse;
  expect(quoteRes.ok()).toBeTruthy();
  const quote = await jsonOf<Quote>(quoteRes);
  expect(quote.status).toBe("ACTIVE");
  expect(quote.totalPriceVnd).toBe(targetPkg.totalPriceVnd);
  expect(quote.offer?.selectedPackage?.packageId).toBe(targetPkg.packageId);
  expect(quote.offer?.selectedPackage?.bookingClass).toBe(targetPkg.bookingClass);

  // Checkout shows the chosen package and the quote total.
  await expect(page.getByRole("heading", { name: "Thông tin hành khách" })).toBeVisible();
  await expect(page.getByText(`Gói ${targetPkg.name}`)).toBeVisible();
  await expect(page.getByText(formatVnd(quote.totalPriceVnd)).first()).toBeVisible();

  await page.getByLabel("Họ", { exact: true }).fill(passenger.lastName);
  await page.getByLabel("Tên đệm và tên", { exact: true }).fill(passenger.firstName);
  await page.getByLabel("Ngày sinh", { exact: true }).fill(passenger.dateOfBirth);
  await page.getByLabel(/Tôi xác nhận tên hiển thị/).check();
  await page.getByLabel("Họ tên người liên hệ", { exact: true }).fill(FIXTURE_CONTACT.name);
  await page.getByLabel("Email nhận thông tin đơn", { exact: true }).fill(FIXTURE_CONTACT.email);
  await page.getByLabel("Số điện thoại", { exact: true }).fill(FIXTURE_CONTACT.phone);

  await page.getByRole("button", { name: "Rà soát trước khi giữ chỗ", exact: true }).click();

  // Final review: same package, same total, fixture contact.
  await expect(page.getByRole("heading", { name: "Rà soát cuối trước khi giữ chỗ" })).toBeVisible();
  await expect(page.getByText(`Gói ${targetPkg.name}`).first()).toBeVisible();
  await expect(page.getByText(formatVnd(quote.totalPriceVnd)).first()).toBeVisible();
  await expect(page.getByText(FIXTURE_CONTACT.email)).toBeVisible();

  await page.getByLabel(/Tôi đã đọc và chấp thuận điều khoản/).check();
  const holdButton = page.getByRole("button", { name: "Giữ chỗ ngay", exact: true });
  await expect(holdButton).toBeEnabled();

  const orderResponse = page.waitForResponse(
    (res) => res.request().method() === "POST" && /\/api\/v1\/orders$/.test(new URL(res.url()).pathname),
  );
  const bookResponse = page.waitForResponse(
    (res) => res.request().method() === "POST" && /\/api\/v1\/orders\/[^/]+\/book$/.test(new URL(res.url()).pathname),
  );
  await holdButton.click();

  const order = await jsonOf<Order>(await orderResponse);
  expect(order.totalPriceVnd).toBe(quote.totalPriceVnd);
  // Book is asynchronous by design: 202 + PENDING, the worker drains
  // the hold outbox to HELD and the order screen polls for it.
  const booked = await jsonOf<Order>(await bookResponse);
  expect(booked.orderId).toBe(order.orderId);
  expect(booked.status).toBe("PENDING");
  expect(bookRequests).toBe(1);

  // Order screen: polls to HELD + hold code, order id in the hash.
  await expect(page.getByRole("heading", { name: "✓ Đã giữ chỗ thành công" })).toBeVisible();
  const holdCode = (await page.locator(".hold-code").first().innerText()).trim();
  expect(holdCode).toBeTruthy();
  expect(holdCode).not.toBe("—");
  await expect(page.getByText(`Mã giữ chỗ: ${holdCode}`)).toBeVisible();
  await expect(page.locator(".order-facts")).toContainText("HELD");
  await expect(page.locator(".order-facts")).toContainText(formatVnd(quote.totalPriceVnd));
  expect(page.url()).toContain(`#/don-hang/${order.orderId}`);

  // Reload: same order, still HELD, and no second Book request.
  await page.reload();
  await expect(page.getByRole("heading", { name: "✓ Đã giữ chỗ thành công" })).toBeVisible();
  await expect(page.getByText(`Mã giữ chỗ: ${holdCode}`)).toBeVisible();
  await expect(page.locator(".order-facts")).toContainText("HELD");
  expect(bookRequests).toBe(1);

  // Sanitised evidence summary (fake ids/totals only — no contact,
  // no passenger DOB, no tokens) for the CI artefact/trace review.
  await test.info().attach("demo-flow-evidence.json", {
    contentType: "application/json",
    body: JSON.stringify({
      route: "HAN-SGN",
      departureDate,
      flightNumber: targetOffer.flightNumber,
      packageId: targetPkg.packageId,
      bookingClass: targetPkg.bookingClass,
      quoteTotalPriceVnd: quote.totalPriceVnd,
      orderCode: order.orderCode ?? null,
      status: "HELD",
      bookRequests,
      providerMode: "fake",
    }, null, 2),
  });
});
