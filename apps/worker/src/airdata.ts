/**
 * #162: Airdata dev provider — worker side (book draft + retrieve).
 *
 * Verified on dev 2026-12-14 (docs/airdata-adapter.md §10):
 * POST /flights/book creates a DRAFT order awaiting payment
 * (bookingCode DRAFT-XXXX, paymentStatus PENDING_PAYMENT, no PNR,
 * no timeHold) — Airdata is pay-first, hold/issue happens after
 * payment (partner confirmation still open in #3/#98). This module
 * maps that honestly to AWAITING_PAYMENT; it never invents a PNR
 * or hold deadline, never charges, never issues tickets.
 *
 * #171 (verified dev 2026-12-16): book sends paymentType "QR" and
 * the response is the Airdata Order object itself, carrying
 * qrCodeUrl + bank/paymentCode fields; retrieve has no QR fields
 * but an orderId, and GET /order/{orderId} returns the same fields.
 *
 * Book is sent exactly once per order by the hold state machine
 * (idempotency/UNKNOWN rules in hold.ts): a lost response is
 * UNKNOWN and is reconciled by retrieve-by-bookingCode only when
 * the code is known — Airdata accepts no client reference of ours,
 * so an unknown code stays inconclusive until support/partner
 * lookup. The API key and fareValue are never logged.
 */
import type { AirdataConfig } from "./provider-mode.js";

export const AIRDATA_USER_AGENT = "MuseTravel/1.0 (agent-travel; airdata-dev)";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

export interface AirdataBookPassenger {
  type: "ADT" | "CHD" | "INF";
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  associatedAdultIndex: number | null;
}

export interface AirdataBookInput {
  /** Server-only snapshot from the order (search-time itineraries
   *  incl. fareValue). Shape: { provider, flightType, itineraries,
   *  fareTotalVnd } — see apps/api/src/airdata.ts. */
  snapshot: unknown;
  passengers: AirdataBookPassenger[];
  contact: { name: string; email: string; phone: string };
  orderTotalVnd: number;
  serviceFeeVnd: number;
}

/**
 * #171: provider QR payment instructions (Airdata Order object,
 * verified on dev 2026-12-16 with paymentType "QR"). paymentAmountVnd
 * is the provider fare amount encoded in the QR — it does NOT include
 * our service fee. Only ever built from a valid https qrCodeUrl and a
 * positive amount; anything else parses to null (never invent a QR).
 */
export interface ProviderPaymentInstructions {
  qrCodeUrl: string;
  bankCode: string | null;
  bankAccountNo: string | null;
  bankAccountName: string | null;
  /** Transfer content the traveller must keep verbatim. */
  paymentCode: string | null;
  paymentAmountVnd: number;
}

export type AirdataBookOutcome =
  | {
      kind: "awaiting-payment" | "held";
      bookingCode: string;
      /** #171: provider paymentStatus, normalized; null if absent. */
      paymentStatus: string | null;
      /** #171: QR instructions from the book Order; null if absent. */
      paymentInstructions: ProviderPaymentInstructions | null;
      pnr: string | null;
      holdUntil: string | null;
      /** Provider fare total + our service fee (order-total basis). */
      bookedTotalVnd: number | null;
      priceDeltaVnd: number | null;
    }
  | {
      kind: "rejected"; reason: string;
      /** #171: set when the provider answered 200 with a cancelled/
       *  rejected/failed booking — PAID-then-cancelled must stay
       *  visible (support queue, paid email wording), not vanish. */
      bookingCode?: string;
      paymentStatus?: string | null;
    }
  | { kind: "unknown"; reason: string };

export interface AirdataRetrieveResult {
  found: boolean;
  kind: "awaiting-payment" | "held" | "rejected" | "inconclusive";
  bookingCode: string | null;
  /** #171: provider paymentStatus, normalized; null if absent. */
  paymentStatus: string | null;
  /** #171: QR instructions (via GET /order/{orderId} while awaiting
   *  payment — the booking itself carries none); null if absent. */
  paymentInstructions: ProviderPaymentInstructions | null;
  pnr: string | null;
  holdUntil: string | null;
  bookedTotalVnd: number | null;
  priceDeltaVnd: number | null;
  reason: string | null;
  /** Live read: version is the read time (newest by construction). */
  sourceVersion: number;
}

const PAX_TYPE: Record<AirdataBookPassenger["type"], string> = {
  ADT: "ADULT",
  CHD: "CHILD",
  INF: "INFANT",
};
// Checkout does not collect a title/gender yet; Airdata requires a
// title enum (MR/MRS/MS/MSTR/MISS, 2026-12-14). Default by passenger
// type until the form collects it — documented in
// docs/airdata-adapter.md §10 as a known gap.
const PAX_TITLE: Record<AirdataBookPassenger["type"], string> = {
  ADT: "MR",
  CHD: "MSTR",
  INF: "MISS",
};

/** Build the POST /flights/book body from the server snapshot +
 *  stored passengers/contact. Pure — unit-tested. Throws when the
 *  snapshot is missing/malformed (caller maps to UNKNOWN: never
 *  guess an itinerary). */
export function buildBookRequest(input: AirdataBookInput): Rec {
  const snap = isRec(input.snapshot) ? input.snapshot : null;
  const itineraries = snap && Array.isArray(snap.itineraries)
    ? snap.itineraries.filter(isRec)
    : [];
  if (!snap || snap.provider !== "airdata-dev" || itineraries.length === 0) {
    throw new Error("missing airdata provider snapshot");
  }
  const flightType = snap.flightType === "RT" ? "RT" : "OW";
  // Per-passenger pricing from the snapshot fare breakdowns (server
  // prices only — nothing here comes from the client).
  const pricing = new Map<string, { netFare: number; tax: number; total: number }>();
  for (const it of itineraries) {
    const breakdowns = Array.isArray(it.fareBreakdowns) ? it.fareBreakdowns : [];
    for (const b of breakdowns.filter(isRec)) {
      const key = str(b.paxType);
      const prev = pricing.get(key) ?? { netFare: 0, tax: 0, total: 0 };
      prev.netFare += num(b.netFare);
      prev.tax += num(b.tax);
      prev.total += num(b.total);
      pricing.set(key, prev);
    }
  }
  // Live dev validation (2026-12-15): segment times must match
  // YYYY-MM-DDTHH:mm:ssZ (no milliseconds) and paxId must be a
  // string — both 400 otherwise. Snapshot times are ISO with millis.
  const bookItineraries = itineraries.map((it) => ({
    ...it,
    segments: (Array.isArray(it.segments) ? it.segments.filter(isRec) : []).map(
      (s) => ({
        ...s,
        departureTime: str(s.departureTime).replace(/\.\d{3}Z$/, "Z"),
        arrivalTime: str(s.arrivalTime).replace(/\.\d{3}Z$/, "Z"),
      }),
    ),
  }));
  return {
    flightType,
    type: "BOOKING",
    // #171: verified on dev 2026-12-16 — paymentType "QR" makes the
    // book response the Airdata Order object carrying qrCodeUrl +
    // bank/paymentCode fields for the traveller to scan.
    paymentType: "QR",
    itineraries: bookItineraries,
    paxLists: input.passengers.map((p, i) => ({
      firstName: p.firstName.trim(),
      lastName: p.lastName.trim(),
      title: PAX_TITLE[p.type],
      paxType: PAX_TYPE[p.type],
      birthday: p.dateOfBirth,
      paxId: String(i + 1),
      ...(p.type === "INF" && p.associatedAdultIndex !== null
        ? { parentPaxId: String(p.associatedAdultIndex + 1) }
        : {}),
      pricingInfo: {
        currency: "VND",
        ...(pricing.get(PAX_TYPE[p.type]) ?? { netFare: 0, tax: 0, total: 0 }),
      },
    })),
    paxContactInfo: {
      gender: "MR",
      fullName: input.contact.name.trim(),
      phoneNumber: input.contact.phone.trim(),
      email: input.contact.email.trim(),
    },
  };
}

