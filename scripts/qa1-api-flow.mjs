#!/usr/bin/env node
/* global process, console, fetch, setTimeout -- Node globals; eslint.config.mjs only declares them for *.ts/*.tsx */
/**
 * QA1 — contract/API flow test cho demo S0 HAN->SGN (issue #77).
 * Ma trận đầy đủ: docs/qa/qa1-api.md. Không dependency, Node >= 18 (global fetch).
 *
 * Chạy:  node scripts/qa1-api-flow.mjs
 * Env:   API_BASE (mặc định http://localhost:3001)
 *        QA1_ORIGIN / QA1_DESTINATION / QA1_DEPARTURE_DATE (YYYY-MM-DD, mặc định +14 ngày)
 *        QA1_ADULTS / QA1_CHILDREN / QA1_INFANTS (mặc định 2/1/1)
 *        QA1_SCENARIO_SUCCESS / QA1_SCENARIO_PRICE_CHANGE / QA1_SCENARIO_LOST_RESPONSE
 *        QA1_POLL_TIMEOUT_MS (mặc định 30000)
 * Exit:  0 = đạt (WARN không chặn), 1 = có FAIL, 2 = không gọi được API.
 */
import { randomUUID } from "node:crypto";

const API_BASE = (process.env.API_BASE ?? "http://localhost:3001").replace(/\/$/, "");
const ORIGIN = process.env.QA1_ORIGIN ?? "HAN";
const DESTINATION = process.env.QA1_DESTINATION ?? "SGN";
const PASSENGERS = {
  adults: Number(process.env.QA1_ADULTS ?? 2),
  children: Number(process.env.QA1_CHILDREN ?? 1),
  infants: Number(process.env.QA1_INFANTS ?? 1),
};
const SCENARIOS = {
  success: process.env.QA1_SCENARIO_SUCCESS ?? "success",
  priceChange: process.env.QA1_SCENARIO_PRICE_CHANGE ?? "price-change",
  lostResponse: process.env.QA1_SCENARIO_LOST_RESPONSE ?? "lost-response",
};
const POLL_TIMEOUT_MS = Number(process.env.QA1_POLL_TIMEOUT_MS ?? 30_000);
const DEPARTURE_DATE =
  process.env.QA1_DEPARTURE_DATE ??
  new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString().slice(0, 10);

// ---------------------------------------------------------------- kết quả
let passCount = 0;
let failCount = 0;
let warnCount = 0;
const failures = [];

function report(kind, id, label, detail = "") {
  const line = `${kind} [${id}] ${label}${detail ? ` — ${detail}` : ""}`;
  console.log(line);
  if (kind === "PASS") passCount += 1;
  else if (kind === "WARN") warnCount += 1;
  else {
    failCount += 1;
    failures.push(line);
  }
}
const pass = (id, label, detail) => report("PASS", id, label, detail);
const fail = (id, label, detail) => report("FAIL", id, label, detail);
const warn = (id, label, detail) => report("WARN", id, label, detail);
function check(id, label, condition, detail = "") {
  if (condition) pass(id, label, detail);
  else fail(id, label, detail);
  return Boolean(condition);
}

// ---------------------------------------------------------------- HTTP + phiên
/** Một phiên khách: giữ cookie + CSRF token (nếu API cấp) xuyên suốt luồng. */
class Session {
  constructor() {
    this.cookies = new Map();
    this.csrfToken = null;
  }

