/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-003 (#4): contract guard for docs/openapi.json +
 * docs/state-dictionary.md. The spec is hand-maintained next to
 * packages/contracts, so this test pins the three together:
 *  - the spec parses, every $ref resolves, no orphan schemas;
 *  - every documented path+method is a real route registered in
 *    apps/api/src/app.ts (and the core demo flow is fully covered);
 *  - status/scenario/cabin enums in the spec match packages/contracts,
 *    and every status value is explained in the state dictionary;
 *  - malformed requests to the core endpoints answer 400
 *    VALIDATION_ERROR in the ApiError shape (acceptance: "kiểm thử
 *    request sai cấu trúc"), complementing app.test.ts;
 *  - a well-formed search -> quote -> accept -> order -> book -> get
 *    flow returns every field the spec marks required.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { InMemoryStore } from "../src/store.js";

const repoFile = (rel: string) =>
  readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");

const spec = JSON.parse(repoFile("docs/openapi.json"));
const contractsSource = repoFile("packages/contracts/src/index.ts");
const appSource = repoFile("apps/api/src/app.ts");
const domainSource = repoFile("apps/api/src/domain.ts");
const stateDictionary = repoFile("docs/state-dictionary.md");

const CORE_OPERATIONS: [string, string][] = [
  ["get", "/api/v1/session"],
  ["get", "/api/v1/system-config"],
  ["get", "/api/v1/airports"],
  ["get", "/api/v1/airlines"],
  ["post", "/api/v1/flight-searches"],
  ["get", "/api/v1/flight-searches/{searchId}"],
  ["post", "/api/v1/flight-quotes"],
  ["post", "/api/v1/flight-quotes/{quoteId}/accept"],
  ["post", "/api/v1/orders"],
  ["post", "/api/v1/orders/{orderId}/book"],
  ["get", "/api/v1/orders/{orderId}"],
];

function specOperations(): [string, string][] {
  const ops: [string, string][] = [];
  for (const [path, item] of Object.entries<any>(spec.paths)) {
    for (const method of Object.keys(item)) ops.push([method, path]);
  }
  return ops;
}

function quotedStrings(text: string): string[] {
  return [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/** Union members of `export type Name = "A" | "B";` in contracts. */
function contractUnion(name: string): string[] {
  const match = contractsSource.match(
    new RegExp(`export type ${name} =([\\s\\S]*?);`),
  );
  if (!match) throw new Error(`contracts union ${name} not found`);
  return quotedStrings(match[1]).sort();
}

const specEnum = (schema: string): string[] =>
  [...spec.components.schemas[schema].enum].sort();

describe("openapi spec structure", () => {
  it("parses as OpenAPI 3.1 and covers exactly the core demo flow", () => {
    expect(spec.openapi).toMatch(/^3\.1\./);
    expect(specOperations().sort()).toEqual([...CORE_OPERATIONS].sort());
    for (const [method, path] of CORE_OPERATIONS) {
      const op = spec.paths[path][method];
      expect(op.operationId, `${method} ${path}`).toBeTruthy();
      const codes = Object.keys(op.responses);
      expect(codes.some((c) => c.startsWith("2")), `${method} ${path}`).toBe(true);
      if (method === "post") {
        const params = (op.parameters ?? []).map((p: any) => p.name);
        expect(params, `${method} ${path}`).toContain("x-csrf-token");
        // QA #139: malformed JSON (400) and the 100 KB body cap (413)
        // apply to every POST in app.ts, so every POST documents them.
        expect(codes, `${method} ${path}`).toContain("400");
        expect(codes, `${method} ${path}`).toContain("413");
      }
    }
    // Idempotency-Key is mandatory where the handler enforces it.
    for (const path of ["/api/v1/orders", "/api/v1/orders/{orderId}/book"]) {
      const params = spec.paths[path].post.parameters;
      const key = params.find((p: any) => p.name === "Idempotency-Key");
      expect(key?.required, path).toBe(true);
    }
  });

  it("every $ref resolves and no schema is orphaned", () => {
    const referenced = new Set<string>();
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (node === null || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (key === "$ref" && typeof value === "string") {
          const name = value.replace("#/components/schemas/", "");
          expect(spec.components.schemas[name], value).toBeTruthy();
          referenced.add(name);
        } else {
          walk(value);
        }
      }
    };
    walk(spec.paths);
    walk(spec.components.schemas);
    for (const name of Object.keys(spec.components.schemas)) {
      expect(referenced.has(name), `orphan schema ${name}`).toBe(true);
    }
  });

  it("every documented operation is a real route in app.ts", () => {
    const routes = new Set(
      [...appSource.matchAll(/app\.(get|post)\("([^"]+)"/g)].map(
        (m) => `${m[1]} ${m[2].replace(/:([A-Za-z]+)/g, "{$1}")}`,
      ),
    );
    for (const [method, path] of specOperations()) {
      expect(routes.has(`${method} ${path}`), `${method} ${path}`).toBe(true);
    }
  });

  it("enums match packages/contracts and the state dictionary explains them", () => {
    expect(specEnum("OrderStatus")).toEqual(contractUnion("OrderStatus"));
    expect(specEnum("OrderLegStatus")).toEqual(contractUnion("OrderLegStatus"));
    expect(specEnum("Scenario")).toEqual(contractUnion("Scenario"));
    expect(specEnum("CabinClass")).toEqual(contractUnion("CabinClass"));
    expect(specEnum("PassengerType")).toEqual(contractUnion("PassengerType"));
    expect(specEnum("PaymentTransactionStatus")).toEqual(
      contractUnion("PaymentTransactionStatus"),
    );
    expect(
      [...spec.components.schemas.OrderConfirmationSummary.properties.stage.enum].sort(),
    ).toEqual(contractUnion("OrderConfirmationStage"));
    const ticketing = contractsSource.match(/ticketingStatus: ([^;]+);/);
    expect(
      [...spec.components.schemas.OrderConfirmationSummary.properties.ticketingStatus.enum].sort(),
    ).toEqual(quotedStrings(ticketing?.[1] ?? "").sort());
    // Inline unions in contracts interfaces.
    expect(contractsSource).toContain('status: "ACTIVE" | "PRICE_CHANGED"');
    expect(
      [...spec.components.schemas.FlightQuote.properties.status.enum].sort(),
    ).toEqual(["ACTIVE", "PRICE_CHANGED"]);
    expect(contractsSource).toContain('status: "COMPLETED"');
    expect(spec.components.schemas.FlightSearch.properties.status.enum).toEqual(["COMPLETED"]);
    // Every status value is documented for FE/BE in the dictionary.
    for (const value of [
      ...contractUnion("OrderStatus"),
      ...contractUnion("OrderLegStatus"),
      ...contractUnion("OrderConfirmationStage"),
      "COMPLETED", "ACTIVE", "PRICE_CHANGED",
    ]) {
      expect(stateDictionary, value).toContain(`\`${value}\``);
    }
    // actions[] values come from orderPresentation in domain.ts.
    const actions = new Set(
      [...domainSource.matchAll(/actions: \[([^\]]*)\]/g)].flatMap((m) =>
        quotedStrings(m[1]),
      ),
    );
    expect([...actions].sort()).toEqual(
      ["BOOK", "CONTACT_SUPPORT", "SEARCH_AGAIN", "WAIT"],
    );
    for (const action of actions) {
      expect(stateDictionary, action).toContain(`\`${action}\``);
    }
    // QA #139: the shared TS type must carry csrfToken like the spec
    // Session schema and the real GET /session response do.
    expect(contractsSource).toMatch(
      /export interface SessionResponse \{[^}]*csrfToken: string/,
    );
    expect(spec.components.schemas.Session.required).toContain("csrfToken");
  });
});

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp(new InMemoryStore()).listen(0);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => server.close());

interface Client {
  cookie: string;
  csrfToken: string;
  call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    Promise<{ status: number; body: any }>;
}

async function newClient(): Promise<Client> {
  const res = await fetch(`${base}/api/v1/session`);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const session = await res.json();
  return {
    cookie,
    csrfToken: session.csrfToken,
    call: async (method, path, body, headers = {}) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie,
          ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
  };
}

const futureDate = () =>
  new Date(Date.now() + 14 * 24 * 3600_000).toISOString().slice(0, 10);

function expectApiError(body: any, code: string) {
  expect(Object.keys(body).sort()).toEqual(
    ["action", "code", "message", "retryable", "traceId"],
  );
  expect(body.code).toBe(code);
  expect(typeof body.message).toBe("string");
  expect(body.message.length).toBeGreaterThan(0);
  expect(typeof body.traceId).toBe("string");
  expect(typeof body.retryable).toBe("boolean");
}

function expectRequiredFields(schemaName: string, body: any) {
  for (const field of spec.components.schemas[schemaName].required) {
    expect(body, `${schemaName}.${field}`).toHaveProperty(field);
  }
}

describe("malformed requests to core endpoints (OTA-003 acceptance)", () => {
  it("rejects structurally invalid flight searches with 400 VALIDATION_ERROR", async () => {
    const client = await newClient();
    const valid = {
      origin: "HAN", destination: "SGN", departureDate: futureDate(),
      passengers: { adults: 1 },
    };
    const cases: [string, unknown][] = [
      ["body is an array", []],
      ["body is a string", "HAN-SGN"],
      ["unknown origin", { ...valid, origin: "XXX" }],
      ["origin equals destination", { ...valid, destination: "HAN" }],
      ["missing origin", { ...valid, origin: undefined }],
      ["date not YYYY-MM-DD", { ...valid, departureDate: "20/12/2026" }],
      ["date in the past", { ...valid, departureDate: "2020-01-01" }],
      ["zero adults", { ...valid, passengers: { adults: 0 } }],
      ["fractional adults", { ...valid, passengers: { adults: 1.5 } }],
      ["infants exceed adults", { ...valid, passengers: { adults: 1, infants: 2 } }],
      ["more than 9 passengers", { ...valid, passengers: { adults: 9, children: 1 } }],
      ["unknown scenario", { ...valid, scenario: "explode" }],
      ["unknown cabin class", { ...valid, cabinClass: "SUITE" }],
      // QA #139: wrong JSON types are structural errors, not coercions.
      ["adults as string", { ...valid, passengers: { adults: "1" } }],
      ["children as string", { ...valid, passengers: { adults: 1, children: "0" } }],
      ["scenario null", { ...valid, scenario: null }],
      ["directOnly as string", { ...valid, directOnly: "yes" }],
    ];
    for (const [name, body] of cases) {
      const res = await client.call("POST", "/api/v1/flight-searches", body);
      expect(res.status, name).toBe(400);
      expectApiError(res.body, "VALIDATION_ERROR");
    }
  });

  it("rejects malformed JSON and missing CSRF before handler logic", async () => {
    const client = await newClient();
    const malformed = await fetch(`${base}/api/v1/flight-searches`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: client.cookie,
        "x-csrf-token": client.csrfToken,
      },
      body: "{not json",
    });
    expect(malformed.status).toBe(400);
    expectApiError(await malformed.json(), "VALIDATION_ERROR");

    const noCsrf = await fetch(`${base}/api/v1/flight-searches`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: client.cookie },
      body: JSON.stringify({ origin: "HAN", destination: "SGN" }),
    });
    expect(noCsrf.status).toBe(403);
    expectApiError(await noCsrf.json(), "CSRF_FAILED");
  });

  it("rejects invalid quote/order/book shapes; unknown ids are 404 NOT_FOUND", async () => {
    const client = await newClient();
    for (const body of [{}, { searchId: 42, offerId: "x", packageId: "y" }, []]) {
      const res = await client.call("POST", "/api/v1/flight-quotes", body);
      expect(res.status).toBe(400);
      expectApiError(res.body, "VALIDATION_ERROR");
    }
    const ghostQuote = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: "00000000-0000-4000-8000-000000000000", offerId: "x", packageId: "y",
    });
    expect(ghostQuote.status).toBe(404);
    expectApiError(ghostQuote.body, "NOT_FOUND");

    // Missing Idempotency-Key is a structural 400 on both order writes.
    const noKeyOrder = await client.call("POST", "/api/v1/orders", { quoteId: "x" });
    expect(noKeyOrder.status).toBe(400);
    expectApiError(noKeyOrder.body, "VALIDATION_ERROR");
    const noKeyBook = await client.call(
      "POST", "/api/v1/orders/00000000-0000-4000-8000-000000000000/book", {},
    );
    expect(noKeyBook.status).toBe(400);
    expectApiError(noKeyBook.body, "VALIDATION_ERROR");

    const ghostOrder = await client.call(
      "GET", "/api/v1/orders/00000000-0000-4000-8000-000000000000",
    );
    expect(ghostOrder.status).toBe(404);
    expectApiError(ghostOrder.body, "NOT_FOUND");
    const ghostSearch = await client.call(
      "GET", "/api/v1/flight-searches/00000000-0000-4000-8000-000000000000",
    );
    expect(ghostSearch.status).toBe(404);
    expectApiError(ghostSearch.body, "NOT_FOUND");
  });
});