interface ParsedBooking {
  bookingCode: string;
  status: string;
  paymentStatus: string;
  paymentInstructions: ProviderPaymentInstructions | null;
  /** #171: Airdata order id — GET /order/{orderId} carries the QR
   *  fields the booking retrieve does not. Null if absent. */
  orderId: string | null;
  pnr: string | null;
  holdUntil: string | null;
  fareTotalVnd: number | null;
  passengerCount: number | null;
  flightNumbers: string[];
}

/** #171: a placeholder string ("N/A", "UNKNOWN", "-", ...) is
 *  non-blank, so it won over the real root/body fallback exactly
 *  like a blank did: pnr "N/A" reported held on a fake locator,
 *  bookingCode "N/A" hid the retrievable code, status "UNKNOWN"
 *  hid CANCELLED (QR invite for a dead draft), paymentStatus
 *  "N/A" hid PAID (second QR invite), orderId "N/A" queried
 *  GET /order/N%2FA and lost the QR. Placeholders are no data.
 *  QA #291: punctuated variants ("N.A.", "n/a.", "N / A", em/en
 *  dash) hid the fallback the same way. */
const PLACEHOLDER_RE =
  /^(?:n\s*[/.]\s*a|na|unknown|none|null|undefined|tbc|tbd|[-\u2013\u2014]+)\.?$/i;
const isPlaceholder = (s: string): boolean => PLACEHOLDER_RE.test(s);

/** #171: a trimmed string within the length cap, or null. An
 *  overlong value is NO value, never a truncated one: slicing a
 *  bank account / payment code / orderId at the cap produced a
 *  wrong-but-plausible identifier the traveller would copy (or
 *  retrieve would query), losing the payment match instead of
 *  showing nothing / falling through to the next candidate. */
const trimmedOrNull = (v: unknown, max: number): string | null => {
  const s = str(v).trim();
  // QA #291: a placeholder bank/payment field ("N/A" account,
  // "UNKNOWN" transfer content) is no value either — showing it
  // for the traveller to copy loses the webhook match.
  return s && s.length <= max && !isPlaceholder(s) ? s : null;
};

/** #171: a bank/payment identifier, or null. The provider may send
 *  these as numbers (a bank BIN is numeric; account/payment codes
 *  can be) — string-only parsing dropped them, so the traveller
 *  lost the account number / transfer content to copy and a manual
 *  transfer could not be matched by the webhook. Only a positive
 *  safe integer counts (0/negative/fraction/unsafe digits are
 *  garbage, like numeric orderId/flightNumber); strings keep their
 *  exact form, leading zeros included. */
const codeOrNull = (v: unknown, max: number): string | null => {
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v <= 0) return null;
    const s = String(v);
    return s.length <= max ? s : null;
  }
  return trimmedOrNull(v, max);
};

/** #171: a pricingInfo currency that lets its total count as VND:
 *  blank/placeholder (no data, like every other field) or VND
 *  itself. A declared non-VND currency (the spec's search currency
 *  is VND|USD) means the total is not đồng — reading USD 80 as an
 *  80đ fare invents a huge price delta after QR payment.
 *  QA #302: a non-string currency is not blank — 840 (ISO numeric
 *  USD), ["USD"] and {code:"USD"} all read as no currency, so the
 *  USD total still counted as đồng. Only 704 (ISO numeric VND),
 *  a lone-element array / {code|currency} wrapper around a VND
 *  value, and the VNĐ/₫ spellings count; any other present value
 *  is a declared non-VND currency. */
const isVndCurrency = (v: unknown): boolean => {
  if (v === null || v === undefined) return true;
  if (typeof v === "number") return v === 704;
  if (Array.isArray(v)) {
    return v.length === 0 ||
      (v.length === 1 && isVndCurrency(v[0]));
  }
  if (isRec(v)) {
    // QA #304: every declared currency key must agree — a blank
    // or VND `currency` beside `currencyCode: 840` (or {code:"VND",
    // currency:"USD"}) masked the non-VND declaration and the USD
    // total still counted as đồng.
    return ["code", "currency", "currencyCode", "currency_code", "curr"]
      .every((key) => !(key in v) || isVndCurrency(v[key]));
  }
  if (typeof v !== "string") return false;
  const s = v.trim();
  return !s || isPlaceholder(s) ||
    ["VND", "VNĐ", "₫"].includes(s.toUpperCase());
};

/** QA #304: a money/pricing record counts as VND only when EVERY
 *  currency declaration on it does — `currency: ""`/`"VND"` beside
 *  `currencyCode: 840`, or a `curr`/`currency_code: "USD"`, masked
 *  the non-VND declaration behind the first key read. A bare
 *  `code` counts as a currency declaration only when it is
 *  currency-shaped (ISO numeric or 3 letters), so a payment/fare
 *  code on the same record does not block a real VND amount. */
/** #171: explicit currency declarations on a record (every one
 *  must be VND/blank/placeholder). Unlike recCurrencyIsVnd this
 *  ignores a bare `code`: an Order/booking record may carry an
 *  unrelated code beside paymentAmount, but a declared
 *  currency/currencyCode/currency_code/curr beside it states what
 *  unit that amount is in — {currency:"USD", paymentAmount:80}
 *  is not an 80đ QR, and fareTotalVnd=80 invents a price delta. */
const declaredCurrencyIsVnd = (rec: Rec): boolean =>
  ["currency", "currencyCode", "currency_code", "curr"].every(
    (key) => !(key in rec) || isVndCurrency(rec[key]),
  );

/** QA #313: the declaration may sit on an ancestor wrapper while
 *  the amount/QR sits on a nested record with no currency of its
 *  own — {currency:"USD", booking:{qrCodeUrl, paymentAmount:80}}
 *  still invited an 80đ QR payment, and the nested paymentAmount
 *  became fareTotalVnd=80. A record is currency-tainted when it or
 *  any container record (by identity, bounded depth) that holds
 *  it declares a non-VND currency. A sibling/peer declaration
 *  does not taint: bookings[{currency:"USD",paymentAmount:80}]
 *  beside a root VND paymentAmount still lets the root win. */
const containsRec = (outer: Rec, inner: Rec, depth: number): boolean =>
  depth < 4 && Object.values(outer).some((v) =>
    v === inner ||
    (Array.isArray(v) && v.some((e) =>
      e === inner || (isRec(e) && containsRec(e, inner, depth + 1)))) ||
    (isRec(v) && containsRec(v, inner, depth + 1)));

const currencyTainted = (rec: Rec, containers: Rec[]): boolean =>
  containers.some((c) =>
    !declaredCurrencyIsVnd(c) && (c === rec || containsRec(c, rec, 0)));

const recCurrencyIsVnd = (rec: Rec): boolean =>
  declaredCurrencyIsVnd(rec) &&
  (!("code" in rec) ||
    !(typeof rec.code === "number" ||
      (typeof rec.code === "string" &&
        (/^[A-Za-z]{3}$/.test(rec.code.trim()) ||
          ["VNĐ", "₫"].includes(rec.code.trim().toUpperCase())))) ||
    isVndCurrency(rec.code));

/** #171: a provider amount as a positive VND value, or 0. The
 *  provider may send amounts as numeric strings (the QR amount
 *  already tolerated that); blank/garbage/negative/zero values are
 *  "no amount" so the next candidate wins instead of a negative
 *  truthy value blocking the fallback, and a sub-đồng value that
 *  would round to 0 never becomes a real total. */
