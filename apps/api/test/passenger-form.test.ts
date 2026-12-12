/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-033 (TC-13/TC-14): the server re-checks the passenger form —
 * age band at the selected leg's departure date and the infant ->
 * adult link — and persists associatedAdultIndex on the order.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";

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
  return {
    call: async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", cookie,
          ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    },
  };
}
const futureDate = () => new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);
const yearsAgo = (years: number, extraDays = 0) => {
  const d = new Date(Date.now() + 14 * 24 * 3600_000); // departure day
  d.setFullYear(d.getFullYear() - years);
  d.setDate(d.getDate() + extraDays);
  return d.toISOString().slice(0, 10);
};

async function quoteFor(client: Awaited<ReturnType<typeof newClient>>) {
  const created = await client.call("POST", "/api/v1/flight-searches", {
    origin: "HAN", destination: "SGN", departureDate: futureDate(),
    passengers: { adults: 2, children: 1, infants: 1 }, scenario: "success",
  });
  const search = await client.call("GET", `/api/v1/flight-searches/${created.body.searchId}`);
  const offer = search.body.offers[0];
  const quote = await client.call("POST", "/api/v1/flight-quotes", {
    searchId: created.body.searchId, offerId: offer.offerId,
    packageId: offer.farePackages[0].packageId,
  });
  expect(quote.status).toBe(201);
  return quote.body.quoteId as string;
}
const validPassengers = () => ([
  { type: "ADT", firstName: "Van A", lastName: "Nguyen", dateOfBirth: "1990-01-01" },
  { type: "ADT", firstName: "Thi B", lastName: "Tran", dateOfBirth: "1992-02-02" },
  { type: "CHD", firstName: "Van C", lastName: "Nguyen", dateOfBirth: yearsAgo(8) },
  { type: "INF", firstName: "Thi D", lastName: "Nguyen", dateOfBirth: yearsAgo(1), associatedAdultIndex: 1 },
]);
async function tryOrder(passengers: any[]) {
  const client = await newClient();
  const quoteId = await quoteFor(client);
  return client.call("POST", "/api/v1/orders", {
    quoteId, passengers,
    contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
    acceptedTerms: true,
  }, { "Idempotency-Key": `qa033-${Math.random()}` });
}

describe("OTA-033 passenger validation (TC-13/TC-14)", () => {
  it("valid linked infant is stored and returned on the order", async () => {
    const res = await tryOrder(validPassengers());
    expect(res.status).toBe(201);
    expect(res.body.passengers[3].associatedAdultIndex).toBe(1);
    expect(res.body.passengers[0].associatedAdultIndex).toBeNull();
  });
  it("age band at departure: INF turning 2 that day, CHD 12, ADT under 12 -> 400", async () => {
    const inf = validPassengers(); inf[3].dateOfBirth = yearsAgo(2);
    expect((await tryOrder(inf)).status).toBe(400);
    const chd = validPassengers(); chd[2].dateOfBirth = yearsAgo(12);
    expect((await tryOrder(chd)).status).toBe(400);
    const adt = validPassengers(); adt[0].dateOfBirth = yearsAgo(11);
    expect((await tryOrder(adt)).status).toBe(400);
    const ok = validPassengers(); ok[3].dateOfBirth = yearsAgo(2, 1); // still 1 at departure
    expect((await tryOrder(ok)).status).toBe(201);
  });
  it("infant link: missing, pointing at CHD, or non-infant carrying a link -> 400", async () => {
    const missing = validPassengers(); delete (missing[3] as any).associatedAdultIndex;
    expect((await tryOrder(missing)).status).toBe(400);
    const toChild = validPassengers(); toChild[3].associatedAdultIndex = 2;
    expect((await tryOrder(toChild)).status).toBe(400);
    const adultLink = validPassengers() as any[];
    adultLink[0].associatedAdultIndex = 1;
    expect((await tryOrder(adultLink)).status).toBe(400);
  });
});