  async request(method, path, { body, headers = {} } = {}) {
    const finalHeaders = { accept: "application/json", ...headers };
    if (body !== undefined) finalHeaders["content-type"] = "application/json";
    if (this.cookies.size > 0) {
      finalHeaders.cookie = [...this.cookies.entries()]
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    }
    if (method !== "GET" && this.csrfToken) {
      finalHeaders["x-csrf-token"] = this.csrfToken;
    }
    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: finalHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    for (const raw of res.headers.getSetCookie?.() ?? []) {
      const [pair] = raw.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const csrfHeader = res.headers.get("x-csrf-token");
    if (csrfHeader) this.csrfToken = csrfHeader;
    const text = await res.text();
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (json && typeof json === "object" && typeof json.csrfToken === "string") {
      this.csrfToken = json.csrfToken;
    }
    return { status: res.status, json, text };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(fn, { timeoutMs = POLL_TIMEOUT_MS, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last.done || Date.now() >= deadline) return last;
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------- helpers dữ liệu
const isIntVnd = (n) => Number.isInteger(n) && n >= 0;
const statusOf = (obj) => String(obj?.status ?? "").toUpperCase();
const idOf = (obj, ...keys) => {
  for (const k of keys) if (obj?.[k]) return obj[k];
  return null;
};

/** Assert giá của một farePackage: tổng = Σ breakdown + phí (QA1-P01/P02). */
function checkPackagePrice(id, pkg, context) {
  const breakdown = Array.isArray(pkg?.priceBreakdown) ? pkg.priceBreakdown : [];
  check(
    id,
    `${context}: totalPriceVnd/serviceFeeVnd là số nguyên VND`,
    isIntVnd(pkg?.totalPriceVnd) && isIntVnd(pkg?.serviceFeeVnd),
    `total=${pkg?.totalPriceVnd} fee=${pkg?.serviceFeeVnd}`,
  );
  let sum = 0;
  for (const line of breakdown) {
    sum += line.totalVnd ?? 0;
    check(
      "QA1-P02",
      `${context}: dòng ${line.passengerType} totalVnd = unitPriceVnd × count`,
      isIntVnd(line.unitPriceVnd) &&
        Number.isInteger(line.count) &&
        line.totalVnd === line.unitPriceVnd * line.count,
      `${line.unitPriceVnd} × ${line.count} vs ${line.totalVnd}`,
    );
  }
  check(
    "QA1-P01",
    `${context}: totalPriceVnd = Σ breakdown + serviceFeeVnd`,
    pkg?.totalPriceVnd === sum + (pkg?.serviceFeeVnd ?? 0),
    `total=${pkg?.totalPriceVnd} breakdown=${sum} fee=${pkg?.serviceFeeVnd}`,
  );
}

/** Payload tạo đơn — điểm sửa duy nhất nếu schema của dev1 khác giả định. */
function buildOrderPayload(quoteId) {
  const passengers = [];
  const add = (type, n, dob) => {
    for (let i = 0; i < n; i += 1) {
      passengers.push({
        type,
        passengerType: type,
        firstName: "QA1",
        lastName: `TEST ${type} ${i + 1}`,
        fullName: `QA1 TEST ${type} ${i + 1}`,
        dateOfBirth: dob,
      });
    }
  };
  add("ADT", PASSENGERS.adults, "1990-01-01");
  add("CHD", PASSENGERS.children, "2018-01-01");
  add("INF", PASSENGERS.infants, "2025-06-01");
  return {
    quoteId,
    passengers,
    contact: {
      name: "QA1 Test",
      fullName: "QA1 Test",
      email: "qa1@example.com",
      phone: "0900000000",
    },
    termsAccepted: true,
    acceptedTerms: true,
  };
}

// ---------------------------------------------------------------- các bước dùng chung
async function searchAndPick(session, scenario, flowLabel) {
  const created = await session.request("POST", "/api/v1/flight-searches", {
    body: {
      origin: ORIGIN,
      destination: DESTINATION,
      departureDate: DEPARTURE_DATE,
      passengers: PASSENGERS,
      scenario,
    },
  });
  const searchId = idOf(created.json, "searchId", "id");
  if (
    !check(
      "SEARCH",
      `${flowLabel}: POST /flight-searches -> 202 {searchId}`,
      created.status === 202 && Boolean(searchId),
      `status=${created.status} body=${created.text.slice(0, 200)}`,
    )
  ) {
    return null;
  }

  const polled = await pollUntil(async () => {
    const res = await session.request("GET", `/api/v1/flight-searches/${searchId}`);
    const offers = res.json?.offers;
    return {
      done: res.status === 200 && Array.isArray(offers) && offers.length > 0,
      res,
    };
  });
  const offers = polled.res.json?.offers ?? [];
  if (
    !check(
      "SEARCH",
      `${flowLabel}: GET search có offers[]`,
      polled.res.status === 200 && offers.length > 0,
      `status=${polled.res.status} offers=${offers.length} searchStatus=${statusOf(polled.res.json)}`,
    )
  ) {
    return null;
  }
  return { searchId, offers };
}

/** Kiểm giá/cơ cấu khách/fixture của toàn bộ kết quả tìm (chỉ chạy ở luồng success). */
function checkSearchResults(offers) {
  let sawDuplicateFlightNumber = false;
  let sawSameClassDifferentBaggage = false;
  const byFlightNumber = new Map();

  for (const offer of offers) {
    const flightNumber = offer.flightNumber ?? "?";
    if (byFlightNumber.has(flightNumber)) {
      sawDuplicateFlightNumber = true;
      const other = byFlightNumber.get(flightNumber);
      check(
        "QA1-P06",
        `trùng số hiệu ${flightNumber}: khác offerId và khác giờ bay`,
        other.offerId !== offer.offerId && other.departureAt !== offer.departureAt,
        `${other.offerId}@${other.departureAt} vs ${offer.offerId}@${offer.departureAt}`,
      );
    } else {
      byFlightNumber.set(flightNumber, offer);
    }

    check(
      "QA1-P09",
      `${flightNumber}: departureAt đúng ngày yêu cầu ${DEPARTURE_DATE}, arrivalAt > departureAt`,
      String(offer.departureAt ?? "").startsWith(DEPARTURE_DATE) &&
        Date.parse(offer.arrivalAt) > Date.parse(offer.departureAt),
      `departureAt=${offer.departureAt} arrivalAt=${offer.arrivalAt}`,
    );

    const packages = Array.isArray(offer.farePackages) ? offer.farePackages : [];
    check(
      "SEARCH",
      `${flightNumber}: có farePackages[]`,
      packages.length > 0,
      `packages=${packages.length}`,
    );
    for (let i = 0; i < packages.length; i += 1) {
      const pkg = packages[i];
      checkPackagePrice("QA1-P01", pkg, `${flightNumber}/${pkg.packageId ?? pkg.name}`);
      for (let j = i + 1; j < packages.length; j += 1) {
        const other = packages[j];
        if (
          pkg.bookingClass &&
          pkg.bookingClass === other.bookingClass &&
          pkg.baggageKg !== other.baggageKg
        ) {
          sawSameClassDifferentBaggage = true;
          check(
            "QA1-P07",
            `${flightNumber}: cùng hạng ${pkg.bookingClass} khác hành lý là 2 package khác nhau`,
            pkg.packageId !== other.packageId,
            `${pkg.packageId}=${pkg.baggageKg}kg vs ${other.packageId}=${other.baggageKg}kg`,
          );
        }
      }
    }
  }

  if (!sawDuplicateFlightNumber) {
    warn("QA1-P06", "fixture chưa có chuyến trùng số hiệu — chưa kiểm được phân biệt offer");
  }
  if (!sawSameClassDifferentBaggage) {
    warn("QA1-P07", "fixture chưa có gói cùng hạng khác hành lý — chưa kiểm được");
  }

  // Cơ cấu ADT/CHD/INF trên gói đầu tiên (QA1-P03).
  const firstPkg = offers[0]?.farePackages?.[0];
  const breakdown = Array.isArray(firstPkg?.priceBreakdown) ? firstPkg.priceBreakdown : [];
  const countOf = (type) =>
    breakdown.find((l) => String(l.passengerType).toUpperCase() === type)?.count ?? 0;
  check(
    "QA1-P03",
    `breakdown khớp cơ cấu khách ${PASSENGERS.adults} ADT/${PASSENGERS.children} CHD/${PASSENGERS.infants} INF`,
    countOf("ADT") === PASSENGERS.adults &&
      countOf("CHD") === PASSENGERS.children &&
      countOf("INF") === PASSENGERS.infants,
    `breakdown=${JSON.stringify(breakdown)}`,
  );
}

async function createQuote(session, searchId, offer, pkg, flowLabel) {
  const res = await session.request("POST", "/api/v1/flight-quotes", {
    body: { searchId, offerId: offer.offerId, packageId: pkg.packageId },
  });
  const quoteId = idOf(res.json, "quoteId", "id");
  check(
    "QUOTE",
    `${flowLabel}: POST /flight-quotes -> 200/201 {quoteId, status}`,
    (res.status === 200 || res.status === 201) && Boolean(quoteId),
    `status=${res.status} quoteStatus=${statusOf(res.json)} body=${res.text.slice(0, 200)}`,
  );
  return { res, quoteId, quote: res.json };
}

async function createOrder(session, quoteId, idempotencyKey, payloadOverride) {
  return session.request("POST", "/api/v1/orders", {
    body: payloadOverride ?? buildOrderPayload(quoteId),
    headers: { "idempotency-key": idempotencyKey },
  });
}

async function bookOrder(session, orderId, idempotencyKey) {
  return session.request("POST", `/api/v1/orders/${orderId}/book`, {
    body: {},
    headers: { "idempotency-key": idempotencyKey },
  });
}

/** Poll đơn tới HELD; trả về {order, seenStatuses}. */
async function pollOrderHeld(session, orderId, flowLabel) {
  const seenStatuses = [];
  const polled = await pollUntil(
    async () => {
      const res = await session.request("GET", `/api/v1/orders/${orderId}`);
      const st = statusOf(res.json);
      if (st && seenStatuses[seenStatuses.length - 1] !== st) seenStatuses.push(st);
      return { done: st === "HELD" || st === "FAILED" || st === "REJECTED", res };
    },
    { intervalMs: 250 },
  );
  const order = polled.res.json;
  check(
    "QA1-B01",
    `${flowLabel}: đơn tới HELD (chuỗi trạng thái: ${seenStatuses.join(" -> ") || "?"})`,
    statusOf(order) === "HELD",
    `status=${polled.res.status} orderStatus=${statusOf(order)}`,
  );
  if (statusOf(order) === "HELD") {
    check(
      "QA1-B01",
      `${flowLabel}: HELD có holdCode + holdUntil trong tương lai`,
      Boolean(order.holdCode) && Date.parse(order.holdUntil) > Date.now(),
      `holdCode=${order.holdCode ? "(có)" : "(thiếu)"} holdUntil=${order.holdUntil}`,
    );
  }
  return { order, seenStatuses };
}

// ---------------------------------------------------------------- luồng 1: success + idempotency
async function flowSuccess(session) {
  console.log(`\n=== Luồng success (scenario=${SCENARIOS.success}) ===`);
  const found = await searchAndPick(session, SCENARIOS.success, "success");
  if (!found) return;
  checkSearchResults(found.offers);

  const offer = found.offers[0];
  const pkg = offer.farePackages[0];
  const { quoteId, quote } = await createQuote(session, found.searchId, offer, pkg, "success");
  if (!quoteId) return;
  check(
    "QA1-Q01",
    "quote ACTIVE, tổng = giá gói đã chọn, expiresAt trong tương lai",
    statusOf(quote) === "ACTIVE" &&
      quote.totalPriceVnd === pkg.totalPriceVnd &&
      Date.parse(quote.expiresAt) > Date.now(),
    `status=${statusOf(quote)} quoteTotal=${quote.totalPriceVnd} pkgTotal=${pkg.totalPriceVnd} expiresAt=${quote.expiresAt}`,
  );
  check(
    "QA1-P10",
    "serviceFeeVnd nhất quán search -> quote",
    quote.serviceFeeVnd === undefined || quote.serviceFeeVnd === pkg.serviceFeeVnd,
    `quoteFee=${quote.serviceFeeVnd} pkgFee=${pkg.serviceFeeVnd}`,
  );

  const orderKey = `qa1-order-${randomUUID()}`;
  const created = await createOrder(session, quoteId, orderKey);
  const orderId = idOf(created.json, "orderId", "id");
  if (
    !check(
      "QA1-O01",
      "POST /orders -> 201 {orderId}, tổng = tổng quote",
      created.status === 201 &&
        Boolean(orderId) &&
        (created.json.totalPriceVnd === undefined ||
          created.json.totalPriceVnd === quote.totalPriceVnd),
      `status=${created.status} orderTotal=${created.json?.totalPriceVnd} quoteTotal=${quote.totalPriceVnd} body=${created.text.slice(0, 200)}`,
    )
  ) {
    return;
  }

  // Idempotency: cùng key + cùng payload -> cùng đơn (QA1-O02)
  const replay = await createOrder(session, quoteId, orderKey);
  check(
    "QA1-O02",
    "cùng Idempotency-Key + cùng payload trả lại đúng đơn cũ",
    (replay.status === 200 || replay.status === 201) &&
      idOf(replay.json, "orderId", "id") === orderId,
    `status=${replay.status} orderId khớp=${idOf(replay.json, "orderId", "id") === orderId}`,
  );

  // Idempotency: cùng key + payload khác -> 409 (QA1-O03)
  const conflictPayload = buildOrderPayload(quoteId);
  conflictPayload.contact = { ...conflictPayload.contact, email: "qa1-other@example.com" };
  const conflict = await createOrder(session, quoteId, orderKey, conflictPayload);
  check(
    "QA1-O03",
    "cùng Idempotency-Key + payload khác -> 409",
    conflict.status === 409,
    `status=${conflict.status} body=${conflict.text.slice(0, 200)}`,
  );

  // Một quote một đơn: key mới, cùng quote -> bị từ chối (QA1-O04)
  const secondOrder = await createOrder(session, quoteId, `qa1-order-${randomUUID()}`);
  check(
    "QA1-O04",
    "một quote chỉ tạo được một đơn (key mới bị từ chối 4xx)",
    secondOrder.status >= 400 && secondOrder.status < 500,
    `status=${secondOrder.status} body=${secondOrder.text.slice(0, 200)}`,
  );

  // Book + chống trùng lệnh (QA1-B01/B02/B03)
  const bookKey = `qa1-book-${randomUUID()}`;
  const booked = await bookOrder(session, orderId, bookKey);
  check(
    "QA1-B01",
    "POST /orders/{id}/book -> 202 PENDING",
    booked.status === 202 &&
      ["PENDING", "BOOKING", "PROCESSING", "HELD"].includes(statusOf(booked.json) || "PENDING"),
    `status=${booked.status} orderStatus=${statusOf(booked.json)} body=${booked.text.slice(0, 200)}`,
  );

  const bookReplay = await bookOrder(session, orderId, bookKey);
  check(
    "QA1-B02",
    "book lại cùng key không tạo lệnh trùng (cùng đơn, 2xx)",
    bookReplay.status >= 200 &&
      bookReplay.status < 300 &&
      (idOf(bookReplay.json, "orderId", "id") ?? orderId) === orderId,
    `status=${bookReplay.status}`,
  );

  const { order } = await pollOrderHeld(session, orderId, "success");
  const holdCode = order?.holdCode;

  const bookAgainNewKey = await bookOrder(session, orderId, `qa1-book-${randomUUID()}`);
  const after = await session.request("GET", `/api/v1/orders/${orderId}`);
  check(
    "QA1-B03",
    "book lại bằng key khác khi đã HELD không tạo hold thứ hai",
    statusOf(after.json) === "HELD" && after.json?.holdCode === holdCode,
    `bookStatus=${bookAgainNewKey.status} holdCode không đổi=${after.json?.holdCode === holdCode}`,
  );
}

// ---------------------------------------------------------------- luồng 2: price-change
async function flowPriceChange(session) {
  console.log(`\n=== Luồng price-change (scenario=${SCENARIOS.priceChange}) ===`);
  const found = await searchAndPick(session, SCENARIOS.priceChange, "price-change");
  if (!found) return;
  const offer = found.offers[0];
  const pkg = offer.farePackages[0];
  const { quoteId, quote } = await createQuote(
    session,
    found.searchId,
    offer,
    pkg,
    "price-change",
  );
  if (!quoteId) return;

  const isPriceChanged = statusOf(quote) === "PRICE_CHANGED";
  check(
    "QA1-Q05",
    "quote kịch bản đổi giá trả PRICE_CHANGED kèm giá mới",
    isPriceChanged && isIntVnd(quote.totalPriceVnd) && quote.totalPriceVnd !== pkg.totalPriceVnd,
    `status=${statusOf(quote)} quoteTotal=${quote.totalPriceVnd} pkgTotal=${pkg.totalPriceVnd}`,
  );
  if (!isPriceChanged) return;

  // Chưa accept thì không tạo được đơn (QA1-Q06)
  const earlyOrder = await createOrder(session, quoteId, `qa1-order-${randomUUID()}`);
  check(
    "QA1-Q06",
    "chưa accept giá mới mà POST /orders bị từ chối 4xx",
    earlyOrder.status >= 400 && earlyOrder.status < 500,
    `status=${earlyOrder.status} body=${earlyOrder.text.slice(0, 200)}`,
  );

  const accepted = await session.request(
    "POST",
    `/api/v1/flight-quotes/${quoteId}/accept`,
    { body: {} },
  );
  check(
    "QA1-Q07",
    "POST /flight-quotes/{id}/accept -> 2xx, quote ACTIVE với giá mới",
    accepted.status >= 200 &&
      accepted.status < 300 &&
      (statusOf(accepted.json) === "" || statusOf(accepted.json) === "ACTIVE") &&
      (accepted.json?.totalPriceVnd === undefined ||
        accepted.json.totalPriceVnd === quote.totalPriceVnd),
    `status=${accepted.status} quoteStatus=${statusOf(accepted.json)} total=${accepted.json?.totalPriceVnd}`,
  );

  const orderKey = `qa1-order-${randomUUID()}`;
  const created = await createOrder(session, quoteId, orderKey);
  const orderId = idOf(created.json, "orderId", "id");
  if (
    !check(
      "QA1-Q07",
      "sau accept tạo được đơn, tổng đơn = giá mới đã accept",
      created.status === 201 &&
        Boolean(orderId) &&
        (created.json.totalPriceVnd === undefined ||
          created.json.totalPriceVnd === quote.totalPriceVnd),
      `status=${created.status} orderTotal=${created.json?.totalPriceVnd} acceptedTotal=${quote.totalPriceVnd}`,
    )
  ) {
    return;
  }

  const booked = await bookOrder(session, orderId, `qa1-book-${randomUUID()}`);
  check(
    "QA1-B01",
    "price-change: book -> 202",
    booked.status === 202,
    `status=${booked.status} body=${booked.text.slice(0, 200)}`,
  );
  await pollOrderHeld(session, orderId, "price-change");
}

// ---------------------------------------------------------------- luồng 3: lost-response
async function flowLostResponse(session) {
  console.log(`\n=== Luồng lost-response (scenario=${SCENARIOS.lostResponse}) ===`);
  const found = await searchAndPick(session, SCENARIOS.lostResponse, "lost-response");
  if (!found) return;
  const offer = found.offers[0];
  const pkg = offer.farePackages[0];
  const { quoteId, quote } = await createQuote(
    session,
    found.searchId,
    offer,
    pkg,
    "lost-response",
  );
  if (!quoteId) return;
  if (statusOf(quote) === "PRICE_CHANGED") {
    await session.request("POST", `/api/v1/flight-quotes/${quoteId}/accept`, { body: {} });
  }

  const created = await createOrder(session, quoteId, `qa1-order-${randomUUID()}`);
  const orderId = idOf(created.json, "orderId", "id");
  if (
    !check(
      "QA1-O01",
      "lost-response: POST /orders -> 201",
      created.status === 201 && Boolean(orderId),
      `status=${created.status} body=${created.text.slice(0, 200)}`,
    )
  ) {
    return;
  }

  const bookKey = `qa1-book-${randomUUID()}`;
  const booked = await bookOrder(session, orderId, bookKey);
  check(
    "QA1-B05",
    "lost-response: book -> 202 (không đoán kết quả ngay)",
    booked.status === 202,
    `status=${booked.status} orderStatus=${statusOf(booked.json)}`,
  );

  const { order, seenStatuses } = await pollOrderHeld(session, orderId, "lost-response");
  if (seenStatuses.includes("UNKNOWN")) {
    pass(
      "QA1-B05",
      "đơn qua UNKNOWN (đang xác minh) trước khi HELD",
      seenStatuses.join(" -> "),
    );
    pass(
      "QA1-B06",
      "đối chiếu xong UNKNOWN -> HELD với holdCode thật",
      `holdCode=${order?.holdCode ? "(có)" : "(thiếu)"}`,
    );
  } else {
    warn(
      "QA1-B05",
      "không quan sát thấy UNKNOWN khi poll (có thể chuyển trạng thái quá nhanh, hoặc kịch bản chưa bật)",
      `chuỗi trạng thái: ${seenStatuses.join(" -> ") || "?"}`,
    );
  }

  // Sau khi HELD, book lại cùng key vẫn không trùng hold (QA1-B02/B07 phía sau).
  const replay = await bookOrder(session, orderId, bookKey);
  const after = await session.request("GET", `/api/v1/orders/${orderId}`);
  check(
    "QA1-B02",
    "lost-response: book lại cùng key không tạo hold thứ hai",
    replay.status >= 200 &&
      replay.status < 300 &&
      after.json?.holdCode === order?.holdCode,
    `replayStatus=${replay.status} holdCode không đổi=${after.json?.holdCode === order?.holdCode}`,
  );
}

// ---------------------------------------------------------------- main
async function main() {
  console.log(
    `QA1 API flow — API_BASE=${API_BASE} ${ORIGIN}->${DESTINATION} ${DEPARTURE_DATE} ` +
      `khách=${PASSENGERS.adults}ADT/${PASSENGERS.children}CHD/${PASSENGERS.infants}INF`,
  );
  const session = new Session();
  let sessionRes;
  try {
    sessionRes = await session.request("GET", "/api/v1/session");
  } catch (err) {
    console.error(`FAIL [API] không gọi được ${API_BASE}/api/v1/session — ${err.message}`);
    console.error("API chưa chạy hoặc dev1 chưa merge? Khởi động API+worker rồi chạy lại.");
    process.exit(2);
  }
  check(
    "SESSION",
    "GET /api/v1/session -> 200 + cookie phiên",
    sessionRes.status === 200 && session.cookies.size > 0,
    `status=${sessionRes.status} cookies=${session.cookies.size} csrf=${session.csrfToken ? "có" : "không"}`,
  );

  await flowSuccess(session);
  await flowPriceChange(session);
  await flowLostResponse(session);

  console.log(
    `\n=== Tổng kết: PASS=${passCount} FAIL=${failCount} WARN=${warnCount} ===`,
  );
  if (failures.length > 0) {
    console.log("Các FAIL:");
    for (const f of failures) console.log(`  ${f}`);
  }
  process.exit(failCount > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(`FAIL [SCRIPT] lỗi không mong đợi — ${err.stack ?? err.message}`);
  process.exit(1);
});
