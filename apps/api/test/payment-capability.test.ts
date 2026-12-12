/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * OTA-045: payment/ticketing capability verification.
 *
 * No gateway contract/sandbox, no agency ticketing right and no PO
 * decision on automatic vs staffed collection exist yet, so the
 * collection flag must stay off — even if the stored SystemConfig is
 * flipped on by mistake — and no payment/ticketing endpoint may exist.
 */
import { afterAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { DEFAULT_SYSTEM_CONFIG, type SystemConfig } from "@ota/contracts";
import { createApp } from "../src/app.js";
import {
  applyPaymentCapabilityGuard,
  paymentCapabilityFromEnv,
} from "../src/payment-capability.js";
import { InMemoryStore } from "../src/store.js";

const flagsOn: SystemConfig = {
  ...DEFAULT_SYSTEM_CONFIG,
  featureFlags: { hold: true, payment: true, ticketing: true },
};

describe("paymentCapabilityFromEnv (OTA-045)", () => {
  it("is disabled by default and for any unverified value", () => {
    for (const env of [{}, { PAYMENT_TICKETING_CAPABILITY: "" },
      { PAYMENT_TICKETING_CAPABILITY: "fake" },
      { PAYMENT_TICKETING_CAPABILITY: "true" }]) {
      const cap = paymentCapabilityFromEnv(env);
      expect(cap.mode).toBe("disabled");
      expect(cap.paymentEnabled).toBe(false);
      expect(cap.ticketingEnabled).toBe(false);
      expect(cap.reasons.length).toBeGreaterThan(0);
    }
  });

  it("is verified only on the explicit operator marker", () => {
    const cap = paymentCapabilityFromEnv({
      PAYMENT_TICKETING_CAPABILITY: "verified",
    });
    expect(cap).toMatchObject({
      mode: "verified", paymentEnabled: true, ticketingEnabled: true,
    });
  });
});

describe("applyPaymentCapabilityGuard (OTA-045)", () => {
  it("forces payment/ticketing off when unverified, keeps hold + brand", () => {
    const guarded = applyPaymentCapabilityGuard(
      flagsOn, paymentCapabilityFromEnv({}));
    expect(guarded.featureFlags).toEqual({
      hold: true, payment: false, ticketing: false,
    });
    expect(guarded.brandName).toBe(flagsOn.brandName);
    // Stored config is not mutated.
    expect(flagsOn.featureFlags.payment).toBe(true);
  });

  it("passes the config through once verified", () => {
    const cap = paymentCapabilityFromEnv({
      PAYMENT_TICKETING_CAPABILITY: "verified",
    });
    expect(applyPaymentCapabilityGuard(flagsOn, cap)).toBe(flagsOn);
  });
});

describe("HTTP surface while unverified (OTA-045)", () => {
  const servers: Server[] = [];
  afterAll(() => servers.forEach((s) => s.close()));

  async function start(store: InMemoryStore, options?: Parameters<typeof createApp>[2]) {
    const server = createApp(store, undefined, options).listen(0);
    servers.push(server);
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    const base = `http://127.0.0.1:${address.port}`;
    const sessionRes = await fetch(`${base}/api/v1/session`);
    const cookie = (sessionRes.headers.get("set-cookie") ?? "").split(";")[0];
    const session = await sessionRes.json();
    const call = async (method: string, path: string) => {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          "content-type": "application/json", cookie,
          ...(method === "POST" ? { "x-csrf-token": session.csrfToken } : {}),
        },
        body: method === "POST" ? JSON.stringify({}) : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => null) as any };
    };
    return { base, call };
  }

  it("system-config never advertises payment/ticketing, even if DB flags are on", async () => {
    const { call } = await start(new InMemoryStore(flagsOn));
    const cfg = await call("GET", "/api/v1/system-config");
    expect(cfg.status).toBe(200);
    expect(cfg.body.featureFlags).toEqual({
      hold: true, payment: false, ticketing: false,
    });
  });

  it("advertises the flags only when the capability is verified", async () => {
    const { call } = await start(new InMemoryStore(flagsOn), {
      paymentCapability: paymentCapabilityFromEnv({
        PAYMENT_TICKETING_CAPABILITY: "verified",
      }),
    });
    const cfg = await call("GET", "/api/v1/system-config");
    expect(cfg.body.featureFlags).toEqual({
      hold: true, payment: true, ticketing: true,
    });
  });

  it("has no payment, IPN or ticketing endpoint to call", async () => {
    const { call } = await start(new InMemoryStore(flagsOn));
    const orderId = "00000000-0000-4000-8000-000000000045";
    for (const path of [
      `/api/v1/orders/${orderId}/payments`,
      `/api/v1/orders/${orderId}/pay`,
      `/api/v1/orders/${orderId}/ticket`,
      `/api/v1/orders/${orderId}/ticketing`,
      "/api/v1/payments/ipn",
      "/api/v1/payment/ipn",
    ]) {
      const res = await call("POST", path);
      expect(res.status, path).toBe(404);
      expect(res.body.code).toBe("NOT_FOUND");
    }
  });
});
