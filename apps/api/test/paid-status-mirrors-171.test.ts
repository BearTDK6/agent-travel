/**
 * #171: the provider "already paid" status set is mirrored in ten
 * places — five TS regexes (worker airdata/notify, api app/store,
 * web logic) and five SQL IN-lists (worker notify/hold x2, api
 * store x2). If one mirror is edited and another is missed, one
 * layer treats the traveller as paid while another still invites a
 * second QR payment (or the reverse). This guard reads the sources
 * (same precedent as openapi-contract.test.ts) and pins every mirror
 * to the same set, so a future paid-status slice fails here until
 * all ten move together.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const repoFile = (rel: string) =>
  readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");

const SOURCES = [
  "apps/worker/src/airdata.ts",
  "apps/worker/src/notify.ts",
  "apps/worker/src/hold.ts",
  "apps/api/src/app.ts",
  "apps/api/src/store.ts",
  "apps/web/src/logic.ts",
] as const;

/** Every anchored paid-status regex literal: /^(PAID|...)$/ */
function paidRegexes(source: string): string[] {
  return [...source.matchAll(/\/\^\(PAID\|[^/\n]*\)\$\//g)].map((m) => m[0]);
}

/** Every SQL value list that starts ('PAID', 'PAID_FULL', ...) */
function paidSqlLists(source: string): string[][] {
  return [...source.matchAll(/\('PAID', 'PAID_FULL'[^)]*\)/g)].map((m) =>
    [...m[0].matchAll(/'([A-Z_]+)'/g)].map((v) => v[1]),
  );
}

const allRegexes = SOURCES.flatMap((rel) =>
  paidRegexes(repoFile(rel)).map((re) => ({ rel, re })),
);
const allSqlLists = SOURCES.flatMap((rel) =>
  paidSqlLists(repoFile(rel)).map((values) => ({ rel, values })),
);

describe("#171 paid-status mirrors stay in step", () => {
  it("finds exactly five TS regex mirrors, all identical", () => {
    expect(allRegexes.map((r) => r.rel).sort()).toEqual([
      "apps/api/src/app.ts",
      "apps/api/src/store.ts",
      "apps/web/src/logic.ts",
      "apps/worker/src/airdata.ts",
      "apps/worker/src/notify.ts",
    ]);
    expect(new Set(allRegexes.map((r) => r.re)).size).toBe(1);
  });

  it("finds exactly five SQL IN-list mirrors, all identical", () => {
    expect(allSqlLists.map((r) => r.rel).sort()).toEqual([
      "apps/api/src/store.ts",
      "apps/api/src/store.ts",
      "apps/worker/src/hold.ts",
      "apps/worker/src/hold.ts",
      "apps/worker/src/notify.ts",
    ]);
    const [first, ...rest] = allSqlLists.map((r) => r.values);
    for (const values of rest) expect(values).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
  });

  it("SQL values are exactly what the regex accepts, nothing unpaid slips in", () => {
    const body = allRegexes[0].re.slice(1, -1);
    const re = new RegExp(body);
    const values = allSqlLists[0].values;
    for (const value of values) {
      expect(re.test(value), value).toBe(true);
      // Separator variants the TS mirrors accept must normalize to a
      // SQL value (SQL folds [\s_-]+ to '_'), never to a new meaning.
      const spaced = value.replaceAll("_", " ");
      expect(re.test(spaced), spaced).toBe(true);
      expect(values).toContain(spaced.replace(/[\s-]+/g, "_"));
    }
    for (const unpaid of [
      "UNPAID",
      "UNSETTLED",
      "SETTLEMENT_PENDING",
      "PAYMENT_SETTLEMENT_PENDING",
      "PARTIALLY_SETTLED",
      "SETTLED_PARTIAL",
      "CONFIRMING",
      "PENDING_PAYMENT",
      "CANCELED",
      "FAILED",
      "",
    ]) {
      expect(re.test(unpaid), unpaid).toBe(false);
      expect(values).not.toContain(unpaid);
    }
  });
});
