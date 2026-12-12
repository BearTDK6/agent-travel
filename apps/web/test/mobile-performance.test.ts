import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OFFER_PAGE_SIZE, nextShownCount, visibleOffers } from "../src/logic.js";

/** OTA-069: mobile + performance pass. The batching helper is unit
 *  tested; bundle splitting and the 360px CSS guards are source
 *  assertions (same style as OTA-048) because this suite has no
 *  browser — real Safari/Android checks are listed in
 *  docs/mobile-performance.md for QA/pilot, not claimed here. */

const offers = Array.from({ length: 25 }, (_, i) => `offer-${i + 1}`);

describe("visibleOffers (OTA-069 list batching)", () => {
  it("first batch is one page, the rest stays hidden behind xem thêm", () => {
    const page = visibleOffers(offers, OFFER_PAGE_SIZE);
    expect(page.visible).toEqual(offers.slice(0, OFFER_PAGE_SIZE));
    expect(page.hiddenCount).toBe(25 - OFFER_PAGE_SIZE);
    expect(page.nextCount).toBe(OFFER_PAGE_SIZE);
  });

  it("last partial batch reveals only what is left", () => {
    const page = visibleOffers(offers, 20);
    expect(page.visible).toHaveLength(20);
    expect(page.hiddenCount).toBe(5);
    expect(page.nextCount).toBe(5);
    const done = visibleOffers(offers, nextShownCount(20, offers.length));
    expect(done.visible).toEqual(offers);
    expect(done.hiddenCount).toBe(0);
    expect(done.nextCount).toBe(0);
  });

  it("short and empty lists render whole, with no xem thêm", () => {
    expect(visibleOffers(offers.slice(0, 3), OFFER_PAGE_SIZE))
      .toEqual({ visible: offers.slice(0, 3), hiddenCount: 0, nextCount: 0 });
    expect(visibleOffers([], OFFER_PAGE_SIZE))
      .toEqual({ visible: [], hiddenCount: 0, nextCount: 0 });
  });

  it("clamps nonsense counts instead of hiding or duplicating offers", () => {
    // A stale shownCount from a longer previous search shows all.
    expect(visibleOffers(offers, 999).visible).toEqual(offers);
    // Zero/negative/NaN fall back to the first page, never to empty.
    for (const bad of [0, -5, Number.NaN]) {
      expect(visibleOffers(offers, bad).visible).toHaveLength(OFFER_PAGE_SIZE);
    }
    expect(nextShownCount(999, 25)).toBe(25);
    expect(nextShownCount(0, 25)).toBe(OFFER_PAGE_SIZE * 2);
    expect(nextShownCount(10, 0)).toBe(0);
  });

  it("preserves order and identity — batching never re-sorts or re-prices", () => {
    const page = visibleOffers(offers, 20);
    page.visible.forEach((offer, i) => expect(offer).toBe(offers[i]));
  });
});

describe("OTA-069 bundle + 360px source guards", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");

  it("support console is lazy-loaded, not in the initial bundle", () => {
    expect(app).toContain('lazy(() => import("./SupportScreen.js"))');
    expect(app).not.toContain('import SupportScreen from "./SupportScreen.js"');
    expect(app).toContain("<Suspense");
    expect(app).toContain("Đang tải màn hình hỗ trợ nội bộ");
  });

  it("results render one batch with a real xem thêm button", () => {
    expect(app).toContain("page.visible.map((offer)");
    expect(app).not.toContain("{offers.map((offer)");
    expect(app).toContain('className="btn ghost show-more"');
    expect(app).toContain("Xem thêm {page.nextCount} chuyến");
    // Filter/sort/search changes restart from the first batch.
    expect(app).toContain("setShownCount(OFFER_PAGE_SIZE)");
  });

  it("360px: no page-level horizontal overflow guards ship in CSS", () => {
    expect(css).toContain("overflow-x: clip");
    expect(css).toContain("env(safe-area-inset-left)");
    expect(css).toContain(".route-grid > *");
    expect(css).toContain("min-width: 0");
    expect(css).toContain("overflow-wrap: anywhere");
    // Wide tables/steps scroll inside their own box, not the page.
    expect(css).toContain(".compare { max-width: 100%");
    expect(css).toContain(".steps { max-width: 100%");
    // Total price wraps under its label instead of overflowing.
    expect(css).toContain(".summary-card .total-line { flex-wrap: wrap; }");
    expect(indexHtml).toContain("viewport-fit=cover");
  });

  it("long lists skip off-screen rendering; inputs avoid iOS zoom", () => {
    expect(css).toContain(".offer { content-visibility: auto;");
    expect(css).toContain("contain-intrinsic-size: auto 340px");
    expect(css).toContain("input, select, textarea { min-width: 0; max-width: 100%; font-size: 16px; }");
    expect(css).toContain("touch-action: manipulation");
  });

  it("a failed support-chunk load shows recovery, not a blank screen (QA #130)", () => {
    expect(app).toContain("SupportChunkBoundary");
    expect(app).toContain("getDerivedStateFromError");
    expect(app).toContain("Không tải được màn hình hỗ trợ nội bộ");
    expect(app).toContain("window.location.reload()");
  });

  it("keyboard affordances from OTA-048 are still present", () => {
    expect(app).toContain("skip-link");
    expect(app).toContain('role="combobox"');
    expect(app).toContain('aria-describedby="pc-desc"');
    expect(css).toContain(":focus-visible");
  });
});
