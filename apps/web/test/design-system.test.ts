import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";
import { normalizeSystemConfig } from "../src/logic.js";

/** OTA-009 (#10): design tokens, AA text colours, popup isolation
 *  and the mobile filter drawer ship in the source (source
 *  assertions, same style as OTA-048/OTA-069 — this suite has no
 *  browser; real-browser checks are listed in
 *  docs/design-system.md and issue #78). Contrast is computed from
 *  the hex fallbacks parsed out of styles.css, so the test fails if
 *  a token edit drops text below WCAG AA on white. */

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

/** First declaration of a custom property in :root (for
 *  --accent-text/--warning-text that is the hex fallback, declared
 *  before the color-mix line). */
function token(name: string): string {
  const m = new RegExp(`${name}:\\s*([^;]+);`).exec(css);
  if (!m) throw new Error(`token ${name} missing from styles.css`);
  return m[1].trim();
}

/** Body of the first rule for an exact selector. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`).exec(css);
  if (!m) throw new Error(`rule ${selector} missing from styles.css`);
  return m[1];
}

function relativeLuminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`expected #RRGGBB, got ${hex}`);
  const channel = (i: number) => {
    const c = parseInt(m[1].slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}
/** WCAG contrast ratio of a hex colour as text on white. */
function contrastOnWhite(hex: string): number {
  return 1.05 / (relativeLuminance(hex) + 0.05);
}

