/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import {
  AIRLINE_CATALOG, AIRPORT_CATALOG, isValidAirlineCode, isValidAirportCode,
  searchAirlines, searchAirports,
} from "../src/catalog.js";
import { InMemoryStore } from "../src/store.js";

// OTA-015 (#16) acceptance / TC-01: HAN, "Hà Nội" and "ha noi" all find
// Nội Bài; invalid/inactive codes are rejected.
describe("airport catalog search (OTA-015)", () => {
  it.each(["HAN", "han", "Hà Nội", "ha noi", "hanoi", "Nội Bài", "noi bai"])(
    "query %s finds Nội Bài first",
    (q) => {
      const results = searchAirports(q);
      expect(results[0]?.code).toBe("HAN");
      expect(results[0]?.name).toContain("Nội Bài");
      expect(results[0]?.timezone).toBe("Asia/Ho_Chi_Minh");
      expect(results[0]?.countryCode).toBe("VN");
    },
  );

  it.each(["SGN", "sài gòn", "sai gon", "tân sơn nhất", "ho chi minh"])(
    "query %s finds Tân Sơn Nhất",
    (q) => expect(searchAirports(q)[0]?.code).toBe("SGN"),
  );

  it("empty query returns full active catalog, HAN/SGN first (demo order)", () => {
    const all = searchAirports("");
    expect(all.length).toBeGreaterThanOrEqual(20);
    expect(all[0].code).toBe("HAN");
    expect(all[1].code).toBe("SGN");
    expect(all.every((a) => a.active)).toBe(true);
  });

  it("invalid and inactive codes return no match and fail validation", () => {
    expect(searchAirports("XXX")).toEqual([]);
    expect(searchAirports("SQH")).toEqual([]); // inactive Nà Sản
    expect(searchAirports("nà sản")).toEqual([]);
    expect(isValidAirportCode("HAN")).toBe(true);
    expect(isValidAirportCode("XXX")).toBe(false);
    expect(isValidAirportCode("SQH")).toBe(false);
    expect(isValidAirportCode("han")).toBe(false); // caller uppercases first
    expect(isValidAirportCode("HANOI")).toBe(false);
    expect(isValidAirportCode("")).toBe(false);
  });

  it("catalog data is well-formed: unique IATA, VN timezone, diacritics", () => {
    const codes = AIRPORT_CATALOG.map((a) => a.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const a of AIRPORT_CATALOG) {
      expect(a.code).toMatch(/^[A-Z]{3}$/);
      expect(a.countryCode).toBe("VN");
      expect(a.timezone).toBe("Asia/Ho_Chi_Minh");
      expect(a.name.length).toBeGreaterThan(3);
      expect(a.city.length).toBeGreaterThan(1);
    }
    const airlineCodes = AIRLINE_CATALOG.map((a) => a.code);
    expect(new Set(airlineCodes).size).toBe(airlineCodes.length);
    for (const a of AIRLINE_CATALOG) expect(a.code).toMatch(/^[A-Z0-9]{2}$/);
  });
});

describe("airline catalog search (OTA-015)", () => {
  it.each([
    ["VN", "VN"], ["vietnam airlines", "VN"], ["VJ", "VJ"],
    ["vietjet", "VJ"], ["bamboo", "QH"], ["vietravel", "VU"], ["pacific", "BL"],
  ])("query %s finds %s", (q, code) => {
    expect(searchAirlines(q)[0]?.code).toBe(code);
  });

  it("empty query lists VN carriers; invalid code has no match", () => {
    expect(searchAirlines("").map((a) => a.code)).toEqual(["VN", "VJ", "QH", "VU", "BL"]);
    expect(searchAirlines("ZZ")).toEqual([]);
    expect(isValidAirlineCode("VN")).toBe(true);
    expect(isValidAirlineCode("ZZ")).toBe(false);
  });
});

describe("catalog HTTP endpoints (OTA-015)", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createApp(new InMemoryStore()).listen(0);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(() => server.close());

  it("GET /api/v1/airports?q=ha%20noi returns Nội Bài; invalid code returns []", async () => {
    const han: any[] = await (await fetch(`${base}/api/v1/airports?q=${encodeURIComponent("ha noi")}`)).json();
    expect(han[0].code).toBe("HAN");
    const bad: any[] = await (await fetch(`${base}/api/v1/airports?q=XXX`)).json();
    expect(bad).toEqual([]);
  });

  it("GET /api/v1/airlines?q=vietjet returns VJ", async () => {
    const res = await fetch(`${base}/api/v1/airlines?q=vietjet`);
    expect(res.status).toBe(200);
    const body: any[] = await res.json();
    expect(body[0]).toMatchObject({ code: "VJ", name: "Vietjet Air", active: true });
  });

  it("flight search rejects invalid/inactive airport codes, accepts HAN->SGN", async () => {
    const sessionRes = await fetch(`${base}/api/v1/session`);
    const cookie = (sessionRes.headers.get("set-cookie") ?? "").split(";")[0];
    const { csrfToken } = await sessionRes.json();
    const future = new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);
    const post = (origin: string, destination: string) =>
      fetch(`${base}/api/v1/flight-searches`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, "x-csrf-token": csrfToken },
        body: JSON.stringify({
          origin, destination, departureDate: future,
          passengers: { adults: 1, children: 0, infants: 0 },
        }),
      });
    expect((await post("XXX", "SGN")).status).toBe(400);
    expect((await post("HAN", "SQH")).status).toBe(400);
    expect((await post("HAN", "SGN")).status).toBe(202);
    expect((await post("DAD", "PQC")).status).toBe(202);
  });
});
