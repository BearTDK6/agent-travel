/* eslint-disable @typescript-eslint/no-explicit-any -- test JSON bodies */
/**
 * #162: Airdata dev book/retrieve in the worker — sanitized
 * fixtures + mock fetch/DB only (no real key/fareValue, no network).
 */
import { describe, expect, it } from "vitest";
import {
  AirdataDevBookProvider,
  buildBookRequest,
  normalizePaymentStatus,
  parseBookingResponse,
  parsePaymentInstructions,
  type AirdataBookInput,
} from "../src/airdata.js";
import {
  airdataHoldProvider,
  processOnce,
  type Db,
  type DbClient,
} from "../src/hold.js";
import { resolveAirdataConfig } from "../src/provider-mode.js";

const CONFIG = resolveAirdataConfig({
  PROVIDER_MODE: "airdata-dev",
  AIRDATA_API_KEY: "test-key-not-real",
  AIRDATA_ORIGIN: "https://example.test",
  AIRDATA_REFERER: "https://example.test/",
});

const SNAPSHOT = {
  provider: "airdata-dev",
  flightType: "RT",
  fareTotalVnd: 1940362,
  itineraries: [
    {
      source: "9G", clientId: "SPA", airline: "9G", itineraryId: "1",
      fareBreakdowns: [{
        paxType: "ADULT", netFare: 349000, tax: 621181, total: 970181,
        fareValue: "test-fare-token-not-real",
      }],
      segments: [{
        leg: 1, airline: "9G", departure: "HAN", arrival: "SGN",
        departureTime: "2026-12-21T01:30:00.000Z",
        arrivalTime: "2026-12-21T03:40:00.000Z",
        flightNumber: "855", bookingClass: "A", segmentValue: "seg-1",
        status: "NN",
      }],
      paxssr: [], paxSeat: [],
    },
    {
      source: "9G", clientId: "SPA", airline: "9G", itineraryId: "2",
      fareBreakdowns: [{
        paxType: "ADULT", netFare: 349000, tax: 621181, total: 970181,
        fareValue: "test-fare-token-not-real",
      }],
      segments: [{
        leg: 1, airline: "9G", departure: "SGN", arrival: "HAN",
        departureTime: "2026-12-24T02:25:00.000Z",
        arrivalTime: "2026-12-24T04:35:00.000Z",
        flightNumber: "824", bookingClass: "A", segmentValue: "seg-2",
        status: "NN",
      }],
      paxssr: [], paxSeat: [],
    },
  ],
};

const INPUT: AirdataBookInput = {
  snapshot: SNAPSHOT,
  passengers: [{
    type: "ADT", firstName: "Van A", lastName: "Nguyen",
    dateOfBirth: "1990-01-01", associatedAdultIndex: null,
  }],
  contact: { name: "Nguyen Van A", email: "a@example.com", phone: "0900000000" },
  orderTotalVnd: 1940362 + 50000,
  serviceFeeVnd: 50000,
};

const DRAFT_RESPONSE = {
  bookingCode: "DRAFT-TEST1",
  status: "DRAFT",
  paymentStatus: "PENDING_PAYMENT",
  paymentAmount: 1940362,
  timeHold: null,
  supplierPNRs: null,
  recordLocatorBookingCode: null,
  pricingInfo: { netFare: 698000, tax: 1242362, total: 1940362 },
  paxLists: [{ firstName: "Van A", lastName: "Nguyen", title: "MR", paxType: "ADULT" }],
  itineraries: [
    { segments: [{ flightNumber: "855", status: "NN" }] },
    { segments: [{ flightNumber: "824", status: "NN" }] },
  ],
};

/** #171: book with paymentType "QR" returns the Order object itself
 *  (dev-verified shape, fake values only). */
const QR_ORDER_RESPONSE = {
  ...DRAFT_RESPONSE,
  paymentType: "QR",
  paymentCode: "FAKEPAYCODE1",
  qrCodeUrl: "https://example.invalid/qr.png",
  bankCode: "FAKEBANK",
  bankAccountNo: "000111222333",
  bankAccountName: "FAKE ACCOUNT NAME",
  topupId: "fake-topup-1",
  id: 424242,
  bookingId: 777,
};
const QR_INSTRUCTIONS = {
  qrCodeUrl: "https://example.invalid/qr.png",
  bankCode: "FAKEBANK",
  bankAccountNo: "000111222333",
  bankAccountName: "FAKE ACCOUNT NAME",
  paymentCode: "FAKEPAYCODE1",
  paymentAmountVnd: 1940362,
};

describe("buildBookRequest (#162)", () => {
  it("builds BOOKING payload from snapshot + passengers/contact", () => {
    const body = buildBookRequest(INPUT) as any;
    expect(body.flightType).toBe("RT");
    expect(body.type).toBe("BOOKING");
    expect(body.itineraries).toHaveLength(2);
    expect(body.itineraries[0].paxssr).toEqual([]);
    expect(body.paxLists[0]).toMatchObject({
      title: "MR", paxType: "ADULT", birthday: "1990-01-01",
      pricingInfo: { currency: "VND", netFare: 698000, tax: 1242362, total: 1940362 },
    });
    expect(body.paxContactInfo).toMatchObject({
      gender: "MR", fullName: "Nguyen Van A", phoneNumber: "0900000000",
    });
    // #171: QR payment instructions come back on the Order object.
    expect(body.paymentType).toBe("QR");
    // Live dev validation 2026-12-15: paxId string, segment times
    // YYYY-MM-DDTHH:mm:ssZ without milliseconds.
    expect(body.paxLists[0].paxId).toBe("1");
    expect(body.itineraries[0].segments[0].departureTime)
      .toBe("2026-12-21T01:30:00Z");
    expect(body.itineraries[0].segments[0].arrivalTime)
      .toBe("2026-12-21T03:40:00Z");
  });

  it("refuses a missing/foreign snapshot", () => {
    expect(() => buildBookRequest({ ...INPUT, snapshot: null })).toThrow();
    expect(() => buildBookRequest({ ...INPUT, snapshot: { provider: "fake" } })).toThrow();
  });
});