describe("well-formed core flow matches the spec", () => {
  it("session/config/catalog/search/quote/order/book/get return required fields", async () => {
    const client = await newClient();
    const session = await client.call("GET", "/api/v1/session");
    expect(session.status).toBe(200);
    expectRequiredFields("Session", session.body);

    const config = await client.call("GET", "/api/v1/system-config");
    expect(config.status).toBe(200);
    expectRequiredFields("SystemConfig", config.body);

    const airports = await client.call("GET", "/api/v1/airports?q=HAN");
    expect(airports.status).toBe(200);
    expect(airports.body.length).toBeGreaterThan(0);
    expectRequiredFields("Airport", airports.body[0]);
    const airlines = await client.call("GET", "/api/v1/airlines");
    expect(airlines.status).toBe(200);
    expectRequiredFields("Airline", airlines.body[0]);

    const created = await client.call("POST", "/api/v1/flight-searches", {
      origin: "HAN", destination: "SGN", departureDate: futureDate(),
      passengers: { adults: 1 },
    });
    expect(created.status).toBe(202);
    expectRequiredFields("FlightSearchCreated", created.body);

    const search = await client.call(
      "GET", `/api/v1/flight-searches/${created.body.searchId}`,
    );
    expect(search.status).toBe(200);
    expectRequiredFields("FlightSearch", search.body);
    const offer = search.body.offers[0];
    expectRequiredFields("FlightOffer", offer);
    expectRequiredFields("FlightSegment", offer.segments[0]);
    expectRequiredFields("FarePackage", offer.farePackages[0]);

    const quote = await client.call("POST", "/api/v1/flight-quotes", {
      searchId: created.body.searchId,
      offerId: offer.offerId,
      packageId: offer.farePackages[0].packageId,
    });
    expect(quote.status).toBe(201);
    expectRequiredFields("FlightQuote", quote.body);
    expect(quote.body.status).toBe("ACTIVE");

    const accepted = await client.call(
      "POST", `/api/v1/flight-quotes/${quote.body.quoteId}/accept`, {},
    );
    expect(accepted.status).toBe(200);
    expectRequiredFields("FlightQuote", accepted.body);

    const orderBody = {
      quoteId: quote.body.quoteId,
      passengers: [{
        type: "ADT", firstName: "Van A", lastName: "Nguyen",
        dateOfBirth: "1990-01-01",
      }],
      contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0901234567" },
      acceptedTerms: true,
      expectedTotalPriceVnd: quote.body.totalPriceVnd,
    };
    // Terms not accepted is a 422, not a silent order.
    const noTerms = await client.call(
      "POST", "/api/v1/orders",
      { ...orderBody, acceptedTerms: false },
      { "Idempotency-Key": "ota003-terms" },
    );
    expect(noTerms.status).toBe(422);
    expectApiError(noTerms.body, "TERMS_NOT_ACCEPTED");

    const order = await client.call(
      "POST", "/api/v1/orders", orderBody, { "Idempotency-Key": "ota003-order" },
    );
    expect(order.status).toBe(201);
    expectRequiredFields("Order", order.body);
    expectRequiredFields("OrderLeg", order.body.legs[0]);
    expectRequiredFields("OrderConfirmationSummary", order.body.confirmation);
    expect(order.body.status).toBe("DRAFT");
    expect(order.body.actions).toEqual(["BOOK"]);

    const booked = await client.call(
      "POST", `/api/v1/orders/${order.body.orderId}/book`, {},
      { "Idempotency-Key": "ota003-book" },
    );
    expect(booked.status).toBe(202);
    expect(booked.body.status).toBe("PENDING");
    expect(booked.body.actions).toEqual(["WAIT"]);

    const fetched = await client.call("GET", `/api/v1/orders/${order.body.orderId}`);
    expect(fetched.status).toBe(200);
    expectRequiredFields("Order", fetched.body);
    expect(fetched.body.orderId).toBe(order.body.orderId);
  });
});
