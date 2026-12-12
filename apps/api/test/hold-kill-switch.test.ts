/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-073 (#74) UAT stop drill regression: featureFlags.hold=false
 * must stop NEW orders/holds at the API, not only hide the FE button
 * (docs/release-rollback.md). Search/quote/reads and idempotent
 * replays of existing orders keep working; restoring hold=true
 * reopens sales with the same idempotency keys that were refused.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { DEFAULT_SYSTEM_CONFIG, type SystemConfig } from "@ota/contracts";
import { createApp } from "../src/app.js";
import { holdSalesOpen, InMemoryStore } from "../src/store.js";

const servers: Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

const configWithHold = (hold: boolean): SystemConfig => ({
  ...DEFAULT_SYSTEM_CONFIG,
  featureFlags: { hold, payment: false, ticketing: false },
});

describe("hold kill-switch at the API (OTA-073)", () => {
  it("holdSalesOpen is fail-closed: only explicit true opens sales", () => {
    expect(holdSalesOpen(configWithHold(true))).toBe(true);
    expect(holdSalesOpen(configWithHold(false))).toBe(false);
    expect(holdSalesOpen({
      ...DEFAULT_SYSTEM_CONFIG,
      featureFlags: undefined as any,
    })).toBe(false);
  });

  it("hold=false: new order/book 503 HOLD_NOT_ACCEPTING, replay + reads OK, restore reopens", async () => {
    // Mutable holder so the test can flip the stored config the way
    // an operator edits the SystemConfig row.
    const store = new InMemoryStore(configWithHold(true));
    const server = createApp(store).listen(0);
    servers.push(server);
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("no address");
    }
    const base = `http://127.0.0.1:${address.port}`;
    const sessionRes = await fetch(`${base}/api/v1/session`);
    const cookie = (sessionRes.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await sessionRes.json();
    const call = async (
      method: string, path: string, body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie,
          ...(method === "POST"
            ? { "x-csrf-token": session.csrfToken } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    const future = new Date(Date.now() + 14 * 864e5)
      .toISOString().slice(0, 10);
    const quote = async () => {
      const s = await call("POST", "/api/v1/flight-searches", {
        origin: "HAN", destination: "SGN", departureDate: future,
        passengers: { adults: 1, children: 0, infants: 0 },
        scenario: "success",
      });
      expect(s.status).toBe(202);
      const det = await call("GET", `/api/v1/flight-searches/${s.body.searchId}`);
      const offer = det.body.offers[0];
      const q = await call("POST", "/api/v1/flight-quotes", {
        searchId: s.body.searchId, offerId: offer.offerId,
        packageId: offer.farePackages[0].packageId,
      });
      expect(q.status).toBe(201);
      return q.body.quoteId as string;
    };
    const orderBody = (quoteId: string) => ({
      quoteId,
      passengers: [{
        type: "ADT", firstName: "Van A", lastName: "Nguyen",
        dateOfBirth: "1990-01-01",
      }],
      contact: {
        name: "Nguyen Van A", email: "a@example.com", phone: "0901234567",
      },
      acceptedTerms: true,
    });
    const setHold = (hold: boolean) => {
      (store as any).systemConfig = configWithHold(hold);
    };

    // Existing DRAFT order created before the stop.
    const draftQuote = await quote();
    const draft = await call("POST", "/api/v1/orders",
      orderBody(draftQuote), { "Idempotency-Key": "ota073-draft" });
    expect(draft.status).toBe(201);

    setHold(false);
    const cfg = await call("GET", "/api/v1/system-config");
    expect(cfg.body.featureFlags.hold).toBe(false);

    // Search/quote still work; a NEW order is refused at the API.
    const newQuote = await quote();
    const refused = await call("POST", "/api/v1/orders",
      orderBody(newQuote), { "Idempotency-Key": "ota073-new" });
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe("HOLD_NOT_ACCEPTING");
    expect(refused.body.retryable).toBe(true);

    // Booking the pre-existing DRAFT is a new hold: refused, no command.
    const commandsBefore = store.commandCount();
    const refusedBook = await call(
      "POST", `/api/v1/orders/${draft.body.orderId}/book`, {},
      { "Idempotency-Key": "ota073-book" });
    expect(refusedBook.status).toBe(503);
    expect(refusedBook.body.code).toBe("HOLD_NOT_ACCEPTING");
    expect(store.commandCount()).toBe(commandsBefore);

    // Idempotent replay of the existing order + reads still work.
    const replay = await call("POST", "/api/v1/orders",
      orderBody(draftQuote), { "Idempotency-Key": "ota073-draft" });
    expect(replay.status).toBe(201);
    expect(replay.body.orderId).toBe(draft.body.orderId);
    const view = await call("GET", `/api/v1/orders/${draft.body.orderId}`);
    expect(view.status).toBe(200);

    // Restore: the same refused keys now succeed, exactly one command.
    setHold(true);
    const created = await call("POST", "/api/v1/orders",
      orderBody(newQuote), { "Idempotency-Key": "ota073-new" });
    expect(created.status).toBe(201);
    const booked = await call(
      "POST", `/api/v1/orders/${draft.body.orderId}/book`, {},
      { "Idempotency-Key": "ota073-book" });
    expect(booked.status).toBe(202);
    expect(store.commandCount()).toBe(commandsBefore + 1);
  });
});