describe("AirdataDevBookProvider (#162)", () => {
  it("book draft -> awaiting-payment, no invented PNR/hold", async () => {
    const calls: any[] = [];
    const fetchFn = (async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => DRAFT_RESPONSE };
    }) as unknown as typeof fetch;
    const provider = new AirdataDevBookProvider(CONFIG, fetchFn);
    const result = await provider.book(INPUT);
    expect(result).toMatchObject({
      kind: "awaiting-payment",
      bookingCode: "DRAFT-TEST1",
      pnr: null,
      holdUntil: null,
      bookedTotalVnd: 1940362 + 50000,
      priceDeltaVnd: 0,
    });
    expect(calls[0].url).toContain("/flights/book");
    expect(calls[0].init.headers.Origin).toBe("https://example.test");
    expect(calls[0].init.headers.Referer).toBe("https://example.test/");
    expect(calls[0].init.headers["ad-api-key"]).toBe("test-key-not-real");
    expect(calls[0].init.headers["User-Agent"]).toContain("MuseTravel");
  });

  it("clear 4xx -> rejected; lost response / 5xx -> unknown (never re-send)", async () => {
    const rejected = new AirdataDevBookProvider(CONFIG, (async () => ({
      ok: false, status: 400, json: async () => ({ message: "bad" }),
    })) as unknown as typeof fetch);
    expect(await rejected.book(INPUT)).toMatchObject({ kind: "rejected" });
    const lost = new AirdataDevBookProvider(CONFIG, (async () => {
      throw new Error("socket hang up");
    }) as unknown as typeof fetch);
    expect(await lost.book(INPUT)).toMatchObject({ kind: "unknown" });
    const fivexx = new AirdataDevBookProvider(CONFIG, (async () => ({
      ok: false, status: 503, json: async () => ({}),
    })) as unknown as typeof fetch);
    expect(await fivexx.book(INPUT)).toMatchObject({ kind: "unknown" });
  });

  it("retrieve draft cross-checks passengers/flights/total", async () => {
    const calls: string[] = [];
    const provider = new AirdataDevBookProvider(CONFIG, (async (url: string) => {
      calls.push(url);
      return { ok: true, status: 200, json: async () => DRAFT_RESPONSE };
    }) as unknown as typeof fetch);
    const result = await provider.retrieve("DRAFT-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
      expectedPassengerCount: 1,
      expectedFlightNumbers: ["855", "824"],
    });
    expect(calls[0]).toContain("/flights/booking/DRAFT-TEST1?source=BOOKING");
    expect(result).toMatchObject({
      found: true, kind: "awaiting-payment",
      bookedTotalVnd: 1940362 + 50000, priceDeltaVnd: 0,
    });
    const mismatch = await provider.retrieve("DRAFT-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
      expectedPassengerCount: 2,
    });
    expect(mismatch).toMatchObject({ found: false, kind: "inconclusive" });
  });

  it("flight designator mismatch (#171): 9G855 snapshot matches 855 retrieve and vice versa", async () => {
    // Parse side: designator (incl. digit-bearing 9G) is stripped,
    // garbage still yields no flight number (QA #286).
    const parsed = parseBookingResponse({
      ...DRAFT_RESPONSE,
      itineraries: [
        { segments: [{ flightNumber: "9G855" }] },
        { segments: [{ flightNumber: "9G 0824" }] },
        { segments: [{ flightNumber: "-1", flightNOP: "VN210" }] },
      ],
    });
    expect(parsed?.flightNumbers).toEqual(["855", "824", "210"]);
    // QA #287: separators other than a hyphen and a multi-letter
    // operational suffix must not resurrect the designator digit;
    // "9G/0" is no flight number, not flight "90".
    const separated = parseBookingResponse({
      ...DRAFT_RESPONSE,
      itineraries: [
        { segments: [{ flightNumber: "9G/855" }] },
        { segments: [{ flightNumber: "9G.0824" }] },
        { segments: [{ flightNumber: "9G855AB" }] },
        { segments: [{ flightNumber: "9G/0", flightNOP: "VN-210" }] },
      ],
    });
    expect(separated?.flightNumbers).toEqual(["855", "824", "855", "210"]);
    // Expected side: snapshot "9G855"/"9G824" vs retrieve "855"/"824"
    // must not inconclusive-mismatch after QR payment.
    const provider = new AirdataDevBookProvider(CONFIG, (async () => ({
      ok: true, status: 200, json: async () => DRAFT_RESPONSE,
    })) as unknown as typeof fetch);
    const result = await provider.retrieve("DRAFT-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
      expectedFlightNumbers: ["9G855", "9G824"],
    });
    expect(result).toMatchObject({ found: true, kind: "awaiting-payment" });
    const wrong = await provider.retrieve("DRAFT-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
      expectedFlightNumbers: ["9G999"],
    });
    expect(wrong).toMatchObject({
      found: false, kind: "inconclusive", reason: "RETRIEVE_FLIGHT_MISMATCH",
    });
  });

  it("retrieve after payment (#171): PNR + timeHold -> held with provider deadline", async () => {
    const paid = {
      ...DRAFT_RESPONSE,
      bookingCode: "BK-TEST1",
      status: "HELD",
      paymentStatus: "PAID",
      timeHold: "2026-12-16T10:00:00.000Z",
      supplierPNRs: ["TESTPNR"],
    };
    const provider = new AirdataDevBookProvider(CONFIG, (async () => ({
      ok: true, status: 200, json: async () => paid,
    })) as unknown as typeof fetch);
    const result = await provider.retrieve("BK-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
      expectedPassengerCount: 1,
      expectedFlightNumbers: ["855", "824"],
    });
    expect(result).toMatchObject({
      found: true, kind: "held", pnr: "TESTPNR", paymentStatus: "PAID",
      holdUntil: "2026-12-16T10:00:00.000Z",
      bookedTotalVnd: 1940362 + 50000, priceDeltaVnd: 0,
    });
  });

  it("retrieve PNR without usable timeHold (#171): still held, deadline never invented", async () => {
    for (const timeHold of [null, "not-a-date"]) {
      const paid = {
        ...DRAFT_RESPONSE,
        status: "HELD", paymentStatus: "PAID",
        timeHold, recordLocatorBookingCode: "TESTPNR",
      };
      const provider = new AirdataDevBookProvider(CONFIG, (async () => ({
        ok: true, status: 200, json: async () => paid,
      })) as unknown as typeof fetch);
      const result = await provider.retrieve("DRAFT-TEST1", {
        orderTotalVnd: INPUT.orderTotalVnd,
        serviceFeeVnd: INPUT.serviceFeeVnd,
      });
      expect(result).toMatchObject({
        found: true, kind: "held", pnr: "TESTPNR", holdUntil: null,
      });
    }
  });

  it("whitespace-only PNR is no PNR (#171 QA #280): awaiting, fallthrough, trim", async () => {
    // Parse level: blank candidates never block the next source,
    // padded real locators are stored trimmed.
    expect(parseBookingResponse({
      bookingCode: "BK-TEST1", pnr: "   ",
      recordLocatorBookingCode: "  ", supplierPNRs: [" ", "\t"],
    })?.pnr).toBeNull();
    expect(parseBookingResponse({
      bookingCode: "BK-TEST1", pnr: "   ",
      supplierPNRs: [" ", " TESTPNR "],
    })?.pnr).toBe("TESTPNR");
    expect(parseBookingResponse({
      bookingCode: "BK-TEST1", pnr: " TESTPNR ",
    })?.pnr).toBe("TESTPNR");
    // Retrieve level: blank PNR + PAID stays awaiting-payment,
    // never a confirmed hold.
    const blank = {
      ...DRAFT_RESPONSE,
      status: "HELD", paymentStatus: "PAID",
      pnr: "   ", supplierPNRs: ["  "],
    };
    const provider = new AirdataDevBookProvider(CONFIG, (async () => ({
      ok: true, status: 200, json: async () => blank,
    })) as unknown as typeof fetch);
    const result = await provider.retrieve("DRAFT-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
    });
    expect(result).toMatchObject({
      found: true, kind: "awaiting-payment", pnr: null,
    });
  });

  it("whitespace bookingCode/status/paymentStatus/timeHold never block fallback (#171)", async () => {
    // Blank fields on the nested booking must not hide the real
    // values at root: a blank paymentStatus would lose PAID (second
    // QR invite), a blank status would lose CANCELLED (QR invite
    // for a cancelled booking), a blank code breaks retrieve.
    const parsed = parseBookingResponse({
      data: {
        bookingCode: "DRAFT-REAL1", status: "CANCELLED",
        paymentStatus: "PAID", timeHold: "2027-01-01T00:00:00.000Z",
        booking: {
          bookingCode: "   ", status: " ", paymentStatus: "\t",
          timeHold: "  ",
        },
      },
    });
    expect(parsed).toMatchObject({
      bookingCode: "DRAFT-REAL1", status: "CANCELLED",
      paymentStatus: "PAID", holdUntil: "2027-01-01T00:00:00.000Z",
    });
    // Padded real values are stored trimmed; all-blank code is no
    // booking at all (UNKNOWN/support, never a stored blank code).
    expect(parseBookingResponse({
      bookingCode: " DRAFT-TEST1 ", status: " HELD ",
      paymentStatus: " PAID ", timeHold: " 2027-01-01T00:00:00.000Z ",
    })).toMatchObject({
      bookingCode: "DRAFT-TEST1", status: "HELD",
      paymentStatus: "PAID", holdUntil: "2027-01-01T00:00:00.000Z",
    });
    expect(parseBookingResponse({ bookingCode: "   " })).toBeNull();
    // Retrieve level: root CANCELLED behind a blank booking.status
    // still reads rejected; a padded stored code is trimmed before
    // the call; a blank code is inconclusive without any call.
    const calls: string[] = [];
    const provider = new AirdataDevBookProvider(CONFIG, (async (url: string) => {
      calls.push(url);
      return {
        ok: true, status: 200,
        json: async () => ({
          data: {
            bookingCode: "DRAFT-REAL1", status: "CANCELLED",
            paymentStatus: "PAID",
            booking: { bookingCode: " ", status: " ", paymentStatus: " " },
          },
        }),
      };
    }) as unknown as typeof fetch);
    const cancelled = await provider.retrieve(" DRAFT-REAL1 ", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
    });
    expect(calls[0]).toContain("/flights/booking/DRAFT-REAL1?source=BOOKING");
    expect(cancelled).toMatchObject({
      found: true, kind: "rejected", paymentStatus: "PAID",
    });
    const blank = await provider.retrieve("   ", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
    });
    expect(blank).toMatchObject({ found: false, kind: "inconclusive" });
    expect(calls).toHaveLength(1);
  });

  it("blank/empty booking fields never block root PNR/order/flights (#171 QA #281)", () => {
    const parsed = parseBookingResponse({
      data: {
        bookingCode: "DRAFT-REAL2", status: "HELD",
        paymentStatus: "PAID", orderId: "ORD-REAL2",
        supplierPNRs: [" ABC123 "],
        pricingInfo: { total: 1500000 },
        paxLists: [{}, {}],
        itineraries: [{ segments: [{ flightNumber: " ", flightNOP: "VN 123" }] }],
        booking: {
          bookingCode: "DRAFT-REAL2", pnr: "  ",
          supplierPNRs: [" ", "\t"], orderId: "   ",
          pricingInfo: {}, paxLists: [], itineraries: [],
        },
      },
    });
    expect(parsed).toMatchObject({
      pnr: "ABC123", orderId: "ORD-REAL2",
      fareTotalVnd: 1500000, passengerCount: 2,
      flightNumbers: ["123"],
    });
    // Root pnr behind blank booking candidates; empty pax list at
    // both levels is unknown (null), never a false 0-passenger match.
    expect(parseBookingResponse({
      data: {
        bookingCode: "DRAFT-REAL3", pnr: " XYZ789 ", paxLists: [],
        booking: { bookingCode: "DRAFT-REAL3", pnr: " ", paxLists: [] },
      },
    })).toMatchObject({ pnr: "XYZ789", passengerCount: null });
  });

  it("book QR order -> awaiting-payment with payment instructions (#171)", async () => {
    const calls: any[] = [];
    const provider = new AirdataDevBookProvider(CONFIG, (async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => QR_ORDER_RESPONSE };
    }) as unknown as typeof fetch);
    const result = await provider.book(INPUT);
    expect(JSON.parse(calls[0].init.body).paymentType).toBe("QR");
    expect(result).toMatchObject({
      kind: "awaiting-payment",
      paymentStatus: "PENDING_PAYMENT",
      paymentInstructions: QR_INSTRUCTIONS,
    });
  });

  it("book cancelled/failed draft -> rejected, never QR invite or held (#171)", async () => {
    // 200 + CANCELLED + QR fields + PNR + PAID: a dead draft must not
    // become awaiting-payment (scan-the-QR) or held; the PAID
    // evidence rides along for support/paid email wording.
    const cancelled = new AirdataDevBookProvider(CONFIG, (async () => ({
      ok: true, status: 200,
      json: async () => ({
        ...QR_ORDER_RESPONSE, status: "CANCELLED",
        paymentStatus: "PAID", supplierPNRs: ["XYZ789"],
      }),
    })) as unknown as typeof fetch);
    expect(await cancelled.book(INPUT)).toMatchObject({
      kind: "rejected", reason: "AIRDATA_BOOK_CANCELLED",
      bookingCode: "DRAFT-TEST1", paymentStatus: "PAID",
    });
    // paymentStatus FAILED alone (status still DRAFT) is dead too,
    // mirroring retrieve.
    const failed = new AirdataDevBookProvider(CONFIG, (async () => ({
      ok: true, status: 200,
      json: async () => ({ ...QR_ORDER_RESPONSE, paymentStatus: "FAILED" }),
    })) as unknown as typeof fetch);
    expect(await failed.book(INPUT)).toMatchObject({
      kind: "rejected", reason: "AIRDATA_BOOK_CANCELLED",
      paymentStatus: "FAILED",
    });
  });

  it("expired/voided/refunded draft -> rejected, never QR or held (#171)", async () => {
    // bookingStatus has no enum (adapter §3.3): EXPIRED (hold
    // lapsed), VOIDED and REFUNDED are dead like CANCELLED — they
    // used to parse as awaiting-payment/held with a scannable QR.
    for (const dead of ["EXPIRED", "HOLD_EXPIRED", "VOIDED",
      "REFUNDED", "REFUND_PENDING"]) {
      const provider = new AirdataDevBookProvider(CONFIG, (async () => ({
        ok: true, status: 200,
        json: async () => ({
          ...QR_ORDER_RESPONSE, bookingStatus: dead,
          supplierPNRs: ["XYZ789"],
        }),
      })) as unknown as typeof fetch);
      expect(await provider.book(INPUT)).toMatchObject({
        kind: "rejected", reason: "AIRDATA_BOOK_CANCELLED",
      });
      expect(await provider.retrieve("DRAFT-TEST1", {
        orderTotalVnd: INPUT.orderTotalVnd,
        serviceFeeVnd: INPUT.serviceFeeVnd,
      })).toMatchObject({
        found: true, kind: "rejected", paymentInstructions: null,
        pnr: null, reason: "AIRDATA_BOOKING_CANCELLED",
      });
    }
    // Terminal in a later candidate beats a stale HELD wrapper,
    // and REFUNDED + isPaidFull stays REFUNDED for support.
    expect(parseBookingResponse({
      data: { booking: { bookingCode: "DRAFT-TEST1", status: "HELD" } },
      booking: { bookingCode: "DRAFT-TEST1", bookingStatus: "EXPIRED" },
    })?.status).toBe("EXPIRED");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentStatus: "REFUNDED",
      isPaidFull: true,
    })?.paymentStatus).toBe("REFUNDED");
    // Ordinary/paid statuses are untouched.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", bookingStatus: "HELD",
      paymentStatus: "PENDING_PAYMENT",
    })).toMatchObject({ status: "HELD", paymentStatus: "PENDING_PAYMENT" });
    // QA #306: live near-spellings are not dead — EXPIRING_SOON is
    // still payable, VOIDABLE/REFUNDABLE/NON_REFUNDABLE describe a
    // live ticket's terms. Same for CANCELLABLE/CANCELABLE/
    // NON_CANCELLABLE. Book keeps inviting payment as usual.
    // QA #307: noun forms CANCELLABILITY/REFUNDABILITY/VOIDABILITY
    // are the same live terms.
    for (const live of ["EXPIRING_SOON", "VOIDABLE", "REFUNDABLE",
      "NON_REFUNDABLE", "CANCELLABLE", "CANCELABLE",
      "NON_CANCELLABLE", "CANCELLABILITY", "CANCELABILITY",
      "REFUNDABILITY", "VOIDABILITY"]) {
      const provider = new AirdataDevBookProvider(CONFIG, (async () => ({
        ok: true, status: 200,
        json: async () => ({ ...QR_ORDER_RESPONSE, bookingStatus: live }),
      })) as unknown as typeof fetch);
      const booked = await provider.book(INPUT);
      expect(booked.kind).not.toBe("rejected");
      expect(booked).toMatchObject({
        paymentInstructions: expect.objectContaining({
          qrCodeUrl: expect.any(String),
        }),
      });
    }
  });

  it("full-payment spellings are paid, never a second QR (#171)", async () => {
    // Booking paymentStatus is a free string: PAID_FULL /
    // FULLY_PAID / SUCCESSFUL / PAYMENT_SUCCESS(FUL), any
    // separator, mean the money was taken. Stored canonicalized
    // to "_" so the SQL PAID-like mirrors match.
    for (const paid of ["PAID_FULL", "Paid Full", "PAID-FULL",
      "FULLY_PAID", "fully paid", "SUCCESSFUL", "PAYMENT_SUCCESS",
      "Payment Successful", "COMPLETE",
      // QA #308: separator runs mean the same paid state — the
      // stored canonical form already said so.
      "PAID  FULL", "PAID\tFULL", "PAID - FULL", "PAID__FULL",
      "Payment  Successful",
      // Symmetric PAYMENT_* spellings of the same paid state.
      "PAYMENT_PAID", "Payment Completed", "PAYMENT-COMPLETE",
      "payment done",
      // Canonical "paid in full" spellings of the same state.
      "PAID_IN_FULL", "Paid in Full", "PAID-IN-FULL",
      "PAYMENT_IN_FULL", "Payment in Full",
      // Gateway settlement spellings of the same paid state.
      "SETTLED", "Payment Settled", "PAYMENT-SETTLED",
      "FULLY_SETTLED", "fully settled"]) {
      const provider = new AirdataDevBookProvider(CONFIG, (async () => ({
        ok: true, status: 200,
        json: async () => ({ ...QR_ORDER_RESPONSE, paymentStatus: paid }),
      })) as unknown as typeof fetch);
      const booked = await provider.book(INPUT);
      expect(booked).toMatchObject({ paymentInstructions: null });
      expect(normalizePaymentStatus(paid)).toMatch(
        /^(PAID_FULL|PAID_IN_FULL|FULLY_PAID|SUCCESSFUL|PAYMENT_SUCCESS|PAYMENT_SUCCESSFUL|PAYMENT_PAID|PAYMENT_COMPLETED|PAYMENT_COMPLETE|PAYMENT_DONE|PAYMENT_IN_FULL|COMPLETE|SETTLED|PAYMENT_SETTLED|FULLY_SETTLED)$/);
    }
    // Part payment / unpaid still invite the QR as usual.
    for (const unpaid of ["PAID_PARTIAL", "UNPAID", "PENDING_PAYMENT",
      "PAYMENT_PENDING", "PAYMENT_PARTIAL", "PAID_IN_PART",
      "PARTIALLY_PAID", "UNSETTLED", "SETTLEMENT_PENDING",
      "PAYMENT_SETTLEMENT_PENDING", "PARTIALLY_SETTLED",
      "SETTLED_PARTIAL"]) {
      const provider = new AirdataDevBookProvider(CONFIG, (async () => ({
        ok: true, status: 200,
        json: async () => ({ ...QR_ORDER_RESPONSE, paymentStatus: unpaid }),
      })) as unknown as typeof fetch);
      const booked = await provider.book(INPUT);
      expect(booked).toMatchObject({
        paymentInstructions: expect.objectContaining({
          qrCodeUrl: expect.any(String),
        }),
      });
    }
  });

  it("parsePaymentInstructions rejects non-https QR / bad amount (#171)", () => {
    expect(parsePaymentInstructions(QR_ORDER_RESPONSE)).toEqual(QR_INSTRUCTIONS);
    expect(parsePaymentInstructions({ booking: QR_ORDER_RESPONSE }))
      .toEqual(QR_INSTRUCTIONS);
    expect(parsePaymentInstructions({ data: { order: QR_ORDER_RESPONSE } }))
      .toEqual(QR_INSTRUCTIONS);
    for (const bad of [
      { ...QR_ORDER_RESPONSE, qrCodeUrl: "http://example.invalid/qr.png" },
      { ...QR_ORDER_RESPONSE, qrCodeUrl: "javascript:alert(1)" },
      { ...QR_ORDER_RESPONSE, qrCodeUrl: "https://user:pass@example.invalid/qr.png" },
      { ...QR_ORDER_RESPONSE, qrCodeUrl: "" },
      { ...QR_ORDER_RESPONSE, paymentAmount: 0 },
      { ...QR_ORDER_RESPONSE, paymentAmount: -5 },
      { ...QR_ORDER_RESPONSE, paymentAmount: undefined },
      {},
      null,
    ]) {
      expect(parsePaymentInstructions(bad)).toBeNull();
    }
    // Optional bank/payment fields may be absent; QR + amount rule.
    expect(parsePaymentInstructions({
      qrCodeUrl: "https://example.invalid/qr.png", paymentAmount: 1000,
    })).toEqual({
      qrCodeUrl: "https://example.invalid/qr.png",
      bankCode: null, bankAccountNo: null, bankAccountName: null,
      paymentCode: null, paymentAmountVnd: 1000,
    });
  });

  it("numeric bank/payment codes kept, overlong codes never truncated (#171)", () => {
    // A bank BIN / account / payment code sent as a number is the
    // same identifier: dropping it loses the copy fields a manual
    // transfer needs to be matched by the webhook.
    expect(parsePaymentInstructions({
      ...QR_ORDER_RESPONSE,
      bankCode: 970422, bankAccountNo: 111222333, paymentCode: 424242,
    })).toMatchObject({
      bankCode: "970422", bankAccountNo: "111222333",
      paymentCode: "424242",
    });
    // Garbage numbers are no code (like numeric orderId): 0,
    // negative, fraction, unsafe digits never become identifiers.
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1]) {
      expect(parsePaymentInstructions({
        ...QR_ORDER_RESPONSE, bankCode: bad, bankAccountNo: bad,
        paymentCode: bad,
      })).toMatchObject({
        bankCode: null, bankAccountNo: null, paymentCode: null,
      });
    }
    // The account NAME stays string-only: a number is no name.
    expect(parsePaymentInstructions({
      ...QR_ORDER_RESPONSE, bankAccountName: 12345,
    })?.bankAccountName).toBeNull();
    // Overlong identifiers are no value, never truncated into a
    // wrong-but-plausible account / transfer content / name.
    expect(parsePaymentInstructions({
      ...QR_ORDER_RESPONSE,
      bankCode: "B".repeat(65), bankAccountNo: "1".repeat(65),
      bankAccountName: "N".repeat(129), paymentCode: "P".repeat(129),
    })).toMatchObject({
      bankCode: null, bankAccountNo: null,
      bankAccountName: null, paymentCode: null,
    });
    // Exactly at the cap is kept verbatim; padded strings trim.
    expect(parsePaymentInstructions({
      ...QR_ORDER_RESPONSE,
      bankAccountNo: ` ${"1".repeat(64)} `,
      paymentCode: "P".repeat(128),
    })).toMatchObject({
      bankAccountNo: "1".repeat(64), paymentCode: "P".repeat(128),
    });
    // An overlong orderId falls through to the real root id
    // instead of querying a truncated, wrong order.
    expect(parseBookingResponse({
      data: {
        bookingCode: "DRAFT-TEST1", orderId: "ORD-REAL1",
        booking: { bookingCode: "DRAFT-TEST1", orderId: "X".repeat(129) },
      },
    })?.orderId).toBe("ORD-REAL1");
  });

  it("retrieve awaiting fetches /order/{orderId} for QR fields (#171)", async () => {
    const calls: string[] = [];
    const booking = { ...DRAFT_RESPONSE, orderId: 424242 };
    const provider = new AirdataDevBookProvider(CONFIG, (async (url: string) => {
      calls.push(url);
      return {
        ok: true, status: 200,
        json: async () => (url.includes("/order/") ? QR_ORDER_RESPONSE : booking),
      };
    }) as unknown as typeof fetch);
    const result = await provider.retrieve("DRAFT-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
    });
    expect(calls[0]).toContain("/flights/booking/DRAFT-TEST1?source=BOOKING");
    expect(calls[1]).toContain("/order/424242");
    expect(result).toMatchObject({
      found: true, kind: "awaiting-payment",
      paymentInstructions: QR_INSTRUCTIONS,
    });
  });

  it("retrieve awaiting survives a failed /order fetch (#171)", async () => {
    const booking = { ...DRAFT_RESPONSE, orderId: "order-fake-1" };
    for (const orderFetch of [
      async () => { throw new Error("socket hang up"); },
      async () => ({ ok: false, status: 500, json: async () => ({}) }),
    ]) {
      const provider = new AirdataDevBookProvider(CONFIG, (async (url: string) => {
        if (url.includes("/order/")) return orderFetch();
        return { ok: true, status: 200, json: async () => booking };
      }) as unknown as typeof fetch);
      const result = await provider.retrieve("DRAFT-TEST1", {
        orderTotalVnd: INPUT.orderTotalVnd,
        serviceFeeVnd: INPUT.serviceFeeVnd,
      });
      expect(result).toMatchObject({
        found: true, kind: "awaiting-payment", paymentInstructions: null,
      });
    }
  });

  it("paid evidence is not dropped: isPaidFull + Order paymentStatus (#171)", async () => {
    // BookingInfo.isPaidFull (spec) with no Order paymentStatus:
    // a paid QR order must not look unpaid.
    for (const isPaidFull of [true, " true ", 1]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1", isPaidFull,
      })?.paymentStatus).toBe("DONE");
    }
    // Root/body fallback; garbage falls through. QA #298: a
    // definite false on an earlier candidate must not hide a
    // true on a later one (any-true-wins, like the Order
    // lookup) — otherwise book invites a second QR payment for
    // the payload retrieve already treats as paid.
    expect(parseBookingResponse({
      data: { booking: { bookingCode: "DRAFT-TEST1", isPaidFull: "yes" },
        isPaidFull: true },
    })?.paymentStatus).toBe("DONE");
    expect(parseBookingResponse({
      data: { booking: { bookingCode: "DRAFT-TEST1", isPaidFull: false },
        isPaidFull: true },
    })?.paymentStatus).toBe("DONE");
    expect(parseBookingResponse({
      paymentStatus: "PENDING_PAYMENT",
      bookings: [
        { bookingCode: "DRAFT-TEST1", isPaidFull: false },
        { bookingCode: "DRAFT-TEST1", isPaidFull: true },
      ],
    })?.paymentStatus).toBe("DONE");
    // False/garbage invents nothing; a terminal declared status
    // is never overwritten (CANCELED stays visible), but paid
    // evidence beats an ordinary declared status.
    for (const isPaidFull of [false, "false", 0, "yes", null]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1", isPaidFull,
      })?.paymentStatus).toBe("");
    }
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentStatus: "CANCELED",
      isPaidFull: true,
    })?.paymentStatus).toBe("CANCELED");
    // Terminal paid evidence beats ordinary PENDING_PAYMENT /
    // CONFIRMING on another wrapper — no second QR invite.
    for (const paymentStatus of ["PENDING_PAYMENT", "CONFIRMING"]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1", paymentStatus, isPaidFull: true,
      })?.paymentStatus).toBe("DONE");
    }
    // A definite false keeps the ordinary declared status.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentStatus: "PENDING_PAYMENT",
      isPaidFull: false,
    })?.paymentStatus).toBe("PENDING_PAYMENT");
    // Placeholder paymentStatus is blank, so isPaidFull still counts.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentStatus: "N/A", isPaidFull: true,
    })?.paymentStatus).toBe("DONE");

    // Retrieve: Order DONE (QR scanned, no PNR yet) wins over the
    // booking's PENDING_PAYMENT and no QR is handed back.
    const retrieveWith = async (booking: unknown, order: unknown) => {
      const provider = new AirdataDevBookProvider(CONFIG,
        (async (url: string) => ({
          ok: true, status: 200,
          json: async () => (url.includes("/order/") ? order : booking),
        })) as unknown as typeof fetch);
      return provider.retrieve("DRAFT-TEST1", {
        orderTotalVnd: INPUT.orderTotalVnd,
        serviceFeeVnd: INPUT.serviceFeeVnd,
      });
    };
    const booking = { ...DRAFT_RESPONSE, orderId: 424242 };
    expect(await retrieveWith(booking, {
      ...QR_ORDER_RESPONSE, paymentStatus: "DONE",
    })).toMatchObject({
      found: true, kind: "awaiting-payment", paymentStatus: "DONE",
      paymentInstructions: null,
    });
    // Order CANCELED is a dead draft, not a QR invite.
    expect(await retrieveWith(booking, {
      ...QR_ORDER_RESPONSE, paymentStatus: "CANCELED",
    })).toMatchObject({
      found: true, kind: "rejected", paymentStatus: "CANCELED",
      paymentInstructions: null, reason: "AIRDATA_BOOKING_CANCELLED",
    });
    // An ordinary Order status never downgrades a paid booking,
    // and only fills a blank booking status.
    expect(await retrieveWith(
      { ...booking, paymentStatus: undefined, isPaidFull: true },
      { ...QR_ORDER_RESPONSE, paymentStatus: "PENDING_PAYMENT" },
    )).toMatchObject({ paymentStatus: "DONE", paymentInstructions: null });
    expect(await retrieveWith(
      { ...booking, paymentStatus: undefined },
      { ...QR_ORDER_RESPONSE, paymentStatus: "CONFIRMING" },
    )).toMatchObject({
      paymentStatus: "CONFIRMING", paymentInstructions: QR_INSTRUCTIONS,
    });
  });

  it("Order bookings[] never hides bookingCode/PNR/paid evidence (#171)", async () => {
    // Book response IS the Airdata Order: QR/paymentStatus at the
    // root, the booking itself only inside bookings[] (spec §3).
    const orderBook = parseBookingResponse({
      ...QR_ORDER_RESPONSE, bookingCode: undefined,
      bookings: [{ bookingCode: "DRAFT-TEST1", bookingStatus: "DRAFT" }],
    });
    expect(orderBook?.bookingCode).toBe("DRAFT-TEST1");
    expect(orderBook?.status).toBe("DRAFT");
    expect(orderBook?.paymentStatus).toBe("PENDING_PAYMENT");
    expect(orderBook?.paymentInstructions).toEqual(QR_INSTRUCTIONS);
    // Contentless entries are no data; PNR/timeHold/isPaidFull in
    // the first real entry are the held/paid evidence.
    const held = parseBookingResponse({
      paymentStatus: "PENDING_PAYMENT",
      bookings: [null, {}, {
        bookingCode: "DRAFT-TEST1", pnr: "ABC123",
        timeHold: "2026-12-22T10:00:00.000Z", isPaidFull: true,
      }],
    });
    expect(held?.pnr).toBe("ABC123");
    expect(held?.holdUntil).toBe("2026-12-22T10:00:00.000Z");
    // Paid evidence in bookings[] beats the Order's ordinary
    // PENDING_PAYMENT — the held order is already paid.
    expect(held?.paymentStatus).toBe("DONE");
    expect(parseBookingResponse({
      bookings: [{ bookingCode: "DRAFT-TEST1", isPaidFull: true }],
    })?.paymentStatus).toBe("DONE");
    // Nested data.order: Order DONE stays visible behind bookings[0].
    expect(parseBookingResponse({
      data: { order: {
        paymentStatus: "DONE",
        bookings: [{ bookingCode: "DRAFT-TEST1" }],
      } },
    })?.paymentStatus).toBe("DONE");
    // Placeholder/contentless bookings never hide the root fallback.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", bookings: [{}],
    })?.bookingCode).toBe("DRAFT-TEST1");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", bookings: [{ bookingCode: "N/A" }],
    })?.bookingCode).toBe("DRAFT-TEST1");
    expect(parseBookingResponse({ bookings: [null, {}] })).toBeNull();

    // Retrieve Order lookup: paid/cancelled evidence only inside
    // bookings[0] must still stop the QR invite.
    const retrieveWith = async (order: unknown) => {
      const provider = new AirdataDevBookProvider(CONFIG,
        (async (url: string) => ({
          ok: true, status: 200,
          json: async () => (url.includes("/order/")
            ? order : { ...DRAFT_RESPONSE, orderId: 424242 }),
        })) as unknown as typeof fetch);
      return provider.retrieve("DRAFT-TEST1", {
        orderTotalVnd: INPUT.orderTotalVnd,
        serviceFeeVnd: INPUT.serviceFeeVnd,
      });
    };
    expect(await retrieveWith({
      ...QR_ORDER_RESPONSE, paymentStatus: undefined,
      bookings: [{ bookingCode: "DRAFT-TEST1", isPaidFull: true }],
    })).toMatchObject({
      found: true, kind: "awaiting-payment", paymentStatus: "DONE",
      paymentInstructions: null,
    });
    expect(await retrieveWith({
      ...QR_ORDER_RESPONSE, paymentStatus: undefined,
      bookings: [{ bookingCode: "DRAFT-TEST1", paymentStatus: "CANCELED" }],
    })).toMatchObject({
      found: true, kind: "rejected", paymentStatus: "CANCELED",
      paymentInstructions: null, reason: "AIRDATA_BOOKING_CANCELLED",
    });
    // A false isPaidFull in bookings[0] invents nothing: QR stays.
    expect(await retrieveWith({
      ...QR_ORDER_RESPONSE, paymentStatus: undefined,
      bookings: [{ bookingCode: "DRAFT-TEST1", isPaidFull: false }],
    })).toMatchObject({
      found: true, kind: "awaiting-payment",
      paymentInstructions: QR_INSTRUCTIONS,
    });
    // Order PENDING_PAYMENT must not hide isPaidFull:true in
    // bookings[0] — already paid, no scannable QR back.
    expect(await retrieveWith({
      ...QR_ORDER_RESPONSE, paymentStatus: "PENDING_PAYMENT",
      bookings: [{ bookingCode: "DRAFT-TEST1", isPaidFull: true }],
    })).toMatchObject({
      found: true, kind: "awaiting-payment", paymentStatus: "DONE",
      paymentInstructions: null,
    });
    // Order CANCELED + isPaidFull:true stays CANCELED (terminal
    // declared wins, support sees paid-then-cancelled).
    expect(await retrieveWith({
      ...QR_ORDER_RESPONSE, paymentStatus: "CANCELED",
      bookings: [{ bookingCode: "DRAFT-TEST1", isPaidFull: true }],
    })).toMatchObject({
      found: true, kind: "rejected", paymentStatus: "CANCELED",
      paymentInstructions: null, reason: "AIRDATA_BOOKING_CANCELLED",
    });
  });

  it("later bookings[] entries are never hidden by a placeholder first entry (#171)", async () => {
    // Entry đầu "có nội dung" nhưng toàn placeholder/rác: mã/PNR/
    // hạn thật ở entry sau vẫn phải thắng, không book UNKNOWN.
    const parsed = parseBookingResponse({
      bookings: [
        { bookingCode: "N/A", pnr: "UNKNOWN", bookingStatus: "N/A",
          paymentStatus: "N/A", timeHold: "not-a-date", orderId: "N/A" },
        { bookingCode: "DRAFT-TEST1", pnr: "ABC123",
          bookingStatus: "HELD", isPaidFull: true,
          timeHold: "2026-12-22T10:00:00.000Z", orderId: 424242 },
      ],
    });
    expect(parsed?.bookingCode).toBe("DRAFT-TEST1");
    expect(parsed?.pnr).toBe("ABC123");
    expect(parsed?.status).toBe("HELD");
    expect(parsed?.paymentStatus).toBe("DONE");
    expect(parsed?.holdUntil).toBe("2026-12-22T10:00:00.000Z");
    expect(parsed?.orderId).toBe("424242");
    // Toàn placeholder ở mọi entry: không bịa mã.
    expect(parseBookingResponse({
      bookings: [{ bookingCode: "N/A" }, { bookingCode: "UNKNOWN" }],
    })).toBeNull();
    // QR hỏng ở entry đầu không che QR thật ở entry sau; ngược lại
    // PAID/CANCELED ở entry sau của Order lookup chặn QR invite.
    expect(parseBookingResponse({
      bookings: [
        { bookingCode: "DRAFT-TEST1", qrCodeUrl: "http://insecure.example/qr",
          paymentAmount: 1940362 },
        { ...QR_ORDER_RESPONSE, bookingCode: "DRAFT-TEST1" },
      ],
    })?.paymentInstructions).toEqual(QR_INSTRUCTIONS);
    const retrieveWith = async (order: unknown) => {
      const provider = new AirdataDevBookProvider(CONFIG,
        (async (url: string) => ({
          ok: true, status: 200,
          json: async () => (url.includes("/order/")
            ? order : { ...DRAFT_RESPONSE, orderId: 424242 }),
        })) as unknown as typeof fetch);
      return provider.retrieve("DRAFT-TEST1", {
        orderTotalVnd: INPUT.orderTotalVnd,
        serviceFeeVnd: INPUT.serviceFeeVnd,
      });
    };
    expect(await retrieveWith({
      ...QR_ORDER_RESPONSE, paymentStatus: undefined,
      bookings: [
        { bookingCode: "DRAFT-TEST1", paymentStatus: "N/A" },
        { bookingCode: "DRAFT-TEST1", paymentStatus: "CANCELED" },
      ],
    })).toMatchObject({
      found: true, kind: "rejected", paymentStatus: "CANCELED",
      paymentInstructions: null, reason: "AIRDATA_BOOKING_CANCELLED",
    });
    expect(await retrieveWith({
      ...QR_ORDER_RESPONSE, paymentStatus: undefined,
      bookings: [
        { bookingCode: "DRAFT-TEST1", isPaidFull: "garbage" },
        { bookingCode: "DRAFT-TEST1", isPaidFull: true },
      ],
    })).toMatchObject({
      found: true, kind: "awaiting-payment", paymentStatus: "DONE",
      paymentInstructions: null,
    });
    // QA #296: bookings[] dưới wrapper `booking` (booking./
    // data.booking./order.booking.) cũng là ứng viên — trước đây
    // mã/PNR/QR thật chỉ ở đó bị mất (parse/QR đều null).
    const realEntry = {
      ...QR_ORDER_RESPONSE,
      bookingCode: "DRAFT-TEST1", pnr: "ABC123",
      bookingStatus: "HELD", paymentStatus: "DONE",
    };
    for (const wrapped of [
      { booking: { bookingCode: "N/A",
        bookings: [{ bookingCode: "N/A" }, realEntry] } },
      { data: { booking: { bookingCode: "N/A",
        bookings: [{ bookingCode: "N/A" }, realEntry] } } },
      { order: { booking: { bookings: [realEntry] } } },
      { data: { order: { booking: { bookings: [realEntry] } } } },
    ]) {
      const parsedWrapped = parseBookingResponse(wrapped);
      expect(parsedWrapped?.bookingCode).toBe("DRAFT-TEST1");
      expect(parsedWrapped?.pnr).toBe("ABC123");
      expect(parsedWrapped?.paymentStatus).toBe("DONE");
      expect(parsedWrapped?.paymentInstructions).toEqual(QR_INSTRUCTIONS);
    }
    expect(await retrieveWith({
      ...QR_ORDER_RESPONSE, paymentStatus: undefined,
      data: { booking: { bookings: [
        { bookingCode: "DRAFT-TEST1", paymentStatus: "N/A" },
        { bookingCode: "DRAFT-TEST1", paymentStatus: "CANCELED" },
      ] } },
    })).toMatchObject({
      found: true, kind: "rejected", paymentStatus: "CANCELED",
      paymentInstructions: null, reason: "AIRDATA_BOOKING_CANCELLED",
    });
  });

  it("singular booking wrapper beside data/order is a candidate (#171)", async () => {
    // With a `data` wrapper present root=data and body.booking /
    // order.booking / data.order.booking were never read: parse
    // returned null (book UNKNOWN, retrieve inconclusive) and the
    // QR parse missed order.booking entirely.
    const real = {
      ...QR_ORDER_RESPONSE,
      bookingCode: "DRAFT-TEST1", pnr: "ABC123",
      bookingStatus: "HELD", paymentStatus: "DONE",
    };
    for (const wrapped of [
      // DONE inside the booking must not be hidden by the generic
      // data wrapper's PENDING_PAYMENT.
      { data: { paymentStatus: "PENDING_PAYMENT" }, booking: real },
      { data: { paymentStatus: "PENDING_PAYMENT" },
        order: { booking: real } },
      { data: { order: { booking: real } } },
      { data: { booking: { bookingCode: "N/A" } }, booking: real },
    ]) {
      const parsed = parseBookingResponse(wrapped);
      expect(parsed?.bookingCode).toBe("DRAFT-TEST1");
      expect(parsed?.pnr).toBe("ABC123");
      expect(parsed?.paymentStatus).toBe("DONE");
      expect(parsed?.paymentInstructions).toEqual(QR_INSTRUCTIONS);
    }
    expect(parsePaymentInstructions({ order: { booking: real } }))
      .toEqual(QR_INSTRUCTIONS);
    expect(parsePaymentInstructions(
      { data: { order: { booking: real } } })).toEqual(QR_INSTRUCTIONS);
    // Placeholder-only wrappers still invent nothing.
    expect(parseBookingResponse({
      data: { paymentStatus: "PENDING_PAYMENT" },
      booking: { bookingCode: "N/A" },
    })).toBeNull();
    // QA #297: an ordinary status in an earlier wrapper must not
    // hide a terminal one in the real booking behind it — stale
    // PENDING_PAYMENT on a placeholder data.booking hid DONE
    // (second QR invite); HELD hid CANCELLED (dead draft held).
    expect(parseBookingResponse({
      data: { booking: {
        bookingCode: "N/A", paymentStatus: "PENDING_PAYMENT" } },
      booking: real,
    })?.paymentStatus).toBe("DONE");
    const cancelled = parseBookingResponse({
      data: { booking: { bookingCode: "DRAFT-TEST1", status: "HELD" } },
      booking: { ...real, pnr: undefined, bookingStatus: "CANCELLED",
        paymentStatus: "PENDING_PAYMENT" },
    });
    expect(cancelled?.status).toBe("CANCELLED");
    // Among terminal statuses candidate order still decides.
    expect(parseBookingResponse({
      data: { booking: {
        bookingCode: "DRAFT-TEST1", paymentStatus: "CANCELED" } },
      booking: real,
    })?.paymentStatus).toBe("CANCELED");
    // Retrieve Order lookup: PENDING at the Order root must not
    // hide DONE in its booking — no QR handed back.
    const provider = new AirdataDevBookProvider(CONFIG,
      (async (url: string) => ({
        ok: true, status: 200,
        json: async () => (url.includes("/order/")
          ? { ...QR_ORDER_RESPONSE, paymentStatus: "PENDING_PAYMENT",
              booking: { paymentStatus: "DONE" } }
          : { ...DRAFT_RESPONSE, orderId: 424242 }),
      })) as unknown as typeof fetch);
    expect(await provider.retrieve("DRAFT-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
    })).toMatchObject({
      found: true, kind: "awaiting-payment", paymentStatus: "DONE",
      paymentInstructions: null,
    });
  });

  it("roundtripBooking/multiCityBookings legs are candidates (#171)", async () => {
    // Spec §3.3: Booking carries roundtripBooking (return leg)
    // and multiCityBookings[] — code/PNR/timeHold/isPaidFull/
    // CANCELLED/QR only there was invisible to every parse.
    const leg = {
      ...QR_ORDER_RESPONSE,
      bookingCode: "DRAFT-TEST1", pnr: "ABC123",
      bookingStatus: "HELD", paymentStatus: "DONE",
      timeHold: "2026-12-20T19:00:00.000Z",
    };
    for (const wrapped of [
      { bookingCode: "N/A", roundtripBooking: leg },
      { booking: { bookingCode: "N/A", roundtripBooking: leg } },
      { data: { roundtripBooking: leg } },
      { order: { roundtripBooking: leg } },
      { bookings: [{ bookingCode: "N/A", roundtripBooking: leg }] },
      { bookingCode: "N/A",
        multiCityBookings: [null, {}, { bookingCode: "N/A" }, leg] },
      { data: { booking: { multiCityBookings: [leg] } } },
      { bookings: [{ bookingCode: "N/A",
        multiCityBookings: [leg] }] },
    ]) {
      const parsed = parseBookingResponse(wrapped);
      expect(parsed?.bookingCode).toBe("DRAFT-TEST1");
      expect(parsed?.pnr).toBe("ABC123");
      expect(parsed?.paymentStatus).toBe("DONE");
      expect(parsed?.holdUntil).toBe("2026-12-20T19:00:00.000Z");
      expect(parsed?.paymentInstructions).toEqual(QR_INSTRUCTIONS);
    }
    expect(parsePaymentInstructions({ roundtripBooking: leg }))
      .toEqual(QR_INSTRUCTIONS);
    expect(parsePaymentInstructions({ multiCityBookings: [leg] }))
      .toEqual(QR_INSTRUCTIONS);
    // A cancelled/paid return leg beats an ordinary outbound
    // status — no QR invite for a dead or already-paid leg.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", bookingStatus: "HELD",
      roundtripBooking: { bookingStatus: "CANCELLED" },
    })?.status).toBe("CANCELLED");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentStatus: "PENDING_PAYMENT",
      multiCityBookings: [{ isPaidFull: true }],
    })?.paymentStatus).toBe("DONE");
    // Placeholder-only legs invent nothing.
    expect(parseBookingResponse({
      roundtripBooking: { bookingCode: "N/A" },
      multiCityBookings: [{ bookingCode: "UNKNOWN" }],
    })).toBeNull();
    // QA #299: swapped cardinality counts too — a lone record
    // for bookings/multiCityBookings, an array for the singular
    // roundtripBooking (scalar supplierPNRs class, QA #292).
    for (const wrapped of [
      { bookings: leg },
      { multiCityBookings: leg },
      { roundtripBooking: [null, {}, leg] },
      { data: { booking: { multiCityBookings: leg } } },
    ]) {
      const parsed = parseBookingResponse(wrapped);
      expect(parsed?.bookingCode).toBe("DRAFT-TEST1");
      expect(parsed?.pnr).toBe("ABC123");
      expect(parsed?.paymentStatus).toBe("DONE");
      expect(parsed?.paymentInstructions).toEqual(QR_INSTRUCTIONS);
    }
    expect(parsePaymentInstructions({ multiCityBookings: leg }))
      .toEqual(QR_INSTRUCTIONS);
    expect(parsePaymentInstructions({ roundtripBooking: [leg] }))
      .toEqual(QR_INSTRUCTIONS);
    expect(parseBookingResponse({
      multiCityBookings: { bookingCode: "N/A" },
      roundtripBooking: [{ bookingCode: "UNKNOWN" }],
    })).toBeNull();
    // Retrieve Order lookup sees the leg too: DONE there means
    // no scannable QR handed back.
    const provider = new AirdataDevBookProvider(CONFIG,
      (async (url: string) => ({
        ok: true, status: 200,
        json: async () => (url.includes("/order/")
          ? { ...QR_ORDER_RESPONSE, paymentStatus: "PENDING_PAYMENT",
              bookings: [{ roundtripBooking: { isPaidFull: true } }] }
          : { ...DRAFT_RESPONSE, orderId: 424242 }),
      })) as unknown as typeof fetch);
    expect(await provider.retrieve("DRAFT-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
    })).toMatchObject({
      found: true, kind: "awaiting-payment", paymentStatus: "DONE",
      paymentInstructions: null,
    });
  });

  it("lone-record paxLists/itineraries/segments still cross-check (#171)", async () => {
    // Swapped cardinality (QA #299 class) on the cross-check
    // fields: a lone record instead of a one-element array used
    // to empty passengerCount/flightNumbers, silently skipping
    // the retrieve mismatch checks after QR payment.
    const parsed = parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      paxLists: { firstName: "Van A", paxType: "ADULT" },
      itineraries: { segments: { flightNumber: "9G855" } },
    });
    expect(parsed?.passengerCount).toBe(1);
    expect(parsed?.flightNumbers).toEqual(["855"]);
    // Mixed: array itineraries with lone-record segments, and a
    // contentless lone record still falls through to the root.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      itineraries: [{ segments: { flightNOP: "VN210" } }],
    })?.flightNumbers).toEqual(["210"]);
    expect(parseBookingResponse({
      booking: { bookingCode: "DRAFT-TEST1", paxLists: null,
        itineraries: { segments: [] } },
      paxLists: [{}, {}],
      itineraries: [{ segments: [{ flightNumber: "824" }] }],
    })).toMatchObject({ passengerCount: 2, flightNumbers: ["824"] });
    // The mismatch guard actually fires on the lone-record shape.
    const provider = new AirdataDevBookProvider(CONFIG,
      (async () => ({
        ok: true, status: 200,
        json: async () => ({
          ...DRAFT_RESPONSE,
          paxLists: { firstName: "Van A", paxType: "ADULT" },
          itineraries: { segments: { flightNumber: "999" } },
        }),
      })) as unknown as typeof fetch);
    expect(await provider.retrieve("DRAFT-TEST1", {
      orderTotalVnd: INPUT.orderTotalVnd,
      serviceFeeVnd: INPUT.serviceFeeVnd,
      expectedPassengerCount: 1,
      expectedFlightNumbers: ["855"],
    })).toMatchObject({
      found: false, kind: "inconclusive",
      reason: "RETRIEVE_FLIGHT_MISMATCH",
    });
  });

  it("parseBookingResponse tolerates nested booking shape", () => {
    const parsed = parseBookingResponse({ booking: DRAFT_RESPONSE });
    expect(parsed?.bookingCode).toBe("DRAFT-TEST1");
    expect(parsed?.fareTotalVnd).toBe(1940362);
    expect(parseBookingResponse({})).toBeNull();
  });

  it("string/negative/sub-đồng amounts never hide the fare total (#171)", () => {
    // QR amount as a numeric string: instructions AND fare total
    // must both see it, or price-mismatch detection goes blind.
    const stringAmount = parseBookingResponse({
      ...QR_ORDER_RESPONSE, paymentAmount: " 1940362 ",
    });
    expect(stringAmount?.fareTotalVnd).toBe(1940362);
    expect(stringAmount?.paymentInstructions?.paymentAmountVnd).toBe(1940362);
    // A negative amount is truthy: it must fall through to the
    // next candidate instead of nulling the fare total.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentAmount: -5,
      totalAmountToBePaid: "1500000",
    })?.fareTotalVnd).toBe(1500000);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentAmount: " ",
      pricingInfo: { total: -1 }, priceHold: 1200000,
    })?.fareTotalVnd).toBe(1200000);
    // Sub-đồng amounts round to 0: no fare total, no QR amount.
    const subDong = parseBookingResponse({
      ...QR_ORDER_RESPONSE, paymentAmount: 0.4, pricingInfo: undefined,
    });
    expect(subDong?.fareTotalVnd).toBeNull();
    expect(subDong?.paymentInstructions).toBeNull();
    expect(parsePaymentInstructions({
      ...QR_ORDER_RESPONSE, paymentAmount: "0.4",
    })).toBeNull();
  });

  it("per-passenger pricingInfo totals sum to the fare total (#171)", () => {
    // Spec §3.3: pricingInfo sits on each paxLists[] passenger.
    // A retrieve with only that (no paymentAmount) must still
    // yield the fare total for price-mismatch detection.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      paxLists: [
        { pricingInfo: { currency: "VND", total: 1000000 } },
        { pricingInfo: { total: "940362" } },
      ],
    })?.fareTotalVnd).toBe(1940362);
    // Lone-record paxLists (QA #300 cardinality) sums too.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      paxLists: { pricingInfo: { currency: "vnd", total: 970181 } },
    })?.fareTotalVnd).toBe(970181);
    // Incomplete/garbage/non-VND passenger pricing is no total:
    // a partial sum would invent a price delta, so priceHold wins.
    for (const paxLists of [
      [{ pricingInfo: { total: 1000000 } }, {}],
      [{ pricingInfo: { total: 1000000 } },
        { pricingInfo: { total: -5 } }],
      [{ pricingInfo: { currency: "USD", total: 80 } }],
      [{ pricingInfo: { total: "garbage" } }],
    ]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1", paxLists, priceHold: 1200000,
      })?.fareTotalVnd).toBe(1200000);
    }
    // An explicit paymentAmount still wins over the pax sum.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentAmount: 1500000,
      paxLists: [{ pricingInfo: { total: 1000000 } }],
    })?.fareTotalVnd).toBe(1500000);
  });

  it("pricingInfo netFare+tax counts when total is absent (#171)", () => {
    // Spec §3.3 pricingInfo is {currency, netFare, tax, total}:
    // net+tax with no usable total still yields the fare total,
    // at booking level and summed per passenger.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { currency: "VND", netFare: 698000, tax: 1242362 },
    })?.fareTotalVnd).toBe(1940362);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      paxLists: [
        { pricingInfo: { netFare: 349000, tax: 621181 } },
        { pricingInfo: { netFare: "349000", tax: 621181, total: -1 } },
      ],
    })?.fareTotalVnd).toBe(1940362);
    // Explicit zero tax counts; a positive total still wins.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { netFare: 970181, tax: 0 },
    })?.fareTotalVnd).toBe(970181);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { netFare: 1, tax: 1, total: 1500000 },
    })?.fareTotalVnd).toBe(1500000);
    // QA #303: explicit-zero extra components do not block.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { netFare: 698000, tax: 1242362, fee: 0, discountAmount: "0" },
    })?.fareTotalVnd).toBe(1940362);
    // Discount/surcharge or garbage tax: net+tax is not the
    // total, so priceHold wins instead of an invented delta.
    for (const pricingInfo of [
      { netFare: 698000, tax: 1242362, discount: 50000 },
      { netFare: 698000, tax: 1242362, surcharge: "10000" },
      { netFare: 698000, tax: "garbage" },
      { netFare: 698000 },
      { currency: "USD", netFare: 50, tax: 30 },
      // QA #303: extra components under other names, and a
      // conflicting explicit total, also block net+tax.
      { netFare: 698000, tax: 1242362, fee: 50000 },
      { netFare: 698000, tax: 1242362, serviceFee: 50000 },
      { netFare: 698000, tax: 1242362, discountAmount: 50000 },
      { netFare: 698000, tax: 1242362, surchargeAmount: 10000 },
      { netFare: 698000, tax: 1242362, customFeeService: 50000 },
      { netFare: 698000, tax: 0, taxAmount: 50000 },
      { netFare: 698000, tax: 1242362, totalFare: 1890362 },
    ]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1", pricingInfo, priceHold: 1200000,
      })?.fareTotalVnd).toBe(1200000);
    }
  });

  it("money-object / lone-array amounts count, USD wrapper never does (#171)", () => {
    // paymentAmount / pricing totals as {amount|value|total,
    // currency?} or [x] read as no amount: QR lost, price-mismatch
    // check lost. A declared non-VND currency inside the wrapper
    // still blocks — {amount: 80, currency: "USD"} is not 80đ.
    for (const paymentAmount of [
      { amount: 1940362, currency: "VND" },
      { value: "1.940.362" },
      { total: 1940362, currencyCode: 704 },
      [1940362],
      [{ amount: 1940362 }],
    ]) {
      expect(parseBookingResponse({
        ...QR_ORDER_RESPONSE, paymentAmount,
      })?.paymentInstructions?.paymentAmountVnd).toBe(1940362);
    }
    for (const paymentAmount of [
      { amount: 80, currency: "USD" },
      { amount: 80, currencyCode: 840 },
      [1940362, 1940362],
      { amount: "garbage" },
    ]) {
      expect(parseBookingResponse({
        ...QR_ORDER_RESPONSE, paymentAmount,
      })?.paymentInstructions).toBeNull();
    }
    // Pricing level: wrapper total / net+tax, explicit-zero tax
    // and fee wrappers do not block; a USD fee wrapper does.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { total: { amount: 1940362, currency: "VND" } },
    })?.fareTotalVnd).toBe(1940362);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: {
        netFare: { amount: 698000 }, tax: { amount: 1242362 },
        fee: { amount: 0 },
      },
    })?.fareTotalVnd).toBe(1940362);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { netFare: 970181, tax: { amount: 0 } },
    })?.fareTotalVnd).toBe(970181);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: {
        netFare: 698000, tax: 1242362,
        fee: { amount: 2, currency: "USD" },
      },
      priceHold: 1200000,
    })?.fareTotalVnd).toBe(1200000);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { total: { amount: 80, currency: "USD" } },
      priceHold: 1200000,
    })?.fareTotalVnd).toBe(1200000);
    // QA #304: conflicting declarations never mask each other —
    // a blank/VND `currency` beside `currencyCode: 840`, a
    // `curr`/`currency_code`/`code: "USD"`, or amount/total
    // disagreeing ({amount: 80, total: 1940362}) is no amount,
    // not an 80đ QR invite. Agreeing duplicates still count.
    for (const paymentAmount of [
      { amount: 80, currency: "", currencyCode: 840 },
      { amount: 80, currency: "VND", currencyCode: 840 },
      { amount: 80, curr: "USD" },
      { amount: 80, currency_code: "USD" },
      { amount: 80, code: "USD" },
      { amount: 80, total: 1940362 },
    ]) {
      expect(parseBookingResponse({
        ...QR_ORDER_RESPONSE, paymentAmount,
      })?.paymentInstructions).toBeNull();
    }
    expect(parseBookingResponse({
      ...QR_ORDER_RESPONSE,
      paymentAmount: { amount: 1940362, total: 1940362, code: "FAKEPAY" },
    })?.paymentInstructions?.paymentAmountVnd).toBe(1940362);
    // An explicit-zero fee component beside a positive non-VND
    // sibling is not a zero fee: net+tax must not go through.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: {
        netFare: 698000, tax: 1242362,
        fee: { amount: 0, total: { amount: 2, currency: "USD" } },
      },
      priceHold: 1200000,
    })?.fareTotalVnd).toBe(1200000);
    // Pricing-level currencyCode conflict blocks the same way.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { currency: "", currencyCode: 840, total: 80 },
      priceHold: 1200000,
    })?.fareTotalVnd).toBe(1200000);
  });

  it("non-VND booking pricingInfo never counts as đồng (#171)", () => {
    // Booking-level pricingInfo carries a currency too: USD 80 is
    // not an 80đ fare — it falls through to priceHold / the pax
    // sum / a later VND pricingInfo instead of inventing a delta.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { currency: "USD", total: 80 },
      priceHold: 1200000,
    })?.fareTotalVnd).toBe(1200000);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { currency: "USD", total: 80 },
      paxLists: [{ pricingInfo: { currency: "VND", total: 970181 } }],
    })?.fareTotalVnd).toBe(970181);
    expect(parseBookingResponse({
      booking: {
        bookingCode: "DRAFT-TEST1",
        pricingInfo: { currency: "USD", total: 80 },
      },
      pricingInfo: { currency: "VND", total: 1500000 },
    })?.fareTotalVnd).toBe(1500000);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: { currency: "USD", total: 80 },
    })?.fareTotalVnd).toBeNull();
    // QA #302: a non-string currency is not blank — 840 (ISO
    // numeric USD), ["USD"], {code:"USD"} must not let a USD
    // total count as đồng; 704 (ISO numeric VND), ["VND"],
    // {code:"VND"} and the VNĐ/₫ spellings do count.
    for (const currency of [840, ["USD"], { code: "USD" }, true]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1",
        pricingInfo: { currency, total: 80 },
        priceHold: 1200000,
      })?.fareTotalVnd).toBe(1200000);
    }
    for (const currency of [704, ["VND"], { code: "VND" }, "VNĐ", "₫"]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1",
        pricingInfo: { currency, total: 1500000 },
      })?.fareTotalVnd).toBe(1500000);
    }
    // QA #302: pricingInfo as an array (swapped cardinality)
    // still counts at booking level and per passenger; a USD
    // entry ahead of a VND one does not hide it.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      pricingInfo: [
        { currency: "USD", total: 80 },
        { currency: "VND", total: 1500000 },
      ],
    })?.fareTotalVnd).toBe(1500000);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      paxLists: [{
        pricingInfo: [{ currency: "VND", total: 970181 }],
      }],
    })?.fareTotalVnd).toBe(970181);
    // VND (any case), blank and placeholder currency = no contrary
    // data, the total counts — booking-level and per-passenger.
    for (const currency of ["VND", "vnd", "", "N/A"]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1",
        pricingInfo: { currency, total: 1500000 },
      })?.fareTotalVnd).toBe(1500000);
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1",
        paxLists: [{ pricingInfo: { currency, total: 970181 } }],
      })?.fareTotalVnd).toBe(970181);
    }
  });

  it("currency declared beside paymentAmount guards QR + fare total (#171)", () => {
    // {currency:"USD", paymentAmount:80} is not an 80đ QR invite,
    // and fareTotalVnd=80 would invent a price delta after payment.
    for (const extra of [
      { currency: "USD" }, { currencyCode: 840 },
      { currency: "VND", curr: "USD" }, { currency_code: "USD" },
    ]) {
      const body = { ...QR_ORDER_RESPONSE, ...extra, paymentAmount: 80 };
      expect(parsePaymentInstructions(body)).toBeNull();
      // The USD 80 contributes nothing; the VND pricingInfo total
      // in the fixture is the fare total, not 80.
      expect(parseBookingResponse(body)?.fareTotalVnd).toBe(1940362);
      expect(parseBookingResponse(body)?.paymentInstructions).toBeNull();
    }
    // totalAmountToBePaid / priceHold under a USD declaration are
    // no đồng total either; a later VND source still counts.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", currency: "USD",
      totalAmountToBePaid: 80, priceHold: 75,
    })?.fareTotalVnd).toBeNull();
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      bookings: [{ currency: "USD", paymentAmount: 80 }],
      paymentAmount: 1940362,
    })?.fareTotalVnd).toBe(1940362);
    // VND/blank/placeholder declarations and an unrelated bare
    // `code` on the booking record block nothing.
    for (const extra of [
      { currency: "VND" }, { currency: "" }, { currency: "N/A" },
      { currencyCode: 704 }, { code: "ECO" },
    ]) {
      const body = {
        ...QR_ORDER_RESPONSE, ...extra, paymentAmount: 1940362,
      };
      expect(parsePaymentInstructions(body)?.paymentAmountVnd)
        .toBe(1940362);
      expect(parseBookingResponse(body)?.fareTotalVnd).toBe(1940362);
    }
  });

  it("ancestor-wrapper currency taints nested QR/amounts (QA #313)", () => {
    // currency:"USD" on the wrapper, QR + paymentAmount on a
    // nested record with no currency of its own: still not đồng.
    const qr = {
      qrCodeUrl: "https://example.invalid/qr.png", paymentAmount: 80,
    };
    expect(parsePaymentInstructions({ currency: "USD", booking: qr }))
      .toBeNull();
    expect(parsePaymentInstructions(
      { data: { currency: "USD", booking: qr } })).toBeNull();
    expect(parsePaymentInstructions(
      { currency: "USD", bookings: [qr] })).toBeNull();
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", currency: "USD",
      booking: { paymentAmount: 80, qrCodeUrl: qr.qrCodeUrl },
    })?.fareTotalVnd).toBeNull();
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", currency: "USD",
      booking: { paymentAmount: 80, qrCodeUrl: qr.qrCodeUrl },
    })?.paymentInstructions).toBeNull();
    // pricingInfo carries its own currency field (absent = VND),
    // so its total still counts under a USD payment wrapper —
    // the semantics slice 9d56cbd pinned.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", currency: "USD",
      booking: { pricingInfo: { total: 1940362 } },
    })?.fareTotalVnd).toBe(1940362);
    // A peer/sibling USD declaration does not taint an independent
    // VND source, and a VND wrapper blocks nothing.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      bookings: [{ currency: "USD", paymentAmount: 80 }],
      paymentAmount: 1940362,
    })?.fareTotalVnd).toBe(1940362);
    expect(parsePaymentInstructions({
      currency: "VND",
      booking: { ...qr, paymentAmount: 1940362 },
    })?.paymentAmountVnd).toBe(1940362);
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", currency: "VND",
      booking: { paymentAmount: 1940362 },
    })?.fareTotalVnd).toBe(1940362);
  });

  it("thousands-grouped string amounts parse as VND, not decimals (#171)", () => {
    // Number("1.940.362") is 1.94: a 2đ fare total / QR amount.
    for (const paymentAmount of ["1.940.362", "1,940,362", "1 940 362"]) {
      const parsed = parseBookingResponse({
        ...QR_ORDER_RESPONSE, paymentAmount,
      });
      expect(parsed?.fareTotalVnd).toBe(1940362);
      expect(parsed?.paymentInstructions?.paymentAmountVnd).toBe(1940362);
    }
    // Malformed groupings invent nothing; plain decimals keep
    // their meaning (sub-đồng still no amount).
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentAmount: "1.94.362",
      priceHold: 1200000,
    })?.fareTotalVnd).toBe(1200000);
    expect(parsePaymentInstructions({
      ...QR_ORDER_RESPONSE, paymentAmount: "1.940.36",
    })).toBeNull();
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentAmount: "1940362.5",
    })?.fareTotalVnd).toBe(1940363);
    // QA #288: grouped with a decimal tail on the other separator
    // or a currency affix is the same amount, not no amount.
    for (const paymentAmount of [
      "1.940.361,50", "1,940,361.50", "1 940 361,50",
      "1.940.362 VND", "VND 1.940.362", "1.940.362₫", "1940361,5",
    ]) {
      const parsed = parseBookingResponse({
        ...QR_ORDER_RESPONSE, paymentAmount,
      });
      expect(parsed?.fareTotalVnd).toBe(1940362);
      expect(parsed?.paymentInstructions?.paymentAmountVnd).toBe(1940362);
    }
    // Mixed separators are a decimal tail, never a second grouping:
    // "1.940,362" is 1940.362, not 1940362.
    for (const paymentAmount of ["1.940,362", "1,940.362", "1 940.362"]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1", paymentAmount,
      })?.fareTotalVnd).toBe(1940);
    }
    // Garbage Number() would invent a value from falls through.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", paymentAmount: "0x1E8480",
      priceHold: 1200000,
    })?.fareTotalVnd).toBe(1200000);
    expect(parsePaymentInstructions({
      ...QR_ORDER_RESPONSE, paymentAmount: "999.999.999.999.999.999",
    })).toBeNull();
  });

  it("garbage timeHold never hides the real hold deadline (#171)", () => {
    // Non-blank garbage in booking must fall through to root/body.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      booking: { bookingCode: "DRAFT-TEST1", timeHold: "N/A" },
      timeHold: "2027-01-01T00:00:00.000Z",
    })?.holdUntil).toBe("2027-01-01T00:00:00.000Z");
    expect(parseBookingResponse({
      data: {
        booking: { bookingCode: "DRAFT-TEST1", timeHold: "not-a-date" },
        timeHold: "2027-02-01T00:00:00.000Z",
      },
      timeHold: "2027-03-01T00:00:00.000Z",
    })?.holdUntil).toBe("2027-02-01T00:00:00.000Z");
    expect(parseBookingResponse({
      data: { bookingCode: "DRAFT-TEST1", timeHold: "2027-13-45T00:00:00Z" },
      timeHold: "2027-03-01T00:00:00.000Z",
    })?.holdUntil).toBe("2027-03-01T00:00:00.000Z");
    // "123" parses as the year 123 in Date(): no invented deadline.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "123",
    })?.holdUntil).toBeNull();
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: " 2027-01-01T00:00:00.000Z ",
    })?.holdUntil).toBe("2027-01-01T00:00:00.000Z");
    // QA #283: Date() rolls nonexistent calendar dates over
    // (2027-02-30 -> Mar 2) — never invent a later deadline; fall
    // through to the next candidate, leap day in a leap year is real.
    expect(parseBookingResponse({
      booking: { bookingCode: "DRAFT-TEST1", timeHold: "2027-02-30T00:00:00Z" },
      timeHold: "2027-03-01T00:00:00.000Z",
    })?.holdUntil).toBe("2027-03-01T00:00:00.000Z");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "2027-02-29T00:00:00+07:00",
    })?.holdUntil).toBeNull();
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "2028-02-29T00:00:00.000Z",
    })?.holdUntil).toBe("2028-02-29T00:00:00.000Z");
  });

  it("naive timeHold is Vietnam wall time, not server TZ (#171)", () => {
    // No offset: Date() would read it in the server timezone (UTC
    // container -> 19:00Z = 02:00 VN next day, 7h past the real
    // hold expiry). Pin Asia/Ho_Chi_Minh (+07:00) explicitly.
    for (const timeHold of [
      "2027-01-01T19:00:00", "2027-01-01 19:00:00",
      "2027-01-01T19:00", " 2027-01-01T19:00:00 ",
    ]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1", timeHold,
      })?.holdUntil).toBe("2027-01-01T12:00:00.000Z");
    }
    // Fractional seconds survive; date-only is VN midnight.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "2027-01-01T19:00:00.500",
    })?.holdUntil).toBe("2027-01-01T12:00:00.500Z");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "2027-01-01",
    })?.holdUntil).toBe("2026-12-31T17:00:00.000Z");
    // Declared offset/Z keeps its instant, naive garbage time
    // (24:00 rolls to next day in Date()) falls through.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "2027-01-01T19:00:00+07:00",
    })?.holdUntil).toBe("2027-01-01T12:00:00.000Z");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "2027-01-01T19:00:00Z",
    })?.holdUntil).toBe("2027-01-01T19:00:00.000Z");
    expect(parseBookingResponse({
      booking: { bookingCode: "DRAFT-TEST1", timeHold: "2027-01-01T24:00:00" },
      timeHold: "2027-01-02T19:00:00",
    })?.holdUntil).toBe("2027-01-02T12:00:00.000Z");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "2027-01-01T19:60:00Z",
    })?.holdUntil).toBeNull();
    // QA #305: hour-only/compact offsets declare a real instant
    // (Date() rejects "+07" outright, dropping the deadline), and
    // non-ISO spellings Date() reads in the server TZ are garbage
    // that falls through instead of inventing a TZ-dependent hold.
    for (const timeHold of [
      "2027-01-01T19:00:00+07", "2027-01-01T19:00:00+0700",
      "2027-01-01 19:00:00+07",
    ]) {
      expect(parseBookingResponse({
        bookingCode: "DRAFT-TEST1", timeHold,
      })?.holdUntil).toBe("2027-01-01T12:00:00.000Z");
    }
    expect(parseBookingResponse({
      booking: { bookingCode: "DRAFT-TEST1", timeHold: "2027-01-01 7:00 PM" },
      timeHold: "2027-01-02T19:00:00",
    })?.holdUntil).toBe("2027-01-02T12:00:00.000Z");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "2027-01-01/19:00:00",
    })?.holdUntil).toBeNull();
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", timeHold: "2027-01-01T19:00:00+24",
    })?.holdUntil).toBeNull();
  });

  it("body-level status/paymentStatus/PNR never hidden by wrapper (#171)", () => {
    // PAID + PNR at body level behind a data wrapper: dropping them
    // would re-invite QR payment and miss the held state.
    const paid = parseBookingResponse({
      status: "HELD", paymentStatus: "PAID", pnr: "ABC123",
      data: { booking: { bookingCode: "DRAFT-TEST1" } },
    });
    expect(paid?.status).toBe("HELD");
    expect(paid?.paymentStatus).toBe("PAID");
    expect(paid?.pnr).toBe("ABC123");
    // CANCELLED at body level behind a booking wrapper, PNR via
    // supplierPNRs; blank body candidates stay no-data.
    const cancelled = parseBookingResponse({
      status: "CANCELLED", supplierPNRs: [" ", "XYZ789"],
      booking: { bookingCode: "DRAFT-TEST1", status: " ", paymentStatus: "" },
      paymentStatus: "PENDING_PAYMENT",
    });
    expect(cancelled?.status).toBe("CANCELLED");
    expect(cancelled?.paymentStatus).toBe("PENDING_PAYMENT");
    expect(cancelled?.pnr).toBe("XYZ789");
    // QA #297: terminal evidence wins over an ordinary status in
    // any wrapper — HELD/PENDING_PAYMENT inside must not hide
    // CANCELLED/PAID at body level (dead draft held, second QR
    // invite). Non-status fields keep specificity order (PNR).
    const inner = parseBookingResponse({
      status: "CANCELLED", paymentStatus: "PAID", pnr: "OUTER1",
      data: {
        status: "HELD", paymentStatus: "PENDING_PAYMENT",
        booking: { bookingCode: "DRAFT-TEST1", pnr: "INNER1" },
      },
    });
    expect(inner?.status).toBe("CANCELLED");
    expect(inner?.paymentStatus).toBe("PAID");
    expect(inner?.pnr).toBe("INNER1");
  });

  it("numeric bookingCode/PNR are identifiers, garbage numbers fall through (#171)", () => {
    // String-only parsing dropped a numeric bookingCode (book went
    // UNKNOWN, retrieve inconclusive, QR lost) and a numeric PNR
    // (held state missed after payment).
    const numeric = parseBookingResponse({
      bookingCode: 123456, pnr: 789012,
    });
    expect(numeric?.bookingCode).toBe("123456");
    expect(numeric?.pnr).toBe("789012");
    // Garbage numbers in booking fall through to the real root/body
    // values, like numeric orderId; strings keep leading zeros.
    const fallback = parseBookingResponse({
      bookingCode: "00123456", pnr: "XYZ789",
      data: { booking: {
        bookingCode: 0, supplierPNRs: [-1, 1.5, "N/A"],
      } },
    });
    expect(fallback?.bookingCode).toBe("00123456");
    expect(fallback?.pnr).toBe("XYZ789");
    expect(parseBookingResponse({ bookingCode: 0 })).toBeNull();
    expect(parseBookingResponse({
      bookingCode: Number.MAX_SAFE_INTEGER + 1,
    })).toBeNull();
    // Overlong string candidates are no value, never stored verbatim.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-REAL1", pnr: "ABC123",
      data: { booking: {
        bookingCode: "X".repeat(129), pnr: "Y".repeat(65),
      } },
    })?.bookingCode).toBe("DRAFT-REAL1");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-REAL1", pnr: "ABC123",
      data: { booking: { bookingCode: "DRAFT-REAL1", pnr: "Y".repeat(65) } },
    })?.pnr).toBe("ABC123");
  });

  it("order wrapper, scalar supplierPNRs, bookingStatus parse (QA #292)", () => {
    // The QR instructions parse tolerates an order wrapper, but the
    // booking parse returned null for it — book UNKNOWN, QR lost.
    const wrapped = parseBookingResponse({
      order: {
        bookingCode: "DRAFT-ORD1", pnr: "XYZ789",
        paymentStatus: "PAID", bookingStatus: "HELD",
      },
    });
    expect(wrapped?.bookingCode).toBe("DRAFT-ORD1");
    expect(wrapped?.pnr).toBe("XYZ789");
    expect(wrapped?.paymentStatus).toBe("PAID");
    expect(wrapped?.status).toBe("HELD");
    const dataWrapped = parseBookingResponse({
      data: { order: { bookingCode: 123456, pnr: 789012 } },
    });
    expect(dataWrapped?.bookingCode).toBe("123456");
    expect(dataWrapped?.pnr).toBe("789012");
    // An empty order wrapper never hides the body-level code.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-BODY1", order: {},
    })?.bookingCode).toBe("DRAFT-BODY1");
    // Scalar supplierPNRs is one candidate, garbage still filtered.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-1", supplierPNRs: "ABC123",
    })?.pnr).toBe("ABC123");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-1", supplierPNRs: 789012,
    })?.pnr).toBe("789012");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-1", pnr: "XYZ789",
      data: { booking: { bookingCode: "DRAFT-1", supplierPNRs: "N/A" } },
    })?.pnr).toBe("XYZ789");
    // Spec field names: a CANCELLED only in bookingStatus/statusCode
    // must surface, placeholder there still falls through.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-1", bookingStatus: "CANCELLED", pnr: "ABC123",
    })?.status).toBe("CANCELLED");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-1", statusCode: "CANCELLED",
    })?.status).toBe("CANCELLED");
    expect(parseBookingResponse({
      bookingCode: "DRAFT-1", status: "CANCELLED",
      data: { booking: { bookingCode: "DRAFT-1", bookingStatus: "N/A" } },
    })?.status).toBe("CANCELLED");
  });

  it("placeholder N/A/UNKNOWN never hides real fallback (#171)", () => {
    // A placeholder is non-blank, so it used to win over root/body:
    // pnr "N/A" reported held on a fake locator, status "UNKNOWN"
    // hid CANCELLED (QR invite for a dead draft), paymentStatus
    // "N/A" hid PAID (second QR invite), bookingCode/orderId "N/A"
    // hid the retrievable code / QR order id.
    const parsed = parseBookingResponse({
      bookingCode: "DRAFT-REAL1", status: "CANCELLED",
      paymentStatus: "PAID", pnr: "XYZ789", orderId: 777,
      data: { booking: {
        bookingCode: "N/A", status: "UNKNOWN", paymentStatus: "n/a",
        supplierPNRs: ["N/A", "-"], orderId: "N/A",
      } },
    });
    expect(parsed?.bookingCode).toBe("DRAFT-REAL1");
    expect(parsed?.status).toBe("CANCELLED");
    expect(parsed?.paymentStatus).toBe("PAID");
    expect(parsed?.pnr).toBe("XYZ789");
    expect(parsed?.orderId).toBe("777");
    // Placeholders everywhere are no data, not a held booking.
    const empty = parseBookingResponse({
      bookingCode: "DRAFT-TEST1", status: "UNKNOWN",
      paymentStatus: "NONE", pnr: "N/A", orderId: "TBC",
    });
    expect(empty?.status).toBe("");
    expect(empty?.paymentStatus).toBe("");
    expect(empty?.pnr).toBeNull();
    expect(empty?.orderId).toBeNull();
    expect(parseBookingResponse({ bookingCode: "N/A" })).toBeNull();
    // QA #291: punctuated variants hide the fallback the same way.
    const punct = parseBookingResponse({
      bookingCode: "DRAFT-REAL2", status: "CANCELLED",
      paymentStatus: "PAID", pnr: "ABC123", orderId: 888,
      data: { booking: {
        bookingCode: "N.A.", status: "unknown.", paymentStatus: "N / A",
        supplierPNRs: ["\u2014", "\u2013"], orderId: "n/a.",
      } },
    });
    expect(punct?.bookingCode).toBe("DRAFT-REAL2");
    expect(punct?.status).toBe("CANCELLED");
    expect(punct?.paymentStatus).toBe("PAID");
    expect(punct?.pnr).toBe("ABC123");
    expect(punct?.orderId).toBe("888");
    // QA #291: placeholder bank/payment fields are no copy value —
    // a transfer with content "UNKNOWN" cannot match the webhook.
    expect(parsePaymentInstructions({
      ...QR_ORDER_RESPONSE,
      bankCode: "N/A", bankAccountNo: "-", bankAccountName: "UNKNOWN",
      paymentCode: "TBC",
    })).toMatchObject({
      bankCode: null, bankAccountNo: null, bankAccountName: null,
      paymentCode: null,
    });
  });

  it("body-level fare/pax/itineraries never hidden by wrapper (#171 QA #284)", () => {
    // Fare/pax/flights at body level behind a data wrapper: dropping
    // them loses price-mismatch + schedule-change detection.
    const outer = parseBookingResponse({
      paymentAmount: 1940362,
      paxLists: [{}, {}],
      itineraries: [{ segments: [{ flightNumber: "VN123" }] }],
      data: { booking: { bookingCode: "DRAFT-TEST1" } },
    });
    expect(outer?.fareTotalVnd).toBe(1940362);
    expect(outer?.passengerCount).toBe(2);
    expect(outer?.flightNumbers).toEqual(["123"]);
    // pricingInfo/priceHold at body level count too; empty inner
    // arrays do not block the body fallback.
    const priced = parseBookingResponse({
      pricingInfo: { total: 1500000 },
      paxLists: [{}],
      booking: {
        bookingCode: "DRAFT-TEST1", paxLists: [], itineraries: [],
      },
    });
    expect(priced?.fareTotalVnd).toBe(1500000);
    expect(priced?.passengerCount).toBe(1);
    // Booking/root real values still win over body.
    const inner = parseBookingResponse({
      paymentAmount: 9999999, paxLists: [{}, {}, {}],
      itineraries: [{ segments: [{ flightNumber: "VN999" }] }],
      data: {
        booking: {
          bookingCode: "DRAFT-TEST1", paymentAmount: 1000000,
          paxLists: [{}],
          itineraries: [{ segments: [{ flightNumber: "VN111" }] }],
        },
      },
    });
    expect(inner?.fareTotalVnd).toBe(1000000);
    expect(inner?.passengerCount).toBe(1);
    expect(inner?.flightNumbers).toEqual(["111"]);
  });

  it("contentless pax/itineraries never hide real root/body data (#171)", () => {
    // Non-empty but contentless booking arrays: [null] pax counted
    // as one passenger, [{segments: []}] yielded no flights — both
    // hid the real root/body data from mismatch checks.
    const parsed = parseBookingResponse({
      paxLists: [{}, {}],
      itineraries: [{ segments: [{ flightNumber: "VN123" }] }],
      data: {
        paxLists: [{}, {}, {}],
        itineraries: [{ segments: [{ flightNumber: "VN999" }] }],
        booking: {
          bookingCode: "DRAFT-TEST1",
          paxLists: [null, "x"],
          itineraries: [{ segments: [] }, null],
        },
      },
    });
    expect(parsed?.passengerCount).toBe(3);
    expect(parsed?.flightNumbers).toEqual(["999"]);
    // Garbage entries mixed into a real list do not inflate the
    // count; segment-less itineraries beside real ones are fine.
    const mixed = parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      paxLists: [{}, null, {}],
      itineraries: [{ segments: [] }, { segments: [{ flightNOP: "VN 456" }] }],
    });
    expect(mixed?.passengerCount).toBe(2);
    expect(mixed?.flightNumbers).toEqual(["456"]);
    // Contentless everywhere stays null/empty, never invented.
    const none = parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      paxLists: [null],
      itineraries: [{ segments: [{ flightNumber: " " }] }],
    });
    expect(none?.passengerCount).toBeNull();
    expect(none?.flightNumbers).toEqual([]);
  });

  it("numeric orderId/flightNumber never hide or lose real data (#171)", () => {
    // orderId 0 in booking used to win over the real root id, so
    // retrieve called GET /order/0 and lost the QR instructions;
    // flightNumber as a JSON number was dropped entirely.
    const parsed = parseBookingResponse({
      orderId: 424242,
      data: {
        orderId: "777",
        booking: {
          bookingCode: "DRAFT-TEST1",
          orderId: 0,
          itineraries: [{ segments: [{ flightNumber: 855 }] }],
        },
      },
    });
    expect(parsed?.orderId).toBe("777");
    expect(parsed?.flightNumbers).toEqual(["855"]);
    // Negative/fraction/"0" ids fall through; alphanumeric codes
    // and positive numeric strings still count.
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", orderId: -3,
      data: undefined,
    })?.orderId).toBeNull();
    expect(parseBookingResponse({
      orderId: "0",
      data: { booking: { bookingCode: "DRAFT-TEST1", orderId: 1.5 } },
    })?.orderId).toBeNull();
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", orderId: " ORD-9 ",
    })?.orderId).toBe("ORD-9");
    // Garbage numeric flightNumber falls to flightNOP; 0 is none.
    const fallback = parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      itineraries: [{ segments: [
        { flightNumber: 0, flightNOP: "VN 456" },
        { flightNumber: -1 },
      ] }],
    });
    expect(fallback?.flightNumbers).toEqual(["456"]);
    // QA #286: signed/decimal/exponent orderId strings won verbatim
    // (GET /order/5.0 loses the QR like /order/0); plain digit
    // strings canonicalize without leading zeros.
    for (const bad of ["5.0", "+777", "1e5", "-3", "000"]) {
      expect(parseBookingResponse({
        orderId: 424242,
        data: { booking: { bookingCode: "DRAFT-TEST1", orderId: bad } },
      })?.orderId).toBe("424242");
    }
    expect(parseBookingResponse({
      bookingCode: "DRAFT-TEST1", orderId: "00777",
    })?.orderId).toBe("777");
    // QA #286: string "0" hid the real flightNOP, "-1" invented
    // flight "1"; leading zeros canonicalize for schedule match.
    const stringFlights = parseBookingResponse({
      bookingCode: "DRAFT-TEST1",
      itineraries: [{ segments: [
        { flightNumber: "0", flightNOP: "VN 456" },
        { flightNumber: "-1" },
        { flightNumber: "855.5" },
        { flightNumber: "VN0855" },
      ] }],
    });
    expect(stringFlights?.flightNumbers).toEqual(["456", "855"]);
  });
});