function amount(v: unknown, depth = 0): number {
  // #171: a money object ({amount|value|total, currency?}) or a
  // lone-element array (swapped cardinality, QA #299/#302 class)
  // read as no amount, losing the QR instructions / price-mismatch
  // check. Unwrap them, but a declared non-VND currency inside the
  // wrapper still blocks: {amount: 80, currency: "USD"} is not 80đ.
  if (depth < 3 && Array.isArray(v)) {
    return v.length === 1 ? amount(v[0], depth + 1) : 0;
  }
  if (depth < 3 && isRec(v)) {
    if (!recCurrencyIsVnd(v)) return 0;
    // QA #304: amount/value/total declaring different positive
    // values is a conflict, not a choice — picking the first
    // ({amount: 80, total: 1940362}) invites an 80đ QR payment.
    // Agreeing duplicates count; zero/garbage keys stay no-data
    // so a real sibling still wins.
    const positives = ["amount", "value", "total"]
      .map((key) => amount(v[key], depth + 1))
      .filter((n) => n > 0);
    return positives.length && positives.every((n) => n === positives[0])
      ? positives[0] : 0;
  }
  // #171: a thousands-grouped string ("1.940.362" vi-VN style,
  // "1,940,362", "1 940 362") is a plausible provider amount, but
  // Number() reads the first as 1.94 — a 2đ fare total / QR amount
  // inviting a 2đ payment — and the others as NaN, hiding the
  // total. Parse strings strictly instead of Number(): one
  // consistent grouping separator (1-3 leading digits, then groups
  // of exactly 3), an optional decimal tail on the *other*
  // separator ("1.940.362,50", "1,940,362.50"), an optional VND/₫/đ
  // affix, and plain decimals with either separator ("0.4",
  // "1940362.5", "1940362,5"). QA #288: mixed separators
  // ("1.940,362" is 1940.362, not 1940362), malformed groupings
  // ("1.940.36") and garbage forms Number() would invent a value
  // from ("0x1E8480") are no amount, so the next candidate wins.
  let n = num(v);
  if (typeof v === "string") {
    const s = v.trim().replace(/\s+/g, " ")
      .replace(/^(?:vnd|vnđ|₫|đ) ?/i, "")
      .replace(/ ?(?:vnd|vnđ|₫|đ)$/i, "")
      .replace(/^\+/, "");
    const grouped = /^(\d{1,3})([., ])(\d{3}(?:\2\d{3})*)(?:([.,])(\d+))?$/
      .exec(s);
    if (grouped && (!grouped[4] || grouped[4] !== grouped[2])) {
      n = Number(
        grouped[1] + grouped[3].replace(/[., ]/g, "") +
        (grouped[5] ? `.${grouped[5]}` : ""),
      );
    } else if (/^\d+(?:[.,]\d+)?(?:[eE][+-]?\d+)?$/.test(s) &&
        !/^\d{1,3}[.,]\d{3}(?:[.,]\d+)?$/.test(s)) {
      // Plain decimal; the grouped shape above already claimed
      // "1,940" and a same-separator tail is a malformed grouping.
      n = Number(s.replace(",", "."));
    } else {
      n = 0;
    }
  }
  if (!Number.isFinite(n) || n <= 0) return 0;
  const rounded = Math.round(n);
  return rounded > 0 && rounded <= Number.MAX_SAFE_INTEGER ? rounded : 0;
}

/** #171: a pricingInfo record's fare total, or 0. Spec §3.3
 *  pricingInfo is {currency, netFare, tax, total}, but only
 *  `total` was read: a book/retrieve carrying netFare+tax with
 *  total absent/garbage parsed fareTotalVnd=null (or fell to
 *  priceHold), losing price-mismatch detection after QR payment.
 *  A positive total still wins; otherwise netFare+tax counts only
 *  when netFare is positive and tax is an explicit non-negative
 *  amount (garbage tax is not 0), and never when a discount or
 *  surcharge is present — then net+tax is not the total and
 *  using it would invent a price delta. */
function pricingTotal(rec: Rec): number {
  const total = amount(rec.total);
  if (total) return total;
  const nonNegative = (v: unknown): number | null => {
    const n = amount(v);
    if (n) return n;
    // Explicit zero in any amount shape (0, "0", "0 VND",
    // {amount: 0}, [0]) is a declared zero; a positive non-VND
    // money object is not zero — amount() blocked it above and
    // it must still block net+tax here.
    const isZero = (x: unknown, depth: number): boolean => {
      if (x === 0) return true;
      if (depth >= 3) return false;
      if (Array.isArray(x)) {
        return x.length === 1 && isZero(x[0], depth + 1);
      }
      if (isRec(x)) {
        // QA #304: EVERY declared component must be zero — an
        // explicit-zero `amount` beside a positive non-VND
        // `total` ({amount: 0, total: {amount: 2, currency:
        // "USD"}}) read as a zero fee and let net+tax through.
        const keys = ["amount", "value", "total"]
          .filter((key) => key in x);
        return keys.length > 0 &&
          keys.every((key) => isZero(x[key], depth + 1));
      }
      if (typeof x !== "string") return false;
      const s = x.trim().replace(/\s+/g, " ")
        .replace(/^(?:vnd|vnđ|₫|đ) ?/i, "")
        .replace(/ ?(?:vnd|vnđ|₫|đ)$/i, "")
        .replace(/^\+/, "");
      return /^0+(?:[.,]0+)?$/.test(s);
    };
    return isZero(v, 0) ? 0 : null;
  };
  // QA #303: an extra money component under any other name
  // (fee/serviceFee/customFeeService, discountAmount,
  // surchargeAmount, a tax* variant beside tax, or a conflicting
  // explicit total* such as totalFare) also means net+tax is not
  // the total. Only an explicit 0 lets net+tax through.
  for (const [key, value] of Object.entries(rec)) {
    const k = key.toLowerCase();
    if (["currency", "total", "netfare", "tax"].includes(k)) continue;
    if (!/(discount|surcharge|fee|charge|extra|addon|additional|tax|total)/.test(k)) continue;
    if (value !== undefined && value !== null &&
        nonNegative(value) !== 0) return 0;
  }
  const net = amount(rec.netFare);
  const tax = nonNegative(rec.tax);
  if (!net || tax === null) return 0;
  const sum = net + tax;
  return sum <= Number.MAX_SAFE_INTEGER ? sum : 0;
}

/** #171: QR instructions from one record, or null unless the QR URL
 *  is a valid https URL (no credentials) and the amount is positive. */
