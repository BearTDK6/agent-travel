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
 *
 * The expected regex and SQL list are pinned verbatim, not just
 * cross-compared: cross-comparison alone is one-directional (a new
 * synonym added to all five regexes but to no SQL list would still
 * pass, because every SQL value remains regex-accepted). Pinning
 * both sides means any change to the paid set must update this
 * guard deliberately, in the same commit as the ten mirrors.
 * Sources are discovered by walking every production src tree, so
 * an eleventh mirror in a new file also fails the location pins.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";

const repoPath = (rel: string) => new URL(`../../../${rel}`, import.meta.url);

const SRC_TREES = [
  "apps/api/src",
  "apps/worker/src",
  "apps/web/src",
  "packages/contracts/src",
] as const;

function sourceFiles(): string[] {
  return SRC_TREES.flatMap((tree) =>
    readdirSync(repoPath(tree), { recursive: true, encoding: "utf8" })
      .filter((name) => /\.tsx?$/.test(name))
      .map((name) => `${tree}/${name.replaceAll("\\", "/")}`),
  ).sort();
}

const EXPECTED_REGEX = String.raw`/^(PAID|PAID[_\s-]+(IN[_\s-]+)?FULL|FULLY[_\s-]+(PAID|SETTLED)|SUCCESS|SUCCESSFUL|PAYMENT[_\s-]+(SUCCESS(FUL)?|PAID|COMPLETED|COMPLETE|DONE|SETTLED|IN[_\s-]+FULL)|COMPLETED|COMPLETE|DONE|SETTLED)$/`;

const EXPECTED_SQL_VALUES = [
  "PAID",
  "PAID_FULL",
  "PAID_IN_FULL",
  "FULLY_PAID",
  "PAYMENT_IN_FULL",
  "SUCCESS",
  "SUCCESSFUL",
  "PAYMENT_SUCCESS",
  "PAYMENT_SUCCESSFUL",
  "PAYMENT_PAID",
  "PAYMENT_COMPLETED",
  "PAYMENT_COMPLETE",
  "PAYMENT_DONE",
  "COMPLETED",
  "COMPLETE",
  "DONE",
  "SETTLED",
  "FULLY_SETTLED",
  "PAYMENT_SETTLED",
];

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

const SOURCES = sourceFiles().map((rel) => ({
  rel,
  text: readFileSync(repoPath(rel), "utf8"),
}));

const allRegexes = SOURCES.flatMap(({ rel, text }) =>
  paidRegexes(text).map((re) => ({ rel, re })),
);
const allSqlLists = SOURCES.flatMap(({ rel, text }) =>
  paidSqlLists(text).map((values) => ({ rel, values })),
);

describe("#171 paid-status mirrors stay in step", () => {
  it("finds exactly five TS regex mirrors, all the pinned regex", () => {
    expect(allRegexes.map((r) => r.rel).sort()).toEqual([
      "apps/api/src/app.ts",
      "apps/api/src/store.ts",
      "apps/web/src/logic.ts",
      "apps/worker/src/airdata.ts",
      "apps/worker/src/notify.ts",
    ]);
    for (const { rel, re } of allRegexes) {
      expect(re, rel).toBe(EXPECTED_REGEX);
    }
  });

  it("finds exactly five SQL IN-list mirrors, all the pinned list", () => {
    expect(allSqlLists.map((r) => r.rel).sort()).toEqual([
      "apps/api/src/store.ts",
      "apps/api/src/store.ts",
      "apps/worker/src/hold.ts",
      "apps/worker/src/hold.ts",
      "apps/worker/src/notify.ts",
    ]);
    for (const { rel, values } of allSqlLists) {
      expect(values, rel).toEqual(EXPECTED_SQL_VALUES);
    }
    expect(new Set(EXPECTED_SQL_VALUES).size).toBe(EXPECTED_SQL_VALUES.length);
  });

  it("SQL values are exactly what the regex accepts, nothing unpaid slips in", () => {
    const re = new RegExp(EXPECTED_REGEX.slice(1, -1));
    const values = EXPECTED_SQL_VALUES;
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
