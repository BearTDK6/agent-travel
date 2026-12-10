#!/usr/bin/env node
/**
 * qa4 — kiểm tra session/bảo mật API OTA (demo S0, dữ liệu giả HAN→SGN).
 *
 * Chạy:  node scripts/qa4-api-checks.mjs
 * Env:   API_BASE      (mặc định http://localhost:3001)
 *        QA4_STRICT=1  SKIP tính là FAIL (dùng làm cổng nghiệm thu sau khi merge)
 *        QA4_RATE=1    bật probe rate-limit (burst request; mặc định tắt)
 *        QA4_POLL_MS   tổng thời gian chờ poll search/order (mặc định 20000)
 *        QA4_DEPART_DATE  ngày đi YYYY-MM-DD (mặc định: hôm nay + 14 ngày)
 *
 * Exit code: 0 = không FAIL · 1 = có FAIL · 2 = không kết nối được API.
 * Hợp đồng đối chiếu: kickoff BE OTA-002/003 (endpoint /api/v1/session,
 * /flight-searches, /flight-quotes, /orders, /orders/{id}/book; lỗi
 * {code,message,traceId,action,retryable}; 404 cho đối tượng không thuộc
 * phiên; Idempotency-Key bắt buộc cho POST /orders và /book).
 * Script chỉ dùng dữ liệu giả, không in cookie/CSRF/secret ra log.
 */
import { randomUUID } from "node:crypto";

const API_BASE = (process.env.API_BASE ?? "http://localhost:3001").replace(/\/$/, "");
const STRICT = process.env.QA4_STRICT === "1";
const POLL_MS = Number(process.env.QA4_POLL_MS ?? 20000);
const DEPART_DATE =
  process.env.QA4_DEPART_DATE ??
  new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);

let pass = 0, fail = 0, skip = 0, warn = 0;
function report(status, name, detail = "") {
  if (status === "SKIP" && STRICT) status = "FAIL";
  ({ PASS: () => pass++, FAIL: () => fail++, SKIP: () => skip++, WARN: () => warn++ })[status]();
  console.log(`[${status}] ${name}${detail ? ` — ${detail}` : ""}`);
}
const ok = (cond, name, detail) => report(cond ? "PASS" : "FAIL", name, detail);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- client có cookie jar riêng (mô phỏng 2 trình duyệt/phiên khách) ---
function makeClient(label) {
  const jar = new Map();
  return {
    label,
    csrf: null,
    cookieHeader: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
    async req(method, path, { body, headers = {}, rawBody } = {}) {
      const h = { accept: "application/json", ...headers };
      if (jar.size) h.cookie = this.cookieHeader();
      let payload;
      if (rawBody !== undefined) payload = rawBody;
      else if (body !== undefined) { h["content-type"] = "application/json"; payload = JSON.stringify(body); }
      const res = await fetch(`${API_BASE}${path}`, { method, headers: h, body: payload });
      const setCookies = res.headers.getSetCookie?.() ?? [];
      for (const sc of setCookies) {
        const [pair] = sc.split(";");
        const i = pair.indexOf("=");
        if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* giữ text */ }
      return { status: res.status, headers: res.headers, setCookies, json, text };
    },
    post(path, body, extra = {}) {
      const headers = { ...(this.csrf ? { "x-csrf-token": this.csrf } : {}), ...extra };
      return this.req("POST", path, { body, headers });
    },
  };
}

// --- quét lộ secret trong response (không quét csrfToken của /session) ---
const SECRET_KEY = /(secret|password|passwd|api[-_]?key|private[-_]?key|database[-_]?url|redis[-_]?url|mongo[-_]?url|jwt|credential|access[-_]?token|refresh[-_]?token)/i;
const SECRET_VALUE = /(postgres(ql)?:\/\/|redis:\/\/|mongodb(\+srv)?:\/\/|-----BEGIN|bearer\s+[a-z0-9._-]{16,})/i;
function findSecrets(value, path = "$", hits = []) {
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY.test(k) && v !== null && v !== "" && v !== false)
        hits.push(`${path}.${k}`);
      findSecrets(v, `${path}.${k}`, hits);
    }
  } else if (typeof value === "string" && SECRET_VALUE.test(value)) hits.push(path);
  return hits;
}
// Lỗi phải là JSON chuẩn hợp đồng, không phải trang HTML/stack mặc định của framework
const noStack = (r) =>
  !/(\n\s*at\s+\S+\s*\(|node_modules|Error:\s|<!DOCTYPE html)/i.test(r.text ?? "");
const pick = (obj, ...keys) => keys.map((k) => obj?.[k]).find((v) => v !== undefined && v !== null);
const snippet = (r) =>
  `HTTP ${r.status} ${(r.text ?? "").slice(0, 160).replace(/\s+/g, " ")
    .replace(/("(?:csrfToken|sessionId|token)"\s*:\s*")[^"]+"/gi, "$1<che>\"")}`;

async function poll(fn, done, label) {
  const deadline = Date.now() + POLL_MS;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (done(last)) return last;
    await sleep(700);
  }
  console.log(`  (poll ${label} hết ${POLL_MS}ms, trạng thái cuối: ${snippet(last)})`);
  return last;
}