function instructionsFrom(
  rec: Rec, containers: Rec[],
): ProviderPaymentInstructions | null {
  const qrCodeUrl = str(rec.qrCodeUrl).trim();
  let url: URL;
  try {
    url = new URL(qrCodeUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname ||
      url.username || url.password || qrCodeUrl.length > 2048) {
    return null;
  }
  // #171: a non-VND currency declared beside paymentAmount (or on
  // an ancestor wrapper, QA #313) means the amount is not đồng —
  // no QR invite at that figure; the next candidate may still
  // carry a real VND instruction.
  if (currencyTainted(rec, containers)) return null;
  const paymentAmountVnd = amount(rec.paymentAmount);
  if (!paymentAmountVnd) return null;
  return {
    qrCodeUrl,
    bankCode: codeOrNull(rec.bankCode, 64),
    bankAccountNo: codeOrNull(rec.bankAccountNo, 64),
    bankAccountName: trimmedOrNull(rec.bankAccountName, 128),
    paymentCode: codeOrNull(rec.paymentCode, 128),
    paymentAmountVnd,
  };
}

/** #171 QA #297: a terminal status (paid-like or cancelled) in ANY
 *  candidate beats an ordinary status (PENDING_PAYMENT/CONFIRMING/
 *  HELD/DRAFT) in an earlier wrapper — firstNonBlank let a stale
 *  PENDING_PAYMENT on a placeholder data.booking hide DONE in the
 *  real booking behind it (second QR invite), and a HELD wrapper
 *  hide CANCELLED (dead draft reported held). Among terminal
 *  statuses the existing candidate order still decides, so a
 *  declared CANCELED stays visible over a later DONE and vice
 *  versa; with no terminal status the first declared one wins. */
function firstDeclaredStatus(
  values: unknown[],
  isTerminal: (s: string) => boolean,
): string {
  let first = "";
  for (const v of values) {
    const status = firstNonBlank(v);
    if (!status) continue;
    if (isTerminal(status)) return status;
    if (!first) first = status;
  }
  return first;
}

/**
 * #171: parse QR payment instructions from a book/order response.
 * Verified shape (dev 2026-12-16): the Order fields sit at the root;
 * nested booking/order/data wrappers are tolerated defensively.
 * Returns null when no candidate carries a valid https QR + amount.
 */
export function parsePaymentInstructions(
  body: unknown,
): ProviderPaymentInstructions | null {
  if (!isRec(body)) return null;
  const data = isRec(body.data) ? body.data : null;
  const candidates: unknown[] = [
    body, body.order, body.booking, ...bookingsRecs(body),
    ...bookingsRecs(body.order),
    field(body.order, "booking"),
    ...bookingsRecs(field(body.order, "booking")),
    ...bookingsRecs(body.booking),
    data, data?.order, data?.booking, ...bookingsRecs(data),
    ...bookingsRecs(data?.order),
    field(data?.order, "booking"),
    ...bookingsRecs(field(data?.order, "booking")),
    ...bookingsRecs(data?.booking),
  ];
  const containers = candidates.filter(isRec);
  for (const candidate of containers) {
    const parsed = instructionsFrom(candidate, containers);
    if (parsed) return parsed;
  }
  return null;
}

/** #171: paymentStatus from a GET /order/{id} body, or "". The
 *  Order object sits at the root (dev-verified); nested wrappers
 *  are tolerated like parsePaymentInstructions. */
function parseOrderPaymentStatus(body: unknown): string {
  if (!isRec(body)) return "";
  const data = isRec(body.data) ? body.data : null;
  const candidates: unknown[] = [
    body, body.order, body.booking, ...bookingsRecs(body),
    ...bookingsRecs(body.order),
    field(body.order, "booking"),
    ...bookingsRecs(field(body.order, "booking")),
    ...bookingsRecs(body.booking),
    data, data?.order, data?.booking, ...bookingsRecs(data),
    ...bookingsRecs(data?.order),
    field(data?.order, "booking"),
    ...bookingsRecs(field(data?.order, "booking")),
    ...bookingsRecs(data?.booking),
  ];
  const declared = firstDeclaredStatus(
    candidates.filter(isRec).map((c) => c.paymentStatus),
    (s) => isPaidStatus(s) || CANCELLED_RE.test(s));
  // #171: a terminal declared status (paid-like/cancelled) stands;
  // an ordinary one (PENDING_PAYMENT/CONFIRMING) does not hide
  // paid evidence — a bookings[0] (or wrapper) isPaidFull:true is
  // terminal evidence (QA #297 class), and returning the ordinary
  // status handed back a scannable QR for an already-paid order.
  // Only a definite true counts; a false/garbage invents nothing.
  if (declared && (isPaidStatus(declared) ||
      CANCELLED_RE.test(declared))) return declared;
  for (const candidate of candidates) {
    if (!isRec(candidate)) continue;
    if (boolOrUndefined(candidate.isPaidFull) === true) return "DONE";
  }
  return declared;
}

function firstRec(...values: unknown[]): Rec {
  for (const v of values) if (isRec(v)) return v;
  return {};
}

/** #171: every contentful record in a `bookings[]` array. The
 *  spec's Order object carries `bookings[]`
 *  (docs/airdata-adapter.md §3) and the book response IS that
 *  Order, but the parse only read data/booking/order/root
 *  wrappers: a bookingCode/PNR/bookingStatus/isPaidFull sitting
 *  only in bookings[0] was dropped — book went UNKNOWN (never
 *  re-sent, support-only) despite a visible QR, or the paid/held
 *  evidence vanished and a second QR payment was invited. A
 *  contentless entry (null/{}) is no data and must not block a
 *  later entry or the root/body fallback. Nor may a contentful
 *  but placeholder/garbage first entry ({bookingCode:"N/A",
 *  pnr:"UNKNOWN", paymentStatus:"N/A"}) hide the real code/PNR/
 *  paid/cancelled/QR evidence in a later entry — every entry is
 *  a candidate, in order, and the per-field placeholder/garbage
 *  filters fall through to the next one. */
function field(v: unknown, key: string): unknown {
  return isRec(v) ? v[key] : undefined;
}

function bookingsRecs(v: unknown, depth = 0): Rec[] {
  if (!isRec(v) || depth > 3) return [];
  // #171: the spec's Booking also carries `roundtripBooking`
  // (singular return leg) and `multiCityBookings[]`
  // (docs/airdata-adapter.md §3.3) — nested booking records peer
  // of `bookings[]`. Reading only `bookings[]` hid a
  // bookingCode/PNR/timeHold/isPaidFull/CANCELLED/QR sitting only
  // on the return/multi-city leg: book UNKNOWN, retrieve
  // inconclusive, held evidence lost after QR, or a QR invite
  // for a dead/paid leg. Secondary legs come after `bookings[]`
  // entries so the primary record still wins per-field; nested
  // legs inside an entry are candidates too (depth-capped).
  const out: Rec[] = [];
  // QA #299: swapped cardinality (a lone record where the spec
  // says `bookings[]`/`multiCityBookings[]`, or an array where it
  // says singular `roundtripBooking`) was dropped entirely —
  // same class as scalar `supplierPNRs` (QA #292). Normalize
  // every key to a candidate list; empty/placeholder entries
  // still fall through per-field and invent nothing.
  for (const key of ["bookings", "multiCityBookings",
    "roundtripBooking"] as const) {
    const raw = v[key];
    const entries = Array.isArray(raw) ? raw : [raw];
    for (const entry of entries) {
      if (!isRec(entry) || Object.keys(entry).length === 0) continue;
      out.push(entry, ...bookingsRecs(entry, depth + 1));
    }
  }
  return out;
}

/** First record with actual content; an empty wrapper is no data. */
function firstContentRec(...values: unknown[]): Rec {
  for (const v of values) {
    if (isRec(v) && Object.keys(v).length > 0) return v;
  }
  return {};
}

/** #171: first non-blank string, trimmed. A whitespace-only value
 *  is truthy, so `str(a) || str(b)` let a blank bookingCode /
 *  status / paymentStatus / timeHold block the real fallback in
 *  root/body (same class as the whitespace-PNR hole, QA #280) and
 *  stored padded codes that retrieve could never match. */
function firstNonBlank(...values: unknown[]): string {
  for (const v of values) {
    const s = str(v).trim();
    if (s && !isPlaceholder(s)) return s;
  }
  return "";
}

/** #171: first usable identifier candidate, or null. bookingCode /
 *  PNR were string-only while orderId and the bank/payment codes
 *  already accepted numbers: a numeric bookingCode parsed to null,
 *  so book went UNKNOWN (the draft may exist — never re-sent,
 *  support-only) and retrieve stayed inconclusive, losing the QR;
 *  a numeric PNR/supplierPNRs entry was dropped, missing the held
 *  state after payment. codeOrNull rules apply (positive safe
 *  integer -> decimal string; 0/negative/fraction/unsafe/overlong/
 *  placeholder falls through to the next candidate). */
function firstCode(max: number, ...values: unknown[]): string | null {
  for (const v of values) {
    const s = codeOrNull(v, max);
    if (s) return s;
  }
  return null;
}

/** #171: provider paymentStatus values that mean the money was
 *  already taken (mirror of notify.isProviderPaidStatus; DONE is
 *  the Airdata Order enum's paid state). The booking paymentStatus
 *  is a free string, so the full-payment spellings count too —
 *  PAID_FULL/FULLY_PAID/SUCCESSFUL/PAYMENT_SUCCESS(FUL) and the
 *  symmetric PAYMENT_PAID/PAYMENT_COMPLETE(D)/PAYMENT_DONE and
 *  the canonical PAID_IN_FULL/PAYMENT_IN_FULL and the gateway
 *  settlement spellings SETTLED/PAYMENT_SETTLED/FULLY_SETTLED (any
 *  separator) read as unpaid invited a second QR scan for money
 *  already taken. PAID_PARTIAL stays unpaid: part payment is not
 *  enough. Keep every mirror (notify/hold/api/web + SQL) in step. */
const PAID_STATUS_RE = /^(PAID|PAID[_\s-]+(IN[_\s-]+)?FULL|FULLY[_\s-]+(PAID|SETTLED)|SUCCESS|SUCCESSFUL|PAYMENT[_\s-]+(SUCCESS(FUL)?|PAID|COMPLETED|COMPLETE|DONE|SETTLED|IN[_\s-]+FULL)|COMPLETED|COMPLETE|DONE|SETTLED)$/;
const isPaidStatus = (s: string): boolean =>
  PAID_STATUS_RE.test(s.trim().toUpperCase());

/** #171: a definite boolean, or undefined for garbage. The spec's
 *  BookingInfo.isPaidFull may arrive as boolean/"true"/1; a string
 *  "false"/0 is a definite false, anything else is no data and the
 *  next candidate counts. */
function boolOrUndefined(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (v === 1) return true;
  if (v === 0) return false;
  const s = str(v).trim().toLowerCase();
  if (s === "true") return true;
  if (s === "false") return false;
  return undefined;
}

/** #171: canonical flight-number digits, or "" when the value is
 *  no flight number. Search/snapshot and retrieve need not agree
 *  on the airline designator ("9G855" vs "855", "VN210" vs "210"):
 *  taking every digit turned the former into "9855", so the
 *  post-QR cross-check mismatched forever and PNR/timeHold never
 *  reconciled. A two-character designator containing a letter is
 *  stripped; a purely numeric string must be a positive integer
 *  (QA #286: "0"/"-1"/"855.5" are garbage, not flights). */
function flightDigits(raw: unknown): string {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : "";
  }
  // Spaces go ("9G 855"); a separator only between designator and
  // digits ("9G-855", "9G/855") — a leading sign stays for the
  // garbage check. QA #287: other separators fell through to
  // digit extraction ("9G/855" -> "9855", "9G/0" invented "90").
  const text = str(raw).trim().toUpperCase().replace(/\s/g, "")
    .replace(/^([A-Z0-9]{2})[^A-Z0-9]+(\d)/, "$1$2");
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text) &&
      !/^\d+$/.test(text)) {
    return "";
  }
  const designated = /^(?:[A-Z][A-Z0-9]|[0-9][A-Z])(\d+)[A-Z]*$/.exec(text);
  const digits = designated ? designated[1] : text.replace(/\D/g, "");
  return digits.replace(/^0+/, "");
}

