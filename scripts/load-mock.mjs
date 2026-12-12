#!/usr/bin/env node
/**
 * OTA-067 (#68) — mock load measurement (TC-41, mock phase only).
 *
 * Spawns the API with the fake provider + in-memory store (no
 * DATABASE_URL, no real provider/BGT/Airdata, no real booking or
 * payment) and measures:
 *   1. quota: SEARCH_RATE_LIMIT_PER_MIN=5 -> exactly 5 searches pass,
 *      the rest get 429 + Retry-After from the same IP;
 *   2. load: full guest flow (search -> get search -> quote -> order)
 *      at several concurrency levels, rate limiter disabled
 *      (SEARCH_RATE_LIMIT_PER_MIN=0, the documented load-test switch),
 *      reporting p50/p95/p99, throughput and error rate per endpoint;
 *   3. source-time separation: the same search load with
 *      FAKE_PROVIDER_LATENCY_MS=200 vs 0 — the p95 delta is the
 *      artificial provider time, the remainder is application time.
 *
 * Usage: node scripts/load-mock.mjs
 * Env: LOAD_LEVELS (default "1,10,25,50"), LOAD_FLOWS (default 100
 *      flows per level), LOAD_SOURCE_LATENCY_MS (default 200).
 * Exit: 0 = no request errors and quota check passed, 1 otherwise.
 * Results are local-machine numbers, NOT staging/production capacity.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// QA #135: invalid load env must fail fast — previously LOAD_LEVELS=abc
// silently produced zero levels, LOAD_FLOWS=xyz zero flows and
// LOAD_SOURCE_LATENCY_MS=xyz a NaN latency, yet the script exited 0
// claiming "OK". A measurement that measured nothing is not a pass.
function invalidEnv(name, value, expected) {
  console.error(`Invalid ${name}=${JSON.stringify(value)}: expected ${expected}`);
  process.exit(2);
}
const LEVELS = (process.env.LOAD_LEVELS ?? "1,10,25,50")
  .split(",").map((v) => Number(v.trim()));
if (LEVELS.length === 0 || LEVELS.some((v) => !Number.isInteger(v) || v <= 0)) {
  invalidEnv("LOAD_LEVELS", process.env.LOAD_LEVELS, "comma-separated positive integers");
}
const FLOWS = Number(process.env.LOAD_FLOWS ?? 100);
if (!Number.isInteger(FLOWS) || FLOWS <= 0) {
  invalidEnv("LOAD_FLOWS", process.env.LOAD_FLOWS, "a positive integer");
}
const SOURCE_LATENCY_MS = Number(process.env.LOAD_SOURCE_LATENCY_MS ?? 200);
if (!Number.isInteger(SOURCE_LATENCY_MS) || SOURCE_LATENCY_MS < 0 || SOURCE_LATENCY_MS > 10_000) {
  invalidEnv("LOAD_SOURCE_LATENCY_MS", process.env.LOAD_SOURCE_LATENCY_MS, "an integer 0..10000");
}
const DEPARTURE = new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

function percentile(samples, p) {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}
const round1 = (v) => Math.round(v * 10) / 10;

async function startApi(extraEnv) {
  const port = 3100 + Math.floor(Math.random() * 800);
  const env = { ...process.env, API_PORT: String(port), PROVIDER_MODE: "fake", ...extraEnv };
  delete env.DATABASE_URL;
  delete env.MONGO_URL;
  const child = spawn(
    join(ROOT, "apps/api/node_modules/.bin/tsx"),
    [join(ROOT, "apps/api/src/index.ts")],
    { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(`API did not start on ${base}\n${log}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { base, stop: () => child.kill("SIGTERM") };
}

async function newClient(base) {
  const res = await fetch(`${base}/api/v1/session`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await res.json();
  return {
    async call(method, path, body, headers = {}) {
      const started = performance.now();
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie,
          ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await r.json().catch(() => null);
      return { status: r.status, body: json, headers: r.headers, ms: performance.now() - started };
    },
  };
}

const SEARCH_BODY = {
  origin: "HAN", destination: "SGN", departureDate: DEPARTURE,
  passengers: { adults: 1, children: 0, infants: 0 }, scenario: "success",
};
const ORDER_PASSENGERS = [
  { type: "ADT", firstName: "Load", lastName: "Test", dateOfBirth: "1990-01-01" },
];
const ORDER_CONTACT = { name: "Load Test", email: "load@example.com", phone: "0901234567" };

/** One full guest flow; records latency per endpoint into `sink`. */
async function runFlow(client, sink) {
  const record = (name, r, okStatus) => {
    sink[name].push(r.ms);
    if (r.status !== okStatus) sink.errors.push(`${name}:${r.status}`);
    return r;
  };
  const created = record("search", await client.call("POST", "/api/v1/flight-searches", SEARCH_BODY), 202);
  if (created.status !== 202) return;
  const search = record("getSearch",
    await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`), 200);
  if (search.status !== 200) return;
  const offer = search.body.offers[0];
  const quote = record("quote", await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  }), 201);
  if (quote.status !== 201) return;
  record("order", await client.call("POST", "/api/v1/orders", {
    quoteId: quote.body.quoteId, passengers: ORDER_PASSENGERS,
    contact: ORDER_CONTACT, acceptedTerms: true,
  }, { "Idempotency-Key": randomUUID() }), 201);
}

function newSink() {
  return { search: [], getSearch: [], quote: [], order: [], health: [], systemConfig: [], errors: [] };
}

async function runLevel(base, concurrency, flows) {
  const sink = newSink();
  const clients = await Promise.all(
    Array.from({ length: concurrency }, () => newClient(base)),
  );
  let next = 0;
  const started = performance.now();
  await Promise.all(clients.map(async (client) => {
    for (;;) {
      const i = next; next += 1;
      if (i >= flows) return;
      await runFlow(client, sink);
    }
  }));
  const wallMs = performance.now() - started;
  const endpoints = {};
  for (const name of ["search", "getSearch", "quote", "order"]) {
    endpoints[name] = {
      count: sink[name].length,
      p50Ms: round1(percentile(sink[name], 50)),
      p95Ms: round1(percentile(sink[name], 95)),
      p99Ms: round1(percentile(sink[name], 99)),
    };
  }
  return {
    concurrency, flows, wallMs: round1(wallMs),
    flowsPerSec: round1((flows / wallMs) * 1000),
    errors: sink.errors.length, errorSample: sink.errors.slice(0, 5), endpoints,
  };
}

async function runSearchOnly(base, concurrency, count) {
  const samples = [];
  let errors = 0;
  const clients = await Promise.all(
    Array.from({ length: concurrency }, () => newClient(base)),
  );
  let next = 0;
  await Promise.all(clients.map(async (client) => {
    for (;;) {
      const i = next; next += 1;
      if (i >= count) return;
      const r = await client.call("POST", "/api/v1/flight-searches", SEARCH_BODY);
      samples.push(r.ms);
      if (r.status !== 202) errors += 1;
    }
  }));
  return {
    concurrency, count, errors,
    p50Ms: round1(percentile(samples, 50)),
    p95Ms: round1(percentile(samples, 95)),
    p99Ms: round1(percentile(samples, 99)),
  };
}

async function main() {
  const report = { departureDate: DEPARTURE, levels: [], quota: null, source: null };

  // 1) Quota: hard 429 exactly past the configured per-IP limit.
  {
    const api = await startApi({ SEARCH_RATE_LIMIT_PER_MIN: "5", FAKE_PROVIDER_LATENCY_MS: "0" });
    try {
      const client = await newClient(api.base);
      const statuses = [];
      let retryAfter = null;
      for (let i = 0; i < 8; i += 1) {
        const r = await client.call("POST", "/api/v1/flight-searches", SEARCH_BODY);
        statuses.push(r.status);
        if (r.status === 429) retryAfter = r.headers.get("retry-after");
      }
      report.quota = {
        limitPerMin: 5, sent: 8, statuses, retryAfterSeconds: retryAfter,
        pass: statuses.filter((s) => s === 202).length === 5
          && statuses.filter((s) => s === 429).length === 3 && retryAfter !== null,
      };
    } finally { api.stop(); }
  }

  // 2) Load levels, source latency 0; plus cheap GET endpoints.
  {
    const api = await startApi({ SEARCH_RATE_LIMIT_PER_MIN: "0", FAKE_PROVIDER_LATENCY_MS: "0" });
    try {
      // Warm-up so JIT/first-touch does not pollute level 1.
      await runLevel(api.base, 5, 10);
      for (const level of LEVELS) {
        report.levels.push(await runLevel(api.base, level, FLOWS));
      }
      const gets = newSink();
      const clients = await Promise.all(Array.from({ length: 25 }, () => newClient(api.base)));
      let next = 0;
      await Promise.all(clients.map(async (client) => {
        for (;;) {
          const i = next; next += 1;
          if (i >= 200) return;
          const h = await client.call("GET", "/health");
          gets.health.push(h.ms);
          if (h.status !== 200) gets.errors.push(`health:${h.status}`);
          const c = await client.call("GET", "/api/v1/system-config");
          gets.systemConfig.push(c.ms);
          if (c.status !== 200) gets.errors.push(`systemConfig:${c.status}`);
        }
      }));
      report.gets = {
        concurrency: 25, pairs: 200, errors: gets.errors.length,
        health: { p50Ms: round1(percentile(gets.health, 50)), p95Ms: round1(percentile(gets.health, 95)), p99Ms: round1(percentile(gets.health, 99)) },
        systemConfig: { p50Ms: round1(percentile(gets.systemConfig, 50)), p95Ms: round1(percentile(gets.systemConfig, 95)), p99Ms: round1(percentile(gets.systemConfig, 99)) },
      };
      report.source = { latencyMs: SOURCE_LATENCY_MS, zero: await runSearchOnly(api.base, 10, 50) };
    } finally { api.stop(); }
  }

  // 3) Source-time separation: same search load, artificial latency on.
  {
    const api = await startApi({
      SEARCH_RATE_LIMIT_PER_MIN: "0",
      FAKE_PROVIDER_LATENCY_MS: String(SOURCE_LATENCY_MS),
    });
    try {
      report.source.withLatency = await runSearchOnly(api.base, 10, 50);
      report.source.p95DeltaMs = round1(
        report.source.withLatency.p95Ms - report.source.zero.p95Ms,
      );
    } finally { api.stop(); }
  }

  console.log(JSON.stringify(report, null, 2));
  const loadErrors = report.levels.reduce((acc, l) => acc + l.errors, 0)
    + (report.gets?.errors ?? 0) + report.source.zero.errors
    + report.source.withLatency.errors;
  if (!report.quota.pass || loadErrors > 0) {
    console.error(`FAIL quota.pass=${report.quota.pass} loadErrors=${loadErrors}`);
    process.exit(1);
  }
  console.error("OK quota exact, zero load errors");
}

main().catch((err) => { console.error(err); process.exit(1); });