/** Minimal DB stand-in for the airdata dispatch/retrieve paths. */
class FakeDb implements Db {
  queries: { sql: string; params: any[] }[] = [];
  orderStatus = "PENDING";
  retrievePending = false;
  /** #333: gateway money recorded for the order. */
  recordedPayment = false;
  async connect(): Promise<DbClient> {
    const query = async (sql: string, params: any[] = []) => {
        this.queries.push({ sql, params });
        const rows = (r: any[]) => ({ rows: r, rowCount: r.length });
        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return rows([]);
        if (sql.includes("payment_lock_expires_at <=")) return rows([]);
        if (sql.includes("status = 'UNKNOWN'")) return rows([]);
        if (sql.includes("FROM retrieve_requests")) {
          return this.retrievePending
            ? rows([{
                id: "ret-1", order_id: "order-1", session_id: "s1",
                status: "PENDING", outcome: null, source_version: null,
                note: "", created_at: new Date(), updated_at: new Date(),
              }])
            : rows([]);
        }
        if (sql.includes("SELECT provider_payment_status, pnr")) {
          return rows([{
            provider_payment_status: null, pnr: null,
            price_mismatch_at: null, schedule_changed_at: null,
            recorded_payment: this.recordedPayment,
          }]);
        }
        if (sql.includes("LEFT JOIN hold_commands")) {
          return rows([{
            id: "order-1", status: this.orderStatus, scenario: "success",
            total_price_vnd: INPUT.orderTotalVnd, service_fee_vnd: 50000,
            retrieve_version: 0, command_id: "cmd-1", client_ref: "ota-ref-1",
            command_status: "DONE", command_updated_at: new Date(Date.now() - 60_000),
            passenger_count: 1, departure_at: "2026-12-21T08:30:00+07:00",
            offer: {
              tripType: "RT",
              legs: [
                { direction: "outbound", departureAt: "2026-12-21T08:30:00+07:00" },
                { direction: "return", departureAt: "2026-12-24T09:25:00+07:00" },
              ],
              selectedPackage: {
                directionPrices: [
                  { direction: "outbound", totalPriceVnd: 970181 },
                  { direction: "return", totalPriceVnd: 970181 },
                ],
              },
            },
            hold_until: null, pay_by: null,
            provider_booking_code: "DRAFT-TEST1",
            provider_snapshot: SNAPSHOT,
            contact: INPUT.contact,
            schedule_changed_at: null, price_delta_vnd: 0, price_mismatch_at: null,
            recorded_payment: this.recordedPayment,
          }]);
        }
        if (sql.includes("status = 'PENDING'") && sql.includes("hold_commands")) {
          return rows([{
            id: "cmd-1", order_id: "order-1", client_ref: "ota-ref-1",
            scenario: "success", status: "PENDING", attempts: 0,
            reconcile_attempts: 0,
          }]);
        }
        if (sql.includes("provider_snapshot, provider_booking_code, contact")) {
          return rows([{
            provider_snapshot: SNAPSHOT,
            provider_booking_code: this.orderStatus === "AWAITING_PAYMENT"
              ? "DRAFT-TEST1" : null,
            contact: INPUT.contact,
          }]);
        }
        if (sql.includes("associated_adult_index") && !sql.includes("passenger_count")) {
          return rows([{
            type: "ADT", first_name: "Van A", last_name: "Nguyen",
            date_of_birth: "1990-01-01", associated_adult_index: null,
          }]);
        }
        if (sql.includes("passenger_count") && sql.includes("FROM orders")) {
          return rows([{
            total_price_vnd: INPUT.orderTotalVnd, service_fee_vnd: 50000,
            passenger_count: 1, departure_at: "2026-12-21T08:30:00+07:00",
            offer: {
              tripType: "RT",
              legs: [
                { direction: "outbound", departureAt: "2026-12-21T08:30:00+07:00" },
                { direction: "return", departureAt: "2026-12-24T09:25:00+07:00" },
              ],
              selectedPackage: {
                directionPrices: [
                  { direction: "outbound", totalPriceVnd: 970181 },
                  { direction: "return", totalPriceVnd: 970181 },
                ],
              },
            },
            hold_until: null, pay_by: null,
          }]);
        }
        return { rows: [], rowCount: 1 };
    };
    return { release() {}, query };
  }
}