/** Defensive parse of book/retrieve responses (spec leaves them as
 *  `object`; shape below is the 2026-12-14 runtime shape). */
export function parseBookingResponse(body: unknown): ParsedBooking | null {
  if (!isRec(body)) return null;
  // QA #292: the QR instructions parse already tolerates an `order`
  // wrapper (body.order / data.order — the book response IS the
  // Airdata Order), but this parse did not: {order:{bookingCode,…}}
  // returned null, so book went UNKNOWN and retrieve stayed
  // inconclusive, losing the QR the instructions had found. `order`
  // is a wrapper peer of `booking`; body stays the last fallback.
  const root = firstRec(body.data, body.booking, body.order, body);
  const dataRec = isRec(body.data) ? body.data : undefined;
  // #171: bookings[0] is a booking candidate peer of the singular
  // `booking` wrapper (Order.bookings[] in the spec); the Order
  // record itself stays a fallback for its paymentStatus/QR-side
  // fields when the booking record is bookings[0].
  const orderRec = firstRec(root.order, body.order, dataRec?.order, root);
  // QA #296: bookings[] may also sit under a singular `booking`
  // wrapper (booking.bookings[], data.booking.bookings[],
  // order.booking.bookings[]) — those entries are candidates too,
  // or real code/PNR/paid/QR evidence there stays invisible.
  const bookingEntries: Rec[] = [
    ...bookingsRecs(root), ...bookingsRecs(root.order),
    ...bookingsRecs(field(root.order, "booking")),
    ...bookingsRecs(root.booking),
    ...bookingsRecs(body), ...bookingsRecs(body.order),
    ...bookingsRecs(field(body.order, "booking")),
    ...bookingsRecs(body.booking),
    ...bookingsRecs(dataRec), ...bookingsRecs(dataRec?.order),
    ...bookingsRecs(field(dataRec?.order, "booking")),
    ...bookingsRecs(dataRec?.booking),
  ];
  const booking = firstContentRec(
    root.booking, ...bookingEntries, root.order, root, body);
  // #171: every bookings[] entry is a candidate source (see
  // bookingsRecs); root/order/body stay the last fallbacks.
  // A singular `booking` wrapper is a candidate too, wherever it
  // sits: with a `data` wrapper present, root=data and a real
  // body.booking / order.booking / data.order.booking record was
  // never read — parse returned null (book UNKNOWN, retrieve
  // inconclusive, QR/PNR lost) even though the QR parse could
  // see body.booking. The specific booking records precede the
  // generic root wrapper so a DONE inside the booking is not
  // hidden by a PENDING_PAYMENT on the data wrapper; placeholder
  // fields still fall through to the next candidate.
  const bookingWrappers: unknown[] = [
    root.booking, body.booking, dataRec?.booking,
    field(root.order, "booking"), field(body.order, "booking"),
    field(dataRec?.order, "booking"),
  ];
  const sources: Rec[] = [...new Set(
    [...bookingWrappers, ...bookingEntries, booking, root, orderRec, body]
      .filter(isRec))];
  const bookingCode = firstCode(
    128, ...sources.map((s) => s.bookingCode));
  if (!bookingCode) return null;
  // #171 QA #280/#281: a whitespace-only PNR candidate is no PNR —
  // trim every candidate from BOTH booking and root and fall through
  // to the next source instead of reporting held (and storing
  // blanks) on a padded/empty locator, or missing a real root PNR
  // behind blank booking candidates.
  // #171: body is the last fallback for bookingCode/orderId/
  // timeHold; status/paymentStatus/PNR must consult it too — a
  // PAID/CANCELLED/PNR sitting at body level behind a data/booking
  // wrapper was dropped, inviting a second QR payment or missing
  // the held state.
  // QA #292: a scalar supplierPNRs (one string/number, not an
  // array) was dropped entirely, missing the held state; it counts
  // as one candidate and codeOrNull still filters garbage.
  const supplierPnrs = (v: unknown): unknown[] =>
    Array.isArray(v) ? v : [v];
  const pnrCandidates: unknown[] = sources.flatMap((s) => [
    s.pnr, s.recordLocatorBookingCode, ...supplierPnrs(s.supplierPNRs),
  ]);
  const pnr = firstCode(64, ...pnrCandidates);
  // #171: a garbage timeHold ("N/A", "not-a-date") is non-blank, so
  // firstNonBlank let it win and dropped the real deadline in
  // root/body; and Date() parses "123" as the year 123, inventing a
  // deadline millennia off. Only an ISO-date candidate that parses
  // counts, tried booking -> root -> body; none valid stays null.
  // #171 QA #283: Date() also ROLLS OVER nonexistent calendar dates
  // ("2027-02-30" -> Mar 2, "2027-04-31" -> May 1), inventing a
  // deadline later than the provider sent — the Y-M-D part must be
  // a real calendar date (checked in UTC, independent of any offset
  // suffix) before the candidate counts.
  // #171: a naive timeHold (no offset — "2027-01-01T19:00:00", the
  // space form, or date-only) was parsed by Date() in the SERVER's
  // timezone: on a UTC container a 19:00 Vietnam wall-clock deadline
  // stored as 19:00Z = 02:00 VN next day, 7h after the airline's
  // real hold expiry, and the result changed with the deploy TZ.
  // Airdata is a Vietnam provider (partner: timeHold defaults per
  // airline), so a naive value is Asia/Ho_Chi_Minh wall time
  // (+07:00, no DST) — pinned explicitly. Offset/Z forms keep their
  // declared instant; an overflowing time (24:00, 19:60) is garbage
  // like a nonexistent date and falls through to the next candidate.
  let holdUntil: string | null = null;
  for (const raw of sources.map((s) => s.timeHold)) {
    const candidate = str(raw).trim();
    const datePart = /^(\d{4})-(\d{2})-(\d{2})/.exec(candidate);
    if (!datePart) continue;
    const [year, month, day] = datePart.slice(1).map(Number);
    const calendar = new Date(Date.UTC(year, month - 1, day));
    if (calendar.getUTCFullYear() !== year ||
        calendar.getUTCMonth() !== month - 1 ||
        calendar.getUTCDate() !== day) continue;
    const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2}|[+-]\d{2})?$/i
      .exec(candidate);
    // QA #305: a non-ISO suffix ("2027-01-01 7:00 PM",
    // "2027-01-01/19:00:00") still reached Date() and parsed in
    // the server TZ — the same TZ-dependent deadline, other
    // spelling. Only the ISO shape counts; anything else is
    // garbage and falls through. The offset is rebuilt in
    // +HH:MM form because Date() rejects the hour-only "+07"
    // the regex accepts, which dropped a declared deadline.
    if (!iso) continue;
    const [, date, hh, mm, ss, frac, offset] = iso;
    if (hh !== undefined &&
        (Number(hh) > 23 || Number(mm) > 59 ||
          (ss !== undefined && Number(ss) > 59))) continue;
    const zone = !offset ? "+07:00"
      : /^[zZ]$/.test(offset) ? "Z"
      : offset.length === 3 ? `${offset}:00`
      : offset.length === 5
        ? `${offset.slice(0, 3)}:${offset.slice(3)}`
        : offset;
    const normalized = `${date}T${hh ?? "00"}:${mm ?? "00"}:` +
      `${ss ?? "00"}${frac ?? ""}${zone}`;
    const parsed = new Date(normalized);
    if (!Number.isNaN(parsed.getTime())) {
      holdUntil = parsed.toISOString();
      break;
    }
  }
  // #171 QA #281: an empty nested record/array is no data — it must
  // not block the real root fallback (same class as blank strings).
  const recList = (v: unknown): Rec[] =>
    (Array.isArray(v) ? v : [v]).filter(isRec);
  // QA #302: pricingInfo as a lone-element array (swapped
  // cardinality, QA #299 class) was dropped at both levels,
  // losing price-mismatch detection; every entry is a candidate.
  const pricingRecs = sources.flatMap((s) => recList(s.pricingInfo));
  // #171: spec §3.3 puts pricingInfo {currency, netFare, tax,
  // total} on each paxLists[] passenger, not (only) on the
  // booking — a retrieve carrying per-passenger pricing but no
  // paymentAmount/totalAmountToBePaid parsed fareTotalVnd=null,
  // losing price-mismatch detection after QR payment. Sum one
  // source's passengers only when EVERY passenger carries a
  // positive VND total: a partial sum understates the fare and
  // would invent a price delta, so an incomplete/garbage source
  // falls through to the next candidate / priceHold.
  let paxFareTotal = 0;
  for (const raw of sources.map((s) => s.paxLists)) {
    const pax = recList(raw);
    if (!pax.length) continue;
    let sum = 0;
    let complete = true;
    for (const p of pax) {
      const pricing = recList(p.pricingInfo).find(
        (r) => pricingTotal(r) > 0 && recCurrencyIsVnd(r)) ?? null;
      const total = pricing ? pricingTotal(pricing) : 0;
      if (!total || !pricing || !recCurrencyIsVnd(pricing)) {
        complete = false;
        break;
      }
      sum += total;
    }
    if (complete && sum > 0 && sum <= Number.MAX_SAFE_INTEGER) {
      paxFareTotal = sum;
      break;
    }
  }
  // #171: amounts may arrive as numeric strings (as the QR amount
  // can); a string/negative/sub-đồng paymentAmount must not hide
  // the fare total — bookedTotal/priceDelta drive price-mismatch
  // detection after payment.
  // #171 QA #284: body is the last fallback here too — fare/pax/
  // itinerary fields sitting at body level behind a data/booking
  // wrapper were dropped, losing price-mismatch and schedule-change
  // detection after payment.
  // #171: the same declared-currency guard as the QR parse — a
  // source declaring USD beside paymentAmount/totalAmountToBePaid/
  // priceHold contributes no đồng total; later sources still count.
  const sourceAmount = (key: string): number =>
    sources.reduce(
      (acc, s) => acc ||
        (currencyTainted(s, sources) ? 0 : amount(s[key])),
      0);
  const fareTotal =
    sourceAmount("paymentAmount") ||
    sourceAmount("totalAmountToBePaid") ||
    // #171: booking-level pricingInfo carries a currency too —
    // only a VND/blank/placeholder one lets its total count as
    // đồng; a USD total falls through to the pax sum / priceHold
    // instead of inventing an 80đ fare (per-passenger pricingInfo
    // already had this guard).
    // QA #313 note: pricingInfo carries its OWN currency field
    // (spec §3.3); absent = VND. An ancestor/record currency
    // beside paymentAmount does not taint it — slice 9d56cbd
    // pins the VND pricingInfo total winning over a USD 80.
    pricingRecs.reduce(
      (acc, s) => acc || (recCurrencyIsVnd(s)
        ? pricingTotal(s) : 0), 0) ||
    paxFareTotal ||
    sourceAmount("priceHold");
  // #171: a non-empty but contentless array is still no data —
  // paxLists [null] counted as one passenger and hid the real root
  // list, itineraries [{segments: []}] yielded no flight numbers
  // and hid the real root/body schedule, losing passenger and
  // schedule-change checks after QR payment. Count only record
  // passengers; take flight numbers from the first source that
  // actually yields some.
  // #171: swapped cardinality (QA #299 class) on the cross-check
  // fields too — a lone record for paxLists/itineraries/segments
  // (one passenger, one leg, one segment) was dropped, so
  // passengerCount/flightNumbers came back empty and retrieve
  // silently skipped the passenger/flight mismatch checks after
  // QR payment. Normalize to a candidate list; contentless
  // records still fall through to the next source.
  let passengerCount: number | null = null;
  for (const raw of sources.map((s) => s.paxLists)) {
    const count = recList(raw).length;
    if (count) { passengerCount = count; break; }
  }
  let flightNumbers: string[] = [];
  for (const raw of sources.map((s) => s.itineraries)) {
    const found: string[] = [];
    for (const it of recList(raw)) {
      const segments = recList(it.segments);
      for (const s of segments.filter(isRec)) {
        // #171: flightDigits handles numeric flightNumber (855),
        // designator forms ("9G855") and garbage ("0"/"-1") alike.
        let digits = "";
        for (const raw of [s.flightNumber, s.flightNOP]) {
          digits = flightDigits(raw);
          if (digits) break;
        }
        if (digits) found.push(digits);
      }
    }
    if (found.length) { flightNumbers = found; break; }
  }
  // #171: a numeric orderId of 0/negative/fraction (or the string
  // "0") is no id — it used to win over the real root/body id, so
  // retrieve called GET /order/0 and lost the QR instructions.
  // Only a positive integer (number or numeric string) or an
  // alphanumeric code counts; other candidates fall through.
  // QA #286: "5.0"/"+777"/"1e5" still won verbatim (GET
  // /order/5.0 loses the QR the same way) — a purely numeric
  // string counts only as plain digits, canonicalized without
  // leading zeros; signed/decimal/exponent forms are no id.
  let orderId: string | null = null;
  for (const raw of sources.map((s) => s.orderId)) {
    if (typeof raw === "number") {
      orderId = Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null;
    } else {
      const s = trimmedOrNull(raw, 128);
      if (!s || isPlaceholder(s)) {
        orderId = null;
      } else if (/^\d+$/.test(s)) {
        orderId = s.replace(/^0+/, "") || null;
      } else if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) {
        orderId = null;
      } else {
        orderId = s;
      }
    }
    if (orderId) break;
  }
  return {
    bookingCode,
    // QA #292: the spec names the field bookingStatus/statusCode
    // (BookingInfo/Booking, docs/airdata-adapter.md §3.3), not
    // status — a CANCELLED sitting only there was invisible, so a
    // dead draft could still invite a QR payment / report held.
    status: firstDeclaredStatus(
      sources.flatMap((s) => [s.status, s.bookingStatus, s.statusCode]),
      (s) => CANCELLED_RE.test(s)),
    paymentStatus: (() => {
      const declared = firstDeclaredStatus(
        sources.map((s) => s.paymentStatus),
        (s) => isPaidStatus(s) || CANCELLED_RE.test(s));
      // #171: a terminal declared status (paid-like/cancelled)
      // stands — CANCELED + isPaidFull stays CANCELED so support
      // sees the paid-then-cancelled order.
      if (declared && (isPaidStatus(declared) ||
          CANCELLED_RE.test(declared))) return declared;
      // #171: paymentStatus is an Order field; a booking retrieve
      // carries BookingInfo.isPaidFull instead (spec §3.3), which
      // nothing read — isPaidFull:true left a paid QR order
      // looking unpaid (second QR invite, no provider-paid
      // notice/support state), including behind an ordinary
      // declared PENDING_PAYMENT/CONFIRMING on another wrapper
      // (terminal evidence beats ordinary, QA #297 class). Any
      // definite true wins, like parseOrderPaymentStatus: a false
      // on an earlier candidate (booking/bookings[0], possibly a
      // partial/stale leg) must not hide a true on a later one —
      // the same payload suppressed the QR in retrieve's order
      // lookup but invited a second payment from book (QA #298).
      // False/garbage alone invents nothing and the ordinary
      // declared status stands.
      for (const raw of sources.map((s) => s.isPaidFull)) {
        if (boolOrUndefined(raw) === true) return "DONE";
      }
      return declared;
    })(),
    paymentInstructions: parsePaymentInstructions(body),
    orderId,
    pnr,
    holdUntil,
    fareTotalVnd: fareTotal > 0 ? Math.round(fareTotal) : null,
    passengerCount,
    flightNumbers,
  };
}

