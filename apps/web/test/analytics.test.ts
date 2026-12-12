import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildFunnelPayload, FunnelAnalytics, leadDaysBand, passengerBand,
  robotsMetaForHash, type FunnelEventPayload,
} from "../src/analytics.js";

/** OTA-070: anonymous funnel analytics + SEO/cache guards. The
 *  payload builder is the client-side PII firewall; the API
 *  re-validates the same allowlist (apps/api/test/analytics.test.ts).
 *  nginx/robots/index assertions are source checks in the style of
 *  OTA-069 — no browser or nginx runs in this suite. */

function recorder() {
  const sent: FunnelEventPayload[] = [];
  const analytics = new FunnelAnalytics(async (payload) => { sent.push(payload); });
  return { analytics, sent };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("buildFunnelPayload allowlist (OTA-070)", () => {
  it("keeps only event/outcome/coarse dimensions", () => {
    expect(buildFunnelPayload({
      event: "search_completed", outcome: "results",
      cabin: "ECONOMY", passengerBand: "2", leadDaysBand: "2-7",
    })).toEqual({
      event: "search_completed", outcome: "results",
      cabin: "ECONOMY", passengerBand: "2", leadDaysBand: "2-7",
    });
  });

  it("strips ids, PII, exact money, URL/hash/query, referrer, user-agent", () => {
    const payload = buildFunnelPayload({
      event: "hold_created", outcome: "held",
      orderId: "ord-1", searchId: "s-1", sessionId: "sess-1",
      offerId: "o-1", packageId: "p-1", quoteId: "q-1",
      name: "Nguyen Van A", email: "a@example.com", phone: "0901234567",
      pnr: "ABC123", totalPriceVnd: 4283000,
      url: "https://example.com/#/don-hang/ord-1", hash: "#/don-hang/ord-1",
      query: "?payment=success", referrer: "https://example.com/",
      userAgent: "Mozilla/5.0",
    });
    expect(payload).toEqual({ event: "hold_created", outcome: "held" });
    expect(JSON.stringify(payload)).not.toMatch(/ord-1|example|0901234567|ABC123|4283000|Mozilla/);
  });

  it("drops unknown events and outcomes not allowed for the event", () => {
    expect(buildFunnelPayload({ event: "page_view", outcome: "results" })).toBeNull();
    expect(buildFunnelPayload({ event: "search_completed", outcome: "paid" })).toBeNull();
    expect(buildFunnelPayload({ event: "ticket_issued" })).toBeNull();
    expect(buildFunnelPayload(null)).toBeNull();
    expect(buildFunnelPayload([{ event: "search_completed", outcome: "results" }])).toBeNull();
    expect(buildFunnelPayload("search_completed")).toBeNull();
  });

  it("omits invalid dimensions instead of sending them", () => {
    expect(buildFunnelPayload({
      event: "offer_selected", outcome: "selected",
      cabin: "SUITE", passengerBand: "7", leadDaysBand: "tomorrow",
    })).toEqual({ event: "offer_selected", outcome: "selected" });
  });

  it("bands passengers and lead days coarsely", () => {
    expect(passengerBand(1)).toBe("1");
    expect(passengerBand(2)).toBe("2");
    expect(passengerBand(4)).toBe("3-4");
    expect(passengerBand(9)).toBe("5+");
    expect(passengerBand(0)).toBeUndefined();
    const today = new Date(2026, 11, 12);
    expect(leadDaysBand("2026-12-12", today)).toBe("0-1");
    expect(leadDaysBand("2026-12-19", today)).toBe("2-7");
    expect(leadDaysBand("2027-01-11", today)).toBe("8-30");
    expect(leadDaysBand("2027-02-01", today)).toBe("31+");
    expect(leadDaysBand("2026-12-01", today)).toBeUndefined();
    expect(leadDaysBand("12/12/2026", today)).toBeUndefined();
  });
});

describe("FunnelAnalytics sending (OTA-070)", () => {
  it("sends allowlisted events; non-terminal steps may repeat", async () => {
    const { analytics, sent } = recorder();
    expect(analytics.track({ event: "search_completed", outcome: "results" })).toBe(true);
    expect(analytics.track({ event: "search_completed", outcome: "no_results" })).toBe(true);
    await flush();
    expect(sent.map((s) => s.outcome)).toEqual(["results", "no_results"]);
  });

  it("dedupes terminal milestones once per page session", async () => {
    const { analytics, sent } = recorder();
    analytics.track({ event: "hold_created", outcome: "held" });
    analytics.track({ event: "hold_created", outcome: "held" });
    analytics.track({ event: "payment_completed", outcome: "paid" });
    analytics.track({ event: "payment_completed", outcome: "paid" });
    analytics.track({ event: "ticket_issued", outcome: "ticketed" });
    analytics.track({ event: "ticket_issued", outcome: "ticketed" });
    await flush();
    expect(sent.map((s) => s.event)).toEqual([
      "hold_created", "payment_completed", "ticket_issued",
    ]);
  });

  it("a failing or throwing sender never throws into the booking flow", async () => {
    const rejecting = new FunnelAnalytics(async () => { throw new Error("offline"); });
    expect(() => rejecting.track({ event: "search_completed", outcome: "results" }))
      .not.toThrow();
    const throwing = new FunnelAnalytics(() => { throw new Error("sync boom"); });
    expect(() => throwing.track({ event: "search_completed", outcome: "results" }))
      .not.toThrow();
    await flush();
  });

  it("invalid input sends nothing", async () => {
    const { analytics, sent } = recorder();
    expect(analytics.track(
      { event: "search_completed", outcome: "paid" },
    )).toBe(false);
    await flush();
    expect(sent).toEqual([]);
  });
});

describe("observed transitions only (OTA-070)", () => {
  it("reload of HELD/TICKETED/PAID counts nothing", async () => {
    const { analytics, sent } = recorder();
    analytics.observeOrderStatus(null, "HELD");
    analytics.observeOrderStatus(null, "TICKETED");
    analytics.observePaymentStatus(null, "PAID");
    await flush();
    expect(sent).toEqual([]);
  });

  it("in-session transitions count once despite poll repeats", async () => {
    const { analytics, sent } = recorder();
    analytics.observeOrderStatus("PENDING", "HELD");
    analytics.observeOrderStatus("HELD", "HELD");
    analytics.observePaymentStatus("OPEN", "PAID");
    analytics.observePaymentStatus("PAID", "PAID");
    analytics.observeOrderStatus("HELD", "TICKETED");
    analytics.observeOrderStatus("TICKETED", "TICKETED");
    await flush();
    expect(sent.map((s) => s.event)).toEqual([
      "hold_created", "payment_completed", "ticket_issued",
    ]);
  });

  it("checkout-submitted hold counts on first HELD sighting, once", async () => {
    const { analytics, sent } = recorder();
    analytics.markHoldSubmitted();
    analytics.observeOrderStatus(null, "HELD");
    analytics.observeOrderStatus("HELD", "HELD");
    await flush();
    expect(sent.map((s) => s.event)).toEqual(["hold_created"]);
  });

  it("non-terminal statuses emit nothing", async () => {
    const { analytics, sent } = recorder();
    analytics.observeOrderStatus("PENDING", "UNKNOWN");
    analytics.observeOrderStatus("UNKNOWN", "REJECTED");
    analytics.observePaymentStatus("OPEN", "FAILED");
    analytics.observePaymentStatus(null, null);
    await flush();
    expect(sent).toEqual([]);
  });
});

describe("robots meta by hash (OTA-070)", () => {
  it("private screens are noindex, public landing is indexable", () => {
    expect(robotsMetaForHash("#/don-hang/ord-1")).toBe("noindex, nofollow, noarchive");
    expect(robotsMetaForHash("#/don-hang/ord-1?payment=success"))
      .toBe("noindex, nofollow, noarchive");
    expect(robotsMetaForHash("#/tra-cuu")).toBe("noindex, nofollow, noarchive");
    expect(robotsMetaForHash("#/ho-tro")).toBe("noindex, nofollow, noarchive");
    expect(robotsMetaForHash("")).toBe("index, follow");
    expect(robotsMetaForHash("#")).toBe("index, follow");
    expect(robotsMetaForHash("#noi-dung")).toBe("index, follow");
  });
});

describe("SEO/cache source guards (OTA-070)", () => {
  const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const robotsTxt = readFileSync(new URL("../public/robots.txt", import.meta.url), "utf8");
  const nginx = readFileSync(new URL("../nginx.conf", import.meta.url), "utf8");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const analyticsSrc = readFileSync(new URL("../src/analytics.ts", import.meta.url), "utf8");

  it("index.html: Vietnamese description, robots default, no invented canonical", () => {
    expect(indexHtml).toContain('name="description"');
    expect(indexHtml).toContain("vé máy bay nội địa");
    expect(indexHtml).toContain('<meta name="robots" content="index, follow" />');
    expect(indexHtml).not.toContain('rel="canonical"');
    expect(indexHtml).not.toContain("sitemap.xml");
  });

  it("robots.txt blocks /api/ and /health, declares no sitemap", () => {
    expect(robotsTxt).toContain("User-agent: *");
    expect(robotsTxt).toContain("Disallow: /api/");
    expect(robotsTxt).toContain("Disallow: /health");
    expect(robotsTxt).not.toMatch(/^Sitemap:/m);
  });

  it("nginx: no-store HTML/API/health, immutable hashed assets, X-Robots-Tag on API", () => {
    expect(nginx).toContain("location /api/");
    expect(nginx).toContain("location = /health");
    expect(nginx).toContain("location = /index.html");
    expect(nginx.match(/Cache-Control "no-store"/g)?.length).toBeGreaterThanOrEqual(3);
    expect(nginx).toContain("location /assets/");
    expect(nginx).toContain('Cache-Control "public, max-age=31536000, immutable"');
    expect(nginx.match(/X-Robots-Tag "noindex, nofollow, noarchive"/g)?.length)
      .toBeGreaterThanOrEqual(2);
  });

  it("App wires every funnel step and no support/lookup events", () => {
    for (const event of [
      "search_completed", "offer_selected", "quote_created",
    ]) {
      expect(app).toContain(`event: "${event}"`);
    }
    expect(app).toContain("markHoldSubmitted()");
    expect(app).toContain("observeOrderStatus(");
    expect(app).toContain("observePaymentStatus(");
    expect(app).toContain("applyRobotsMeta(window.location.hash)");
    // QA #131: switching the hash to another order must remount
    // OrderScreen, or the previous order's observed status pairs with
    // the new order's HELD/PAID/TICKETED as a false funnel transition.
    expect(app).toMatch(/<OrderScreen[^>]*key=\{orderId\}/);
    // The support console is a separate chunk and emits nothing.
    const support = readFileSync(new URL("../src/SupportScreen.tsx", import.meta.url), "utf8");
    expect(support).not.toContain("funnelAnalytics");
    expect(support).not.toContain("analytics");
  });

  it("sender is first-party, credential-free, no third-party vendor", () => {
    expect(analyticsSrc).toContain('fetch("/api/v1/analytics/events"');
    expect(analyticsSrc).toContain('credentials: "omit"');
    expect(analyticsSrc).not.toMatch(/google-analytics|gtag|mixpanel|segment|amplitude/i);
    expect(analyticsSrc).not.toContain("localStorage.");
    expect(analyticsSrc).not.toContain("document.cookie");
  });
});
