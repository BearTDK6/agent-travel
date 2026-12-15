import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { parseHashRoute } from "../src/logic.js";
import {
  API_TIMEOUT_MS, ApiError, api, apiErrorFromResponse, requireJsonData,
} from "../src/api.js";
import { fetchSystemConfig } from "../src/systemConfig.js";

/** OTA-008: React shell + API client conventions. Route parsing and the
 *  error convention are unit tested; boundary/retry wiring is a source
 *  assertion (this suite has no browser), same style as OTA-048/069. */

describe("parseHashRoute (OTA-008)", () => {
  it("empty hashes are the search landing (where Back lands)", () => {
    for (const h of ["", "#", "#/"]) expect(parseHashRoute(h)).toEqual({ kind: "search" });
  });

  it("known private routes parse exactly", () => {
    expect(parseHashRoute("#/tra-cuu")).toEqual({ kind: "lookup" });
    expect(parseHashRoute("#/ho-tro")).toEqual({ kind: "support" });
    expect(parseHashRoute("#/don-hang/ord-1")).toEqual({ kind: "order", orderId: "ord-1" });
    // Gateway-return hint query is tolerated, never interpreted.
    expect(parseHashRoute("#/don-hang/ord-1?payment=success"))
      .toEqual({ kind: "order", orderId: "ord-1" });
    expect(parseHashRoute("#/don-hang/a%2Fb")).toEqual({ kind: "order", orderId: "a/b" });
  });

  it("skip-link anchor is not a route", () => {
    expect(parseHashRoute("#noi-dung")).toEqual({ kind: "anchor" });
  });

  it("order route without an id parses as order with empty id (QA #191)", () => {
    // Truncated order link -> "Thiếu mã đơn" state screen, not 404.
    for (const h of ["#/don-hang", "#/don-hang/", "#/don-hang/?payment=success"]) {
      expect(parseHashRoute(h), h).toEqual({ kind: "order", orderId: "" });
    }
  });

  it("foreign or malformed hashes are unknown, never the previous screen", () => {
    for (const h of [
      "#/khong-co", "#/don-hang/a/extra", "#/don-hang/%E0%A4%A",
      "#/tra-cuu?code=123456", "#/ho-tro?token=x", "#/TRA-CUU", "#don-hang/ord-1",
    ]) {
      expect(parseHashRoute(h), h).toEqual({ kind: "unknown" });
    }
  });
});

describe("API error convention (OTA-008)", () => {
  it("non-string message/code never reach the UI", () => {
    const e = apiErrorFromResponse(500, { message: { detail: "x" }, code: 42 });
    expect(e).toBeInstanceOf(ApiError);
    expect(e.message).toContain("500");
    expect(e.code).toBeUndefined();
    expect(apiErrorFromResponse(422, { message: "  Giá đã đổi  ", code: "PRICE" }).code)
      .toBe("PRICE");
    expect(apiErrorFromResponse(404, null).message).toContain("404");
    expect(apiErrorFromResponse(400, { error: "Sai dữ liệu" }).message).toBe("Sai dữ liệu");
    expect(apiErrorFromResponse(400, { message: "   " }).message).toContain("400");
  });

  it("2xx with empty/non-JSON body is a broken response, not null", () => {
    expect(() => requireJsonData(200, null)).toThrowError(ApiError);
    expect(requireJsonData(200, { ok: true })).toEqual({ ok: true });
    expect(requireJsonData(200, [])).toEqual([]);
  });

  it("client surfaces BAD_RESPONSE instead of crashing downstream", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("<html>proxy</html>", { status: 200 });
    try {
      await expect(api.getOrder("ord-1")).rejects.toMatchObject({ code: "BAD_RESPONSE" });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("QA #144: a body that stalls after headers still times out", async () => {
    vi.useFakeTimers();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: { signal: AbortSignal }) => ({
      ok: true, status: 200,
      text: () => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("aborted"); e.name = "AbortError"; reject(e);
        });
      }),
    })) as unknown as typeof fetch;
    try {
      const assertion = expect(api.getOrder("ord-1"))
        .rejects.toMatchObject({ status: 0, code: "TIMEOUT" });
      await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS);
      await assertion;
    } finally {
      globalThis.fetch = realFetch;
      vi.useRealTimers();
    }
  });

  it("QA #144: system-config read is timeout-bounded like the API", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const hanging = ((_url: unknown, init: { signal: AbortSignal }) => {
      signal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("aborted"); e.name = "AbortError"; reject(e);
        });
      });
    }) as unknown as typeof fetch;
    try {
      const pending = fetchSystemConfig(hanging);
      await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS);
      const config = await pending;
      expect(signal?.aborted).toBe(true);
      expect(config.brandName).toBe("Muse Travel");
    } finally {
      vi.useRealTimers();
    }
  });

  it("network failure is status 0 with a retryable message", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new TypeError("down"); };
    try {
      await expect(api.getOrder("ord-1")).rejects.toMatchObject({ status: 0 });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("shell wiring (OTA-008, source assertions)", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const main = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
  const apiSrc = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");

  it("app-level boundary wraps App and shows no error detail", () => {
    expect(main).toContain("<AppErrorBoundary>");
    expect(app).toContain("class AppErrorBoundary");
    expect(app).toContain("Trang gặp sự cố hiển thị");
    expect(app).not.toContain("componentDidCatch");
  });

  it("unknown route and safe retries are wired", () => {
    expect(app).toContain('"not-found"');
    expect(app).toContain("Không tìm thấy trang");
    expect(app).toContain("Thử kết nối lại");
    expect(app).toContain("Thử tìm lại");
    expect(app).toContain("parseHashRoute(window.location.hash)");
  });

  it("every API fetch goes through the timeout wrapper", () => {
    expect(apiSrc).toContain("API_TIMEOUT_MS");
    expect(apiSrc).toContain('"TIMEOUT"');
    // Only the wrapper itself may call fetch directly.
    expect(apiSrc.match(/await fetch\(/g)).toHaveLength(1);
  });
});