/** #171: provider says the booking is dead (cancelled/rejected/
 *  failed) — same test on book and retrieve, never invite payment.
 *  bookingStatus is a free string with no enum (adapter §3.3), so
 *  the other dead spellings count too: an EXPIRED hold, a VOIDED
 *  ticket or a REFUNDED/REFUND_PENDING payment is just as dead —
 *  matching only cancel/reject/fail reported it awaiting-payment
 *  with a scannable QR (or held, behind a stale HELD wrapper).
 *  QA #306: live near-spellings are not dead — EXPIRING_SOON is
 *  still payable, VOIDABLE/REFUNDABLE/NON_REFUNDABLE describe a
 *  live ticket's terms, not its death. Same for CANCELLABLE /
 *  CANCELABLE / NON_CANCELLABLE; CANCELLED/CANCELLATION stay dead.
 *  QA #307: the noun forms CANCELLABILITY / REFUNDABILITY /
 *  VOIDABILITY are the same live terms, not a death either. */
const CANCELLED_RE =
  /cancel(?!l?ab(?:le|ility))|reject|fail|expir(?!ing)|void(?!ab(?:le|ility))|(?<!non[-_ ]?)refund(?!ab(?:le|ility))/i;

/** #171: normalize provider paymentStatus for storage/display.
 *  Separator runs canonicalize to "_" ("Payment Success" ->
 *  PAYMENT_SUCCESS) so the SQL PAID-like mirrors match what the
 *  TS regexes accepted. */