describe("OTA-009 design tokens", () => {
  it("semantic colours exist, brand colours keep the seed defaults", () => {
    for (const name of [
      "--primary", "--accent", "--accent-text", "--bg", "--surface",
      "--text", "--muted", "--border", "--success", "--warning",
      "--warning-text", "--danger", "--info",
      "--danger-bg", "--danger-border", "--warning-bg", "--warning-border",
      "--success-bg", "--success-border", "--info-bg", "--info-border",
    ]) expect(token(name)).toMatch(/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i);
    // Runtime override comes from SystemConfig; the CSS seed must
    // match the contracts seed so first paint is already branded.
    expect(token("--primary").toLowerCase())
      .toBe(DEFAULT_SYSTEM_CONFIG.primaryColor.toLowerCase());
    expect(token("--accent").toLowerCase())
      .toBe(DEFAULT_SYSTEM_CONFIG.accentColor.toLowerCase());
  });

  it("spacing is a 4px scale, radius/type/shadow/z scales exist", () => {
    expect([1, 2, 3, 4, 5, 6].map((i) => token(`--space-${i}`)))
      .toEqual(["4px", "8px", "12px", "16px", "20px", "24px"]);
    for (const name of ["--radius-sm", "--radius-md", "--radius-lg", "--radius-pill"])
      expect(token(name)).toMatch(/^\d+px$/);
    const typeScale = ["--text-xs", "--text-sm", "--text-base",
      "--text-lg", "--text-xl", "--text-2xl"].map((n) => parseInt(token(n), 10));
    expect(typeScale).toEqual([...typeScale].sort((a, b) => a - b));
    expect(token("--shadow-card")).toContain("rgb(");
    expect(token("--shadow-popover")).toContain("rgb(");
    const z = ["--z-dropdown", "--z-modal", "--z-skip"]
      .map((n) => parseInt(token(n), 10));
    expect(z[0]).toBeLessThan(z[1]);
    expect(z[1]).toBeLessThan(z[2]);
    expect(token("--touch-target")).toBe("44px");
    expect(token("--control-height")).toBe("46px");
    expect(token("--container-max")).toBe("1100px");
    expect(token("--font-sans")).toContain("system-ui");
  });

  it("text shades derive from the brand/warning colour via color-mix, hex fallback first", () => {
    for (const [name, base] of [["--accent-text", "--accent"],
      ["--warning-text", "--warning"]] as const) {
      const fallbackAt = css.indexOf(`${name}: #`);
      const mixAt = css.indexOf(`${name}: color-mix(in srgb, var(${base})`);
      expect(fallbackAt).toBeGreaterThanOrEqual(0);
      expect(mixAt).toBeGreaterThan(fallbackAt);
    }
  });

  it("accent-text mix is re-declared on .app so it follows the runtime SystemConfig accent", () => {
    // var() in a custom property resolves where it is declared: a
    // :root-only mix always uses the seed --accent, never the inline
    // override App.tsx sets on .app from SystemConfig (QA #145).
    const supportsAt = css.indexOf("@supports (color: color-mix");
    expect(supportsAt).toBeGreaterThan(css.indexOf("--accent-text: #"));
    const block = css.slice(supportsAt, css.indexOf("\n}", supportsAt));
    expect(block).toMatch(
      /\.app \{\s*--accent-text: color-mix\(in srgb, var\(--accent\) 72%, black\);/);
    expect(app).toContain('className="app" style={styleVars}');
  });

  it("core components consume tokens instead of hard-coded values", () => {
    const expectations: [string, string[]][] = [
      [".card", ["var(--surface)", "var(--radius-lg)", "var(--space-5)", "var(--shadow-card)"]],
      [".btn", ["var(--control-height)", "var(--radius-sm)"]],
      [".chip", ["var(--touch-target)", "var(--radius-pill)", "var(--text-sm)"]],
      ["input, select", ["var(--control-height)", "var(--radius-sm)", "var(--surface)"]],
      ["textarea", ["var(--control-height)", "var(--radius-sm)", "var(--surface)"]],
      [".dropdown", ["var(--z-dropdown)", "var(--radius-md)", "var(--shadow-popover)"]],
      [".modal", ["var(--z-modal)", "var(--radius-lg)", "var(--space-6)"]],
      [".alert", ["var(--radius-sm)", "var(--space-3)"]],
      [".alert.error", ["var(--danger-bg)", "var(--danger)", "var(--danger-border)"]],
      [".alert.warn", ["var(--warning-bg)", "var(--warning-text)", "var(--warning-border)"]],
      [".package-price strong", ["var(--accent-text)", "tabular-nums"]],
      [".summary-card .total-line strong", ["var(--accent-text)", "var(--text-2xl)", "tabular-nums"]],
      [".price-change strong", ["var(--accent-text)", "var(--text-2xl)", "tabular-nums"]],
      [".compare-table td strong", ["var(--accent-text)", "tabular-nums"]],
      [".badge", ["var(--radius-pill)", "var(--text-xs)"]],
      [".badge.warn", ["var(--warning-bg)", "var(--warning-text)"]],
      ["fieldset", ["var(--radius-md)", "var(--space-4)"]],
      [".container", ["var(--container-max)"]],
    ];
    for (const [selector, needles] of expectations)
      for (const needle of needles)
        expect(rule(selector), `${selector} should use ${needle}`).toContain(needle);
  });
});

describe("OTA-009 WCAG AA text contrast (seed colours, on white)", () => {
  it.each(["--accent-text", "--warning-text", "--primary", "--muted"])(
    "%s is at least 4.5:1", (name) => {
      expect(contrastOnWhite(token(name))).toBeGreaterThanOrEqual(4.5);
    });

  it("raw accent/warning stay non-text only (they fail AA as text)", () => {
    // Documents why the *-text shades exist: with the seed colours
    // the raw values cannot be used for price/warning text.
    expect(contrastOnWhite(token("--accent"))).toBeLessThan(4.5);
    expect(contrastOnWhite(token("--warning"))).toBeLessThan(4.5);
    // (border-color with the raw accent is fine — non-text.)
    expect(css).not.toMatch(/(?:^|[\s{;])color: var\(--accent\)/);
    expect(css).not.toMatch(/(?:^|[\s{;])color: var\(--warning\)/);
  });
});

describe("OTA-009 popup isolation", () => {
  it("form controls inherit the page font globally", () => {
    expect(css).toContain("button, input, select, textarea { font: inherit; }");
  });

  it("modal and dropdown re-declare font, colour, surface and z-index from tokens", () => {
    for (const [selector, z] of [[".modal", "var(--z-modal)"],
      [".dropdown", "var(--z-dropdown)"]] as const) {
      const body = rule(selector);
      expect(body).toContain("font-family: var(--font-sans)");
      expect(body).toContain("color: var(--text)");
      expect(body).toContain("background: var(--surface)");
      expect(body).toContain(`z-index: ${z}`);
    }
    expect(rule(".modal-backdrop")).toContain("z-index: var(--z-modal)");
    expect(rule(".skip-link")).toContain("z-index: var(--z-skip)");
  });
});

describe("OTA-009 mobile filter drawer", () => {
  it("toggle is wired with aria-expanded/aria-controls and an active count", () => {
    expect(app).toContain("filter-toggle");
    expect(app).toContain("aria-expanded={filtersOpen}");
    expect(app).toContain('aria-controls="results-filters"');
    expect(app).toContain('id="results-filters"');
    expect(app).toContain('"card filters open"');
    expect(app).toContain("activeFilterCount");
    expect(app).toContain("đang bật");
  });

  it("Esc inside the panel closes it and returns focus to the toggle", () => {
    expect(app).toContain('e.key === "Escape" && filtersOpen');
    expect(app).toContain("filterToggleRef.current?.focus()");
  });

  it("CSS: hidden until open at <=767px, always visible on desktop", () => {
    expect(rule(".filter-toggle")).toContain("display: none");
    const mobileAt = css.indexOf("@media (max-width: 767px)");
    expect(mobileAt).toBeGreaterThanOrEqual(0);
    const mobile = css.slice(mobileAt, mobileAt + 420);
    expect(mobile).toContain(".filter-toggle {");
    expect(mobile).toContain("display: block");
    expect(mobile).toContain(".filters { display: none; }");
    expect(mobile).toContain(".filters.open { display: flex; }");
    const desktopAt = css.indexOf("@media (min-width: 768px) {\n  .filters");
    expect(desktopAt).toBeGreaterThan(mobileAt);
    const desktop = css.slice(desktopAt, desktopAt + 160);
    expect(desktop).toContain(".filters { display: flex; }");
    expect(desktop).toContain(".filter-toggle { display: none; }");
  });
});

describe("OTA-009 brand colour validation (hexColor via normalizeSystemConfig)", () => {
  it("accepts #RGB and #RRGGBB, trims whitespace", () => {
    const config = normalizeSystemConfig({
      primaryColor: "#abc", accentColor: " #A1B2C3 ",
    });
    expect(config.primaryColor).toBe("#abc");
    expect(config.accentColor).toBe("#A1B2C3");
  });

  it.each(["#1234", "#12345", "#1234567", "#12345678",
    "123456", "red", "#gggggg", "", 42, null])(
    "rejects %s to the seed fallback for both brand colours", (value) => {
      const config = normalizeSystemConfig({
        primaryColor: value, accentColor: value,
      });
      expect(config.primaryColor).toBe(DEFAULT_SYSTEM_CONFIG.primaryColor);
      expect(config.accentColor).toBe(DEFAULT_SYSTEM_CONFIG.accentColor);
    });
});

describe("#166 search-screen direct-only label", () => {
  it("spans past the 48px swap column at >=768px", () => {
    const media = css.slice(css.indexOf("@media (min-width: 768px)"));
    expect(media).toMatch(/\.direct-only \{ grid-column: 2 \/ -1; \}/);
  });
});

describe("#168 mobile polish", () => {
  it("price table fits mobile and wide tables scroll in their box", () => {
    expect(css).toMatch(/\.compare \{[^}]*overflow-x: auto;/);
    expect(css).toMatch(/\.price-table \{ min-width: 0; \}/);
    expect(app).toContain('className="compare-table price-table"');
  });
  it("date input cannot overflow its fieldset on iOS", () => {
    expect(css).toMatch(/fieldset, \.field \{ min-width: 0; \}/);
    expect(css).toMatch(/input\[type="date"\] \{[^}]*-webkit-appearance: none;/);
  });
});