async function main() {
  console.log(`qa4-api-checks → ${API_BASE} (depart ${DEPART_DATE}${STRICT ? ", STRICT" : ""})`);
  const A = makeClient("A"); // phiên chính
  const B = makeClient("B"); // phiên lạ (kiểm tra cách ly)

  // 1) Health + không lộ secret + provider giả
  let health;
  try {
    health = await A.req("GET", "/health");
  } catch (e) {
    console.error(`[FAIL] Kết nối API — không gọi được ${API_BASE}/health (${e.cause?.code ?? e.message}). API chưa chạy? Kiểm tra: docker compose ps / curl ${API_BASE}/health`);
    process.exit(2);
  }
  ok(health.status === 200, "GET /health trả 200", snippet(health));
  const mode = pick(health.json, "providerMode", "provider_mode", "mode");
  if (mode === undefined) report("WARN", "health khai báo providerMode", "không thấy trường providerMode — không chứng minh được đang chạy fake");
  else ok(String(mode).toLowerCase() === "fake", "providerMode=fake (demo không đặt vé thật)", `providerMode=${mode}`);
  ok(findSecrets(health.json).length === 0 && noStack(health), "health không chứa secret/stack trace");

  // 2) system-config công khai nhưng không chứa khóa nhạy cảm
  const cfg = await A.req("GET", "/api/v1/system-config");
  ok(cfg.status === 200, "GET /api/v1/system-config trả 200", snippet(cfg));
  const cfgSecrets = findSecrets(cfg.json);
  ok(cfgSecrets.length === 0, "system-config không chứa khóa nhạy cảm", cfgSecrets.join(", ") || "sạch");
  const flags = cfg.json?.featureFlags ?? {};
  if ("payment" in flags || "ticketing" in flags)
    ok(flags.payment !== true && flags.ticketing !== true, "featureFlags payment/ticketing đang TẮT ở demo", JSON.stringify(flags));
  else report("WARN", "featureFlags payment/ticketing", "không thấy featureFlags trong system-config");

  // 3) Giới hạn body + JSON hỏng + route lạ: lỗi sạch, không 500/stack
  const big = await A.req("POST", "/api/v1/flight-searches", {
    rawBody: JSON.stringify({ pad: "x".repeat(300_000) }),
    headers: { "content-type": "application/json" },
  });
  ok(big.status === 413 && noStack(big), "body quá lớn bị chặn 413 (lỗi JSON sạch)", snippet(big));
  const badJson = await A.req("POST", "/api/v1/flight-searches", {
    rawBody: "{khong-phai-json", headers: { "content-type": "application/json" },
  });
  ok([400, 403, 422].includes(badJson.status) && noStack(badJson), "JSON hỏng trả 4xx sạch (không 500/stack)", snippet(badJson));
  const notFound = await A.req("GET", "/api/v1/khong-ton-tai-qa4");
  ok(notFound.status === 404 && noStack(notFound), "route lạ trả 404 sạch", snippet(notFound));

  // 4) Guest session: cookie httpOnly + SameSite (+Secure khi https), CSRF token
  const sessA = await A.req("GET", "/api/v1/session");
  if (sessA.status === 404) {
    report("SKIP", "GET /api/v1/session", "404 — dev1 chưa merge API phiên; các mục flow phía dưới bỏ qua");
    return finish();
  }
  ok(sessA.status === 200, "GET /api/v1/session trả 200", snippet(sessA));
  A.csrf = pick(sessA.json, "csrfToken", "csrf_token") ?? null;
  ok(Boolean(A.csrf), "session cấp csrfToken");
  const sessFresh = await makeClient("fresh").req("GET", "/api/v1/session");
  const cookie = sessFresh.setCookies.join(" | ");
  if (!cookie) report("FAIL", "session set cookie", "không có Set-Cookie — phiên khách phải nằm ở cookie httpOnly, không để FE tự lưu token");
  else {
    ok(/httponly/i.test(cookie), "cookie phiên có HttpOnly");
    ok(/samesite=(lax|strict)/i.test(cookie), "cookie phiên có SameSite=Lax/Strict", cookie.replace(/=[^;]+/, "=<che>"));
    if (API_BASE.startsWith("https://")) ok(/;\s*secure/i.test(cookie), "cookie phiên có Secure (https)");
    else report("WARN", "cookie phiên có Secure", "đang chạy http localhost nên chấp nhận thiếu Secure; bản https/company server bắt buộc có");
    ok(/path=\//i.test(cookie), "cookie phiên Path=/");
  }
  const sessB = await B.req("GET", "/api/v1/session");
  B.csrf = pick(sessB.json, "csrfToken", "csrf_token") ?? null;
  ok(sessB.status === 200 && B.cookieHeader() !== A.cookieHeader() && B.cookieHeader() !== "",
    "phiên khách thứ hai nhận cookie khác (không dùng chung/không cố định)");

  // 5) CSRF: POST ghi không kèm token không được thành công
  // Đúng contract API: departureDate + passengers {adults,children,infants}.
  const searchBody = {
    origin: "HAN", destination: "SGN",
    departureDate: DEPART_DATE, passengers: { adults: 1, children: 0, infants: 0 },
  };
  const noCsrf = await A.req("POST", "/api/v1/flight-searches", { body: searchBody });
  if (noCsrf.status >= 200 && noCsrf.status < 300)
    report("FAIL", "POST không CSRF token bị chặn", `vẫn thành công: ${snippet(noCsrf)}`);
  else if ([401, 403].includes(noCsrf.status)) report("PASS", "POST không CSRF token bị chặn", snippet(noCsrf));
  else report("WARN", "POST không CSRF token bị chặn", `trả ${noCsrf.status} (có thể validate trước CSRF) — kiểm tra tay thứ tự middleware`);

  // 6) Validate input tìm kiếm
  const invalidSearches = [
    ["ngày đi quá khứ", { ...searchBody, departureDate: "2020-01-01" }],
    ["INF > ADT", { ...searchBody, passengers: { adults: 1, children: 0, infants: 2 } }],
    ["ADT = 0", { ...searchBody, passengers: { adults: 0, children: 0, infants: 0 } }],
    ["đi = đến (HAN→HAN)", { ...searchBody, destination: "HAN" }],
    ["mã sân bay sai định dạng", { ...searchBody, origin: "ha-noi" }],
  ];
  for (const [name, body] of invalidSearches) {
    const r = await A.post("/api/v1/flight-searches", body);
    ok([400, 422].includes(r.status), `validate search: ${name} bị từ chối 400/422`, snippet(r));
  }

  // 7) Flow chính: search → quote → order → book → GET order (đúng phiên)
  const search = await A.post("/api/v1/flight-searches", searchBody);
  if (search.status === 404) { report("SKIP", "POST /flight-searches", "404 — chưa merge"); return finish(); }
  ok([200, 201, 202].includes(search.status), "POST /flight-searches được chấp nhận", snippet(search));
  const searchId = pick(search.json, "searchId", "id");
  let offers = pick(search.json, "offers", "results") ?? [];
  if ((!offers?.length) && searchId) {
    const done = await poll(
      () => A.req("GET", `/api/v1/flight-searches/${encodeURIComponent(searchId)}`),
      (r) => (pick(r.json, "offers", "results")?.length > 0) || ["COMPLETE", "FAILED"].includes(pick(r.json, "status")),
      "search",
    );
    offers = pick(done.json, "offers", "results") ?? [];
    ok(done.status === 200, "GET /flight-searches/{id} đúng phiên trả 200", snippet(done));
    const searchWrong = await B.req("GET", `/api/v1/flight-searches/${encodeURIComponent(searchId)}`);
    ok(searchWrong.status === 404, "GET search bằng phiên khác trả 404 (không lộ tồn tại)", snippet(searchWrong));
  }
  if (!offers?.length) { report("FAIL", "search HAN→SGN có offer giả", "offers rỗng"); return finish(); }
  report("PASS", "search HAN→SGN có offer giả", `${offers.length} offer`);
  ok(findSecrets(offers).length === 0, "offers không chứa secret");

  const offerId = pick(offers[0], "offerId", "id");
  const packageId = pick(offers[0]?.farePackages?.[0], "packageId", "id");
  const quote = await A.post("/api/v1/flight-quotes", { searchId, offerId, packageId });
  ok([200, 201].includes(quote.status), "POST /flight-quotes tạo quote", snippet(quote));
  const quoteId = pick(quote.json, "quoteId", "id");
  const total = pick(quote.json, "totalPriceVnd", "total", "totalAmount") ?? pick(quote.json?.price, "total");
  const expiresAt = pick(quote.json, "expiresAt", "expires_at");
  ok(Boolean(quoteId) && Number.isInteger(total) && total > 0, "quote có quoteId + tổng VND nguyên dương", `total=${total}`);
  ok(Boolean(expiresAt) && new Date(expiresAt) > new Date(), "quote có expiresAt trong tương lai", String(expiresAt));
  if (!quoteId) return finish();

  // 8) Quote của phiên A không dùng được ở phiên B
  const passenger = { type: "ADT", firstName: "QA4", lastName: "DEMO", dateOfBirth: "1990-01-01", gender: "M" };
  const contact = { name: "QA4 Demo", email: "qa4.demo@example.com", phone: "0900000000" };
  const orderBody = { quoteId, acceptedTerms: true, passengers: [passenger], contact };
  const quoteWrong = await B.post("/api/v1/orders", orderBody, { "idempotency-key": randomUUID() });
  if (quoteWrong.status === 404) report("PASS", "tạo đơn bằng quote của phiên khác trả 404", snippet(quoteWrong));
  else if ([401, 403, 410, 422].includes(quoteWrong.status))
    report("WARN", "tạo đơn bằng quote của phiên khác bị chặn", `${snippet(quoteWrong)} — hợp đồng kỳ vọng 404 để không lộ tồn tại`);
  else { report("FAIL", "tạo đơn bằng quote của phiên khác bị chặn", snippet(quoteWrong)); return finish(); }

  // 9) Validate liên hệ + chống sửa giá (attempt bị từ chối không được ăn mất quote).
  // Giá do BE quyết: acceptedTotal không thuộc contract — gửi 1 VND phải bị
  // từ chối HOẶC bị bỏ qua (tổng đơn vẫn = tổng quote), không bao giờ thành 1.
  let orderId = null;
  const badContact = await A.post("/api/v1/orders",
    { ...orderBody, contact: { name: "QA4", email: "khong-phai-email", phone: "abc" } },
    { "idempotency-key": randomUUID() });
  orderId = pick(badContact.json, "orderId", "id");
  if ([200, 201].includes(badContact.status)) report("FAIL", "email/phone sai định dạng bị từ chối", snippet(badContact));
  else ok([400, 422].includes(badContact.status), "email/phone sai định dạng bị từ chối", snippet(badContact));

  if (!orderId) {
    const tamper = await A.post("/api/v1/orders", { ...orderBody, acceptedTotal: 1 }, { "idempotency-key": randomUUID() });
    orderId = pick(tamper.json, "orderId", "id");
    if ([200, 201].includes(tamper.status)) {
      const tamperTotal = pick(tamper.json, "totalPriceVnd", "total");
      ok(tamperTotal === total, "acceptedTotal bị sửa (1 VND) bị bỏ qua, tổng đơn = tổng quote",
        `total đơn=${tamperTotal} total quote=${total}`);
    } else ok([400, 409, 422].includes(tamper.status), "acceptedTotal bị sửa (1 VND) bị từ chối", snippet(tamper));
  }

  if (!orderId) {
    const order = await A.post("/api/v1/orders", orderBody, { "idempotency-key": randomUUID() });
    ok([200, 201].includes(order.status), "POST /orders tạo đơn nháp", snippet(order));
    orderId = pick(order.json, "orderId", "id");
    ok(findSecrets(order.json).length === 0, "response đơn không chứa secret");
  }
  if (!orderId) { report("FAIL", "lấy được orderId để book", "không có orderId"); return finish(); }

  // 10) Cách ly đơn theo phiên + id không tồn tại cũng 404 như nhau
  const own = await A.req("GET", `/api/v1/orders/${encodeURIComponent(orderId)}`);
  ok(own.status === 200, "GET order đúng phiên trả 200", snippet(own));
  const wrong = await B.req("GET", `/api/v1/orders/${encodeURIComponent(orderId)}`);
  ok(wrong.status === 404, "GET order bằng phiên khác trả 404", snippet(wrong));
  const anon = await makeClient("anon").req("GET", `/api/v1/orders/${encodeURIComponent(orderId)}`);
  ok([401, 403, 404].includes(anon.status), "GET order không cookie bị chặn", snippet(anon));
  const ghost = await A.req("GET", `/api/v1/orders/${randomUUID()}`);
  ok(ghost.status === 404, "GET order id không tồn tại trả 404 (giống sai phiên)", snippet(ghost));

  // 11) Book + idempotency: trùng key không tạo lệnh/hold mới
  const bookKey = randomUUID();
  const book1 = await A.post(`/api/v1/orders/${encodeURIComponent(orderId)}/book`, {}, { "idempotency-key": bookKey });
  ok([200, 201, 202].includes(book1.status), "POST /orders/{id}/book được chấp nhận", snippet(book1));
  const settled = await poll(
    () => A.req("GET", `/api/v1/orders/${encodeURIComponent(orderId)}`),
    (r) => ["HELD", "CONFIRMED", "UNKNOWN", "REJECTED", "EXPIRED", "CANCELLED"].includes(pick(r.json, "bookingStatus", "status")),
    "book",
  );
  const status1 = pick(settled.json, "bookingStatus", "status");
  const holds1 = JSON.stringify(pick(settled.json, "holdCodes", "hold_codes") ?? pick(settled.json, "holdCode", "hold_code") ?? null);
  if (["HELD", "CONFIRMED"].includes(status1)) report("PASS", "đơn chuyển HELD/CONFIRMED sau book", `status=${status1} hold=${holds1}`);
  else if (status1 === "UNKNOWN") report("WARN", "đơn sau book", "UNKNOWN — đúng kịch bản mất phản hồi thì phải khóa book lại; kịch bản thường kỳ vọng HELD");
  else report("FAIL", "đơn chuyển HELD/CONFIRMED sau book", `status=${status1} ${snippet(settled)}`);
  const fakeMarker = /fake|demo|giả/i.test(settled.text ?? "");
  if (!fakeMarker) report("WARN", "dữ liệu giả được ghi rõ trong response đơn", "không thấy dấu hiệu fake/demo — UI phải ghi rõ 'dữ liệu giả, chưa đặt vé thật'");
  else report("PASS", "dữ liệu giả được ghi rõ trong response đơn");

  const book2 = await A.post(`/api/v1/orders/${encodeURIComponent(orderId)}/book`, {}, { "idempotency-key": bookKey });
  const after2 = await A.req("GET", `/api/v1/orders/${encodeURIComponent(orderId)}`);
  const status2 = pick(after2.json, "bookingStatus", "status");
  const holds2 = JSON.stringify(pick(after2.json, "holdCodes", "hold_codes") ?? pick(after2.json, "holdCode", "hold_code") ?? null);
  ok(status2 === status1 && holds2 === holds1,
    "book trùng Idempotency-Key không tạo lệnh/hold mới (status + hold_code không đổi)",
    `lần2 HTTP ${book2.status}, status ${status1}→${status2}, hold ${holds1}→${holds2}`);

  const book3 = await A.post(`/api/v1/orders/${encodeURIComponent(orderId)}/book`, {}, { "idempotency-key": randomUUID() });
  const after3 = await A.req("GET", `/api/v1/orders/${encodeURIComponent(orderId)}`);
  const holds3 = JSON.stringify(pick(after3.json, "holdCodes", "hold_codes") ?? pick(after3.json, "holdCode", "hold_code") ?? null);
  ok(holds3 === holds1, "book lại bằng key MỚI trên đơn đã giữ cũng không tạo hold thứ hai",
    `HTTP ${book3.status}, hold ${holds1}→${holds3}`);

  const bookWrong = await B.post(`/api/v1/orders/${encodeURIComponent(orderId)}/book`, {}, { "idempotency-key": randomUUID() });
  ok(bookWrong.status === 404, "book đơn của phiên khác trả 404", snippet(bookWrong));

  // 12) Rate limit cơ bản (opt-in, tránh tự làm nghẽn demo)
  if (process.env.QA4_RATE === "1") {
    let limited = false;
    for (let i = 0; i < 60 && !limited; i++) {
      const r = await A.post("/api/v1/flight-searches", searchBody);
      if (r.status === 429) limited = true;
    }
    if (limited) report("PASS", "rate limit trả 429 khi burst search");
    else report("WARN", "rate limit trả 429 khi burst search", "60 request chưa bị chặn — kiểm tra ngưỡng cấu hình");
  } else report("WARN", "rate limit burst chưa chạy", "bật QA4_RATE=1 để chạy (mặc định tắt tránh nghẽn demo)");

  finish();
}

function finish() {
  console.log(`\nTổng kết qa4: PASS=${pass} FAIL=${fail} WARN=${warn} SKIP=${skip}`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(`[FAIL] Script lỗi ngoài dự kiến: ${e.stack ?? e}`);
  process.exit(1);
});