export function normalizePaymentStatus(v: string): string | null {
  const s = v.trim().toUpperCase().replace(/[\s_-]+/g, "_");
  return s ? s.slice(0, 64) : null;
}

export class AirdataDevBookProvider {
  constructor(
    private config: AirdataConfig,
    private fetchFn: typeof fetch = fetch,
  ) {}

  private async request(
    path: string,
    init: RequestInit = {},
  ): Promise<{ status: number; body: unknown }> {
    const res = await this.fetchFn(`${this.config.baseUrl}${path}`, {
      ...init,
      headers: {
        Accept: "application/json",
        "User-Agent": AIRDATA_USER_AGENT,
        "ad-api-key": this.config.apiKey,
        // Book requires Origin/Referer (400 "domain must be a
        // string" without them, 2026-12-14); harmless on retrieve.
        Origin: this.config.origin,
        Referer: this.config.referer,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }

  private totals(
    parsed: ParsedBooking,
    input: Pick<AirdataBookInput, "orderTotalVnd" | "serviceFeeVnd">,
  ): { bookedTotalVnd: number | null; priceDeltaVnd: number | null } {
    if (parsed.fareTotalVnd === null) {
      return { bookedTotalVnd: null, priceDeltaVnd: null };
    }
    // Provider total is fare-only; order total adds our service fee.
    const bookedTotalVnd = parsed.fareTotalVnd + input.serviceFeeVnd;
    return { bookedTotalVnd, priceDeltaVnd: bookedTotalVnd - input.orderTotalVnd };
  }

  async book(input: AirdataBookInput): Promise<AirdataBookOutcome> {
    let payload: Rec;
    try {
      payload = buildBookRequest(input);
    } catch {
      // No snapshot (e.g. order created in fake mode, worker switched
      // to airdata-dev): never guess an itinerary — UNKNOWN/support.
      return { kind: "unknown", reason: "MISSING_PROVIDER_SNAPSHOT" };
    }
    let status: number;
    let body: unknown;
    try {
      ({ status, body } = await this.request("/flights/book", {
        method: "POST",
        body: JSON.stringify(payload),
      }));
    } catch {
      // Lost response: the draft may exist. UNKNOWN — never re-send.
      return { kind: "unknown", reason: "BOOK_RESPONSE_LOST" };
    }
    if (status >= 400 && status < 500 && status !== 429) {
      return { kind: "rejected", reason: `AIRDATA_BOOK_REJECTED_${status}` };
    }
    if (status !== 200 && status !== 201) {
      return { kind: "unknown", reason: `AIRDATA_BOOK_HTTP_${status}` };
    }
    const parsed = parseBookingResponse(body);
    if (!parsed) {
      return { kind: "unknown", reason: "BOOK_RESPONSE_UNPARSEABLE" };
    }
    // #171: mirror retrieve — a 200 whose status/paymentStatus says
    // cancelled/rejected/failed is a dead draft, never an invitation
    // to scan its QR (or a held PNR). Keep bookingCode/paymentStatus
    // so PAID-then-cancelled stays visible to support.
    if (CANCELLED_RE.test(`${parsed.status} ${parsed.paymentStatus}`)) {
      return {
        kind: "rejected", reason: "AIRDATA_BOOK_CANCELLED",
        bookingCode: parsed.bookingCode,
        paymentStatus: normalizePaymentStatus(parsed.paymentStatus),
      };
    }
    // #171: partner (2026-12-15) — after payment hold/issue gives a
    // PNR at once, timeHold defaults per airline. A PNR alone means
    // held; a missing/unparseable timeHold stays holdUntil=null
    // (never invented) instead of dropping the PNR as awaiting.
    const held = Boolean(parsed.pnr);
    return {
      kind: held ? "held" : "awaiting-payment",
      bookingCode: parsed.bookingCode,
      paymentStatus: normalizePaymentStatus(parsed.paymentStatus),
      // #171: already paid (e.g. isPaidFull) — no scannable QR.
      paymentInstructions: isPaidStatus(parsed.paymentStatus)
        ? null : parsed.paymentInstructions,
      pnr: parsed.pnr,
      holdUntil: parsed.holdUntil,
      ...this.totals(parsed, input),
    };
  }

  async retrieve(
    bookingCode: string,
    input: Pick<AirdataBookInput, "orderTotalVnd" | "serviceFeeVnd"> & {
      expectedPassengerCount?: number;
      expectedFlightNumbers?: string[];
    },
  ): Promise<AirdataRetrieveResult> {
    const sourceVersion = Date.now();
    const inconclusive = (reason: string): AirdataRetrieveResult => ({
      found: false, kind: "inconclusive", bookingCode: null,
      paymentStatus: null, paymentInstructions: null, pnr: null,
      holdUntil: null, bookedTotalVnd: null, priceDeltaVnd: null,
      reason, sourceVersion,
    });
    // #171: a legacy stored code may be padded/blank (pre-trim
    // parse); trim before the call and never query a blank code.
    const code = bookingCode.trim();
    if (!code) return inconclusive("RETRIEVE_BLANK_BOOKING_CODE");
    let status: number;
    let body: unknown;
    try {
      ({ status, body } = await this.request(
        `/flights/booking/${encodeURIComponent(code)}?source=BOOKING`,
      ));
    } catch {
      return inconclusive("RETRIEVE_RESPONSE_LOST");
    }
    if (status !== 200) return inconclusive(`RETRIEVE_HTTP_${status}`);
    const parsed = parseBookingResponse(body);
    if (!parsed) return inconclusive("RETRIEVE_UNPARSEABLE");
    // Cross-check against what we booked: a mismatch means this is
    // not (only) our booking — inconclusive, never overwrite.
    if (input.expectedPassengerCount !== undefined &&
        parsed.passengerCount !== null &&
        parsed.passengerCount !== input.expectedPassengerCount) {
      return inconclusive("RETRIEVE_PASSENGER_MISMATCH");
    }
    if (input.expectedFlightNumbers?.length && parsed.flightNumbers.length) {
      // Same canonicalization as the parsed side: snapshot "9G855"
      // must match retrieve "855" (and vice versa), not "9855".
      const expected = input.expectedFlightNumbers
        .map((n) => flightDigits(n))
        .filter(Boolean);
      if (expected.length &&
          !expected.every((n) => parsed.flightNumbers.includes(n))) {
        return inconclusive("RETRIEVE_FLIGHT_MISMATCH");
      }
    }
    if (CANCELLED_RE.test(`${parsed.status} ${parsed.paymentStatus}`)) {
      return {
        found: true, kind: "rejected", bookingCode: parsed.bookingCode,
        paymentStatus: normalizePaymentStatus(parsed.paymentStatus),
        paymentInstructions: null,
        pnr: null, holdUntil: null, bookedTotalVnd: null,
        priceDeltaVnd: null, reason: "AIRDATA_BOOKING_CANCELLED",
        sourceVersion,
      };
    }
    // #171: partner (2026-12-15) — after payment hold/issue gives a
    // PNR at once, timeHold defaults per airline. A PNR alone means
    // held; a missing/unparseable timeHold stays holdUntil=null
    // (never invented) instead of dropping the PNR as awaiting.
    const held = Boolean(parsed.pnr);
    // #171: the booking retrieve carries no QR fields, only orderId;
    // GET /order/{orderId} returns the same QR/bank fields as book
    // (verified dev 2026-12-16). A failed order read must NOT fail
    // the retrieve — instructions just stay null and the stored QR
    // (from book) is kept by the caller.
    let paymentInstructions = isPaidStatus(parsed.paymentStatus)
      ? null : parsed.paymentInstructions;
    let paymentStatus = parsed.paymentStatus;
    if (!held && parsed.orderId) {
      paymentInstructions = null;
      try {
        const order = await this.request(
          `/order/${encodeURIComponent(parsed.orderId)}`,
        );
        if (order.status === 200) {
          paymentInstructions = parsePaymentInstructions(order.body);
          // #171: the Order lookup is the payment authority, but
          // only its QR fields were read — paymentStatus DONE
          // (QR scanned, PNR not back yet) was dropped, so the
          // order stayed awaiting-payment WITH a fresh QR inviting
          // a second payment, and Order CANCELED was dropped too.
          // A paid/cancelled Order status wins over the booking's;
          // an ordinary one (PENDING_PAYMENT/CONFIRMING) only fills
          // a blank, and a paid booking status is never downgraded.
          const orderStatus = parseOrderPaymentStatus(order.body);
          if (orderStatus && (isPaidStatus(orderStatus) ||
              CANCELLED_RE.test(orderStatus) || !paymentStatus)) {
            if (!(isPaidStatus(paymentStatus) &&
                !isPaidStatus(orderStatus) &&
                !CANCELLED_RE.test(orderStatus))) {
              paymentStatus = orderStatus;
            }
          }
          if (CANCELLED_RE.test(paymentStatus)) {
            return {
              found: true, kind: "rejected",
              bookingCode: parsed.bookingCode,
              paymentStatus: normalizePaymentStatus(paymentStatus),
              paymentInstructions: null,
              pnr: null, holdUntil: null, bookedTotalVnd: null,
              priceDeltaVnd: null, reason: "AIRDATA_BOOKING_CANCELLED",
              sourceVersion,
            };
          }
          // Already paid: never hand back a scannable QR.
          if (isPaidStatus(paymentStatus)) paymentInstructions = null;
        }
      } catch {
        paymentInstructions = null;
      }
    }
    return {
      found: true,
      kind: held ? "held" : "awaiting-payment",
      bookingCode: parsed.bookingCode,
      paymentStatus: normalizePaymentStatus(paymentStatus),
      paymentInstructions,
      pnr: parsed.pnr,
      holdUntil: parsed.holdUntil,
      ...this.totals(parsed, input),
      reason: null,
      sourceVersion,
    };
  }
}