describe("processOnce with Airdata provider (#162)", () => {
  const provider = (response: unknown = DRAFT_RESPONSE) =>
    airdataHoldProvider(new AirdataDevBookProvider(
      CONFIG,
      (async () => ({ ok: true, status: 200, json: async () => response })) as unknown as typeof fetch,
    ));

  it("dispatch books once and parks the order AWAITING_PAYMENT", async () => {
    const db = new FakeDb();
    const outcome = await processOnce(db, new Date(), provider());
    expect(outcome).toMatchObject({ action: "awaiting-payment", orderId: "order-1" });
    const awaiting = db.queries.find((q) => q.sql.includes("SET status = 'AWAITING_PAYMENT'"));
    expect(awaiting?.params).toContain("DRAFT-TEST1");
    expect(awaiting?.sql).toContain("hold_until = NULL");
    // #171: draft without timeHold invents no pay-by deadline.
    expect(awaiting?.sql).toContain("pay_by = $6::timestamptz");
    expect(awaiting?.params[5]).toBeNull();
    const legs = db.queries.filter((q) => q.sql.includes("INSERT INTO order_pnrs"));
    expect(legs).toHaveLength(2);
    expect(legs.every((q) => q.params[2] === "AWAITING_PAYMENT")).toBe(true);
    expect(legs.every((q) => q.params[3] === null)).toBe(true); // no PNR
    const events = db.queries.filter((q) => q.sql.includes("INSERT INTO order_events"));
    expect(events.some((q) => q.params[1] === "BOOK_AWAITING_PAYMENT")).toBe(true);
  });

  it("dispatch persists QR payment instructions as JSONB (#171)", async () => {
    const db = new FakeDb();
    const outcome = await processOnce(db, new Date(), provider(QR_ORDER_RESPONSE));
    expect(outcome).toMatchObject({ action: "awaiting-payment", orderId: "order-1" });
    const stored = db.queries.find((q) =>
      q.sql.includes("provider_payment_instructions"));
    expect(stored?.sql).toContain("::jsonb");
    expect(stored?.params[0]).toBe("order-1");
    expect(JSON.parse(stored?.params[1])).toEqual(QR_INSTRUCTIONS);
  });

  it("dispatch stores a draft timeHold as pay_by, still not held (#171)", async () => {
    const db = new FakeDb();
    const outcome = await processOnce(db, new Date(), provider({
      ...QR_ORDER_RESPONSE, timeHold: "2027-01-01T00:00:00.000Z",
    }));
    expect(outcome).toMatchObject({ action: "awaiting-payment", orderId: "order-1" });
    const awaiting = db.queries.find((q) => q.sql.includes("SET status = 'AWAITING_PAYMENT'"));
    expect(awaiting?.sql).toContain("pay_by = $6::timestamptz");
    expect(awaiting?.params[5]).toEqual(new Date("2027-01-01T00:00:00.000Z"));
    expect(awaiting?.sql).toContain("hold_until = NULL");
    expect(awaiting?.sql).toContain("payment_lock_expires_at = NULL");
  });

  it("retrieve refreshes pay_by from timeHold, preserves it when omitted (#171)", async () => {
    const withHold = new FakeDb();
    withHold.orderStatus = "AWAITING_PAYMENT";
    withHold.retrievePending = true;
    await processOnce(withHold, new Date(), provider({
      ...DRAFT_RESPONSE, timeHold: "2027-02-01T00:00:00.000Z",
    }));
    const refreshed = withHold.queries.find((q) =>
      q.sql.includes("SET status = 'AWAITING_PAYMENT'") &&
      q.sql.includes("retrieve_version"));
    expect(refreshed?.sql).toContain("pay_by = COALESCE($7::timestamptz, pay_by)");
    expect(refreshed?.params[6]).toEqual(new Date("2027-02-01T00:00:00.000Z"));

    const withoutHold = new FakeDb();
    withoutHold.orderStatus = "AWAITING_PAYMENT";
    withoutHold.retrievePending = true;
    await processOnce(withoutHold, new Date(), provider());
    const preserved = withoutHold.queries.find((q) =>
      q.sql.includes("SET status = 'AWAITING_PAYMENT'") &&
      q.sql.includes("retrieve_version"));
    expect(preserved?.sql).toContain("pay_by = COALESCE($7::timestamptz, pay_by)");
    expect(preserved?.params[6]).toBeNull(); // COALESCE keeps book-time pay_by
  });

  it("awaiting notes never claim unpaid once QR payment recorded (#171)", async () => {
    // Dispatch: book response already PAID-like (DONE) but still a
    // draft — the reconciliation note must not read "chờ thanh toán".
    const paid = new FakeDb();
    await processOnce(paid, new Date(), provider({
      ...QR_ORDER_RESPONSE, paymentStatus: "DONE",
    }));
    const paidNote = paid.queries.find((q) =>
      q.sql.includes("INSERT INTO reconciliation_log"))?.params[5];
    expect(paidNote).toContain("đã ghi nhận thanh toán qua QR");
    expect(paidNote).not.toContain("chờ thanh toán");
    // Unpaid draft keeps the original note.
    const unpaid = new FakeDb();
    await processOnce(unpaid, new Date(), provider());
    const unpaidNote = unpaid.queries.find((q) =>
      q.sql.includes("INSERT INTO reconciliation_log"))?.params[5];
    expect(unpaidNote).toContain("đơn nháp chờ thanh toán");
    // Retrieve into AWAITING_PAYMENT with payment recorded: both the
    // reconciliation note and the retrieve-request note say paid.
    const retrieved = new FakeDb();
    retrieved.orderStatus = "UNKNOWN";
    retrieved.retrievePending = true;
    const outcome = await processOnce(retrieved, new Date(), provider({
      ...QR_ORDER_RESPONSE, paymentStatus: "DONE",
    }));
    expect(outcome).toMatchObject({ action: "retrieved", orderId: "order-1" });
    const retrievedNote = retrieved.queries.find((q) =>
      q.sql.includes("INSERT INTO reconciliation_log"))?.params[5];
    expect(retrievedNote).toContain("đã ghi nhận thanh toán qua QR");
    expect(retrievedNote).not.toContain("chờ thanh toán");
    const doneNote = retrieved.queries.find((q) =>
      q.sql.includes("UPDATE retrieve_requests"))?.params[3];
    expect(doneNote).toContain("đã ghi nhận thanh toán qua QR");
    expect(doneNote).not.toContain("chờ thanh toán");
    // #333: gateway-collected money (provider QR still unpaid) gates
    // both notes the same way — never "chờ thanh toán".
    const gateway = new FakeDb();
    gateway.recordedPayment = true;
    await processOnce(gateway, new Date(), provider());
    const gatewayNote = gateway.queries.find((q) =>
      q.sql.includes("INSERT INTO reconciliation_log"))?.params[5];
    expect(gatewayNote).toContain("ghi nhận qua cổng");
    expect(gatewayNote).toContain("không thu lại");
    expect(gatewayNote).not.toContain("chờ thanh toán");
    const gatewayRetrieved = new FakeDb();
    gatewayRetrieved.orderStatus = "UNKNOWN";
    gatewayRetrieved.retrievePending = true;
    gatewayRetrieved.recordedPayment = true;
    await processOnce(gatewayRetrieved, new Date(), provider());
    const gatewayRetrievedNote = gatewayRetrieved.queries.find((q) =>
      q.sql.includes("INSERT INTO reconciliation_log"))?.params[5];
    expect(gatewayRetrievedNote).toContain("ghi nhận qua cổng");
    expect(gatewayRetrievedNote).not.toContain("chờ thanh toán");
    const gatewayDoneNote = gatewayRetrieved.queries.find((q) =>
      q.sql.includes("UPDATE retrieve_requests"))?.params[3];
    expect(gatewayDoneNote).toContain("ghi nhận qua cổng");
    expect(gatewayDoneNote).not.toContain("chờ thanh toán");
  });

  it("retrieve applies the draft comparison (versioned)", async () => {
    const db = new FakeDb();
    db.orderStatus = "AWAITING_PAYMENT";
    db.retrievePending = true;
    const outcome = await processOnce(db, new Date(), provider());
    expect(outcome).toMatchObject({ action: "retrieved", orderId: "order-1" });
    const applied = db.queries.find((q) =>
      q.sql.includes("SET status = 'AWAITING_PAYMENT'") &&
      q.sql.includes("retrieve_version"));
    expect(applied).toBeTruthy();
    expect(applied?.params).toContain("DRAFT-TEST1");
  });
});
