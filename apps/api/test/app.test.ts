import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApp().listen(0);
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => server.close());

describe("api scaffold", () => {
  it("GET /health returns ok", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok" });
  });

  it("GET /api/v1/system-config returns Muse defaults", async () => {
    const res = await fetch(`${base}/api/v1/system-config`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.brandName).toBe("Muse Travel");
    expect(body.featureFlags.payment).toBe(false);
  });
});
