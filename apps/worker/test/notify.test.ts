import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../src/hold.js";
import {
  assertItineraryLinkConfigured,
  FakeNotificationSender,
  MAX_SEND_ATTEMPTS,
  maskDestination,
  maskOrderCode,
  mintItineraryLink,
  processNotificationOnce,
  processOtpOnce,
  renderNotification,
  sendRetryDelayMs,
  senderFromEnv,
  skipReason,
  type NotificationSender,
} from "../src/notify.js";

const brand = { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" };
const payload = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-20T08:00:00+07:00",
  totalPriceVnd: 1_500_000,
  holdUntil: "2026-12-12T12:00:00.000Z",
};

/** Encrypt like apps/api/src/pii.ts with the dev fallback key. */
function encryptField(plaintext: string): string {
  const key = Buffer.from("ota-demo-dev-only-pii-key-000000", "utf8");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return "enc:v1:" + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

interface RecordedQuery {
  text: string;
  params?: unknown[];
}

/** Mock Db dispatching on query text; records every call. */
function mockDb(handler: (text: string, params?: unknown[]) => { rows: unknown[]; rowCount: number }) {
  const calls: RecordedQuery[] = [];
  const db: Db = {
    connect: async () => ({
      query: async (text: string, params?: unknown[]) => {
        calls.push({ text, params });
        return handler(text, params) as never;
      },
      release: () => undefined,
    }),
  };
  return { db, calls };
}

function notificationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "n-1",
    order_id: "o-1",
    kind: "HOLD_EXPIRY_REMINDER",
    channel: "email",
    destination_encrypted: encryptField("khach@example.com"),
    payload,
    attempts: 0,
    order_status: "HELD",
    hold_until: new Date(Date.now() + 20 * 60 * 1000),
    ...overrides,
  };
}

describe("notification templates (OTA-041, TC-30)", () => {
  it("mask order code and destination", () => {
    expect(maskOrderCode("OTA123456")).toBe("OTA•••56");
    expect(maskDestination("khach@example.com")).toBe("k***@example.com");
    expect(maskDestination("0901234567")).toBe("090***567");
  });

  it("templates carry masked facts only — no PNR/contact/passenger fields exist to leak", () => {
    for (const kind of ["ORDER_HELD", "HOLD_EXPIRY_REMINDER", "ORDER_REJECTED", "ORDER_EXPIRED"] as const) {
      const { subject, body } = renderNotification(kind, payload, brand);
      expect(subject).toContain("OTA•••56");
      expect(body).toContain("HAN → SGN");
      expect(body).not.toContain("@");
      expect(body).not.toMatch(/PNR|mã đặt chỗ [A-Z0-9]{6}/);
    }
    const held = renderNotification("ORDER_HELD", payload, brand);
    expect(held.body).toContain("1.500.000đ");
    expect(held.body).toContain("Hỗ trợ Muse");
  });

  it("brand wording comes from config, not hard-coded", () => {
    const { subject } = renderNotification("ORDER_HELD", payload, {
      brandName: "Hãng Khác",
      supportChannelLabel: "CSKH Khác",
    });
    expect(subject).toContain("[Hãng Khác]");
  });
});

describe("reminder guard (TC-30: no reminder after expiry or once ticketed)", () => {
  const now = new Date("2026-12-12T10:00:00Z");
  const future = new Date("2026-12-12T10:20:00Z");
  const past = new Date("2026-12-12T09:50:00Z");

  it("reminds only while HELD with deadline ahead", () => {
    expect(skipReason("HOLD_EXPIRY_REMINDER", "HELD", future, now)).toBeNull();
    expect(skipReason("HOLD_EXPIRY_REMINDER", "HELD", past, now)).toMatch(/deadline/);
    expect(skipReason("HOLD_EXPIRY_REMINDER", "EXPIRED", future, now)).toMatch(/EXPIRED/);
    // A ticketed order (any future non-HELD status) is never reminded.
    expect(skipReason("HOLD_EXPIRY_REMINDER", "TICKETED", future, now)).toMatch(/TICKETED/);
    expect(skipReason("HOLD_EXPIRY_REMINDER", "REJECTED", future, now)).not.toBeNull();
  });

  it("PRICE_MISMATCH (OTA-044) only while HELD/AWAITING_PAYMENT + flagged; held/reminder suppressed", () => {
    const flagged = new Date("2026-12-12T09:55:00Z");
    expect(skipReason("PRICE_MISMATCH", "HELD", future, now, null, flagged)).toBeNull();
    expect(skipReason("PRICE_MISMATCH", "HELD", future, now)).toMatch(/no price mismatch/);
    expect(skipReason("PRICE_MISMATCH", "EXPIRED", past, now, null, flagged)).toMatch(/EXPIRED/);
    // #171: flagged on the AWAITING_PAYMENT draft (book/retrieve) —
    // the queued notice must go out there, not be skipped and burn
    // the dedupe key before the order ever reaches HELD.
    expect(skipReason("PRICE_MISMATCH", "AWAITING_PAYMENT", future, now, null, flagged))
      .toBeNull();
    expect(skipReason("PRICE_MISMATCH", "AWAITING_PAYMENT", future, now))
      .toMatch(/no price mismatch/);
    expect(skipReason("PRICE_MISMATCH", "REJECTED", past, now, null, flagged))
      .toMatch(/REJECTED/);
    expect(skipReason("ORDER_HELD", "HELD", future, now, null, flagged)).toMatch(/price mismatch/);
    expect(skipReason("HOLD_EXPIRY_REMINDER", "HELD", future, now, null, flagged))
      .toMatch(/price mismatch/);
    const { subject, body } = renderNotification("PRICE_MISMATCH", payload, brand);
    expect(subject).toContain("OTA•••56");
    expect(body).toContain("chưa thanh toán");
    expect(body).toContain("Hỗ trợ Muse");
    expect(body).not.toContain("@");
    expect(body).not.toMatch(/PNR|mã đặt chỗ [A-Z0-9]{6}/);
  });

  it("other notices only go out while they still describe the order", () => {
    expect(skipReason("ORDER_HELD", "HELD", future, now)).toBeNull();
    expect(skipReason("ORDER_HELD", "EXPIRED", past, now)).not.toBeNull();
    expect(skipReason("ORDER_REJECTED", "REJECTED", null, now)).toBeNull();
    expect(skipReason("ORDER_EXPIRED", "EXPIRED", past, now)).toBeNull();
    expect(skipReason("ORDER_EXPIRED", "HELD", future, now)).not.toBeNull();
  });
});

describe("send retry policy", () => {
  it("backoff doubles from 30s and attempts are bounded", () => {
    expect(sendRetryDelayMs(1)).toBe(30_000);
    expect(sendRetryDelayMs(2)).toBe(60_000);
    expect(sendRetryDelayMs(4)).toBe(240_000);
    expect(sendRetryDelayMs(9)).toBe(240_000);
    expect(MAX_SEND_ATTEMPTS).toBe(5);
  });

  it("only the fake sender is connected; unknown modes fail closed", () => {
    expect(senderFromEnv({} as NodeJS.ProcessEnv)).toBeInstanceOf(FakeNotificationSender);
    expect(() => senderFromEnv({ NOTIFY_MODE: "smtp" } as NodeJS.ProcessEnv)).toThrow(/not connected/);
  });
});

describe("processNotificationOnce", () => {
  it("sends a due reminder and clears the encrypted destination", async () => {
    const sender = new FakeNotificationSender();
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM notification_outbox")) return { rows: [notificationRow()], rowCount: 1 };
      if (text.includes('"SystemConfig"')) {
        return { rows: [{ config: { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" } }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processNotificationOnce(db, sender);
    expect(outcome.action).toBe("sent");
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0].destination).toBe("khach@example.com");
    expect(sender.sent[0].body).not.toContain("khach@example.com");
    const update = calls.find((c) => c.text.includes("status = 'SENT'"));
    expect(update?.text).toContain("destination_encrypted = ''");
    // The order row is never written by the send path.
    expect(calls.some((c) => /UPDATE orders/.test(c.text))).toBe(false);
  });

  it("skips (never sends) a reminder whose order already expired", async () => {
    const sender = new FakeNotificationSender();
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM notification_outbox")) {
        return { rows: [notificationRow({ order_status: "EXPIRED" })], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processNotificationOnce(db, sender);
    expect(outcome.action).toBe("skipped");
    expect(sender.sent).toHaveLength(0);
    expect(calls.some((c) => c.text.includes("status = 'SKIPPED'"))).toBe(true);
  });

  it("send failure schedules a retry and never touches the order", async () => {
    const failing: NotificationSender = {
      send: async () => {
        throw new Error("provider down");
      },
    };
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM notification_outbox")) {
        return { rows: [notificationRow({ kind: "ORDER_HELD" })], rowCount: 1 };
      }
      if (text.includes('"SystemConfig"')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processNotificationOnce(db, failing);
    expect(outcome.action).toBe("retry");
    const update = calls.find((c) => c.text.includes("UPDATE notification_outbox") && c.params?.[1] === "PENDING");
    expect(update?.params?.[2]).toBe(1); // attempts
    expect(update?.params?.[4]).toBe("provider down");
    expect(calls.some((c) => /UPDATE orders/.test(c.text))).toBe(false);
  });

  it("exhausted retries mark FAILED and clear the destination", async () => {
    const failing: NotificationSender = {
      send: async () => {
        throw new Error("provider down");
      },
    };
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM notification_outbox")) {
        return { rows: [notificationRow({ kind: "ORDER_HELD", attempts: MAX_SEND_ATTEMPTS - 1 })], rowCount: 1 };
      }
      if (text.includes('"SystemConfig"')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processNotificationOnce(db, failing);
    expect(outcome.action).toBe("failed");
    const update = calls.find((c) => c.text.includes("UPDATE notification_outbox") && c.params?.[1] === "FAILED");
    expect(update).toBeDefined();
  });

  it("idle when nothing is due", async () => {
    const { db } = mockDb(() => ({ rows: [], rowCount: 0 }));
    expect((await processNotificationOnce(db, new FakeNotificationSender())).action).toBe("idle");
  });
});

describe("processOtpOnce (OTA-040 queue)", () => {
  it("never sends an expired OTP and clears its ciphertext", async () => {
    const sender = new FakeNotificationSender();
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM order_lookup_otp_outbox")) {
        return {
          rows: [{
            id: "otp-1",
            channel: "email",
            destination_encrypted: encryptField("khach@example.com"),
            otp_encrypted: encryptField("123456"),
            expires_at: new Date(Date.now() - 1000),
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processOtpOnce(db, sender);
    expect(outcome.action).toBe("otp-expired");
    expect(sender.sent).toHaveLength(0);
    const update = calls.find((c) => c.text.includes("status = 'EXPIRED'"));
    expect(update?.text).toContain("otp_encrypted = ''");
  });

  it("sends a live OTP once and clears ciphertext", async () => {
    const sender = new FakeNotificationSender();
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM order_lookup_otp_outbox")) {
        return {
          rows: [{
            id: "otp-2",
            channel: "email",
            destination_encrypted: encryptField("khach@example.com"),
            otp_encrypted: encryptField("654321"),
            expires_at: new Date(Date.now() + 60_000),
          }],
          rowCount: 1,
        };
      }
      if (text.includes('"SystemConfig"')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processOtpOnce(db, sender);
    expect(outcome.action).toBe("otp-sent");
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0].body).toContain("654321");
    expect(calls.some((c) => c.text.includes("status = 'SENT'") && c.text.includes("otp_encrypted = ''"))).toBe(true);
  });
});

describe("TICKET_ISSUED itinerary delivery (OTA-057, TC-38)", () => {
  const orderId = "11111111-1111-4111-8111-111111111111";
  const attemptId = "22222222-2222-4222-8222-222222222222";
  const otherAttemptId = "33333333-3333-4333-8333-333333333333";
  const linkEnv = {
    ITINERARY_LINK_SECRET: "fake-itinerary-secret-057-worker",
    ITINERARY_LINK_BASE_URL: "https://example.com/",
    ITINERARY_LINK_TTL_HOURS: "72",
  } as NodeJS.ProcessEnv;
  const ticketPayload = {
    ...payload,
    holdUntil: null,
    attemptId,
    documentsMasked: ["***0123", "***0456"],
  };
  const ticketRow = (overrides: Record<string, unknown> = {}) =>
    notificationRow({
      order_id: orderId,
      kind: "TICKET_ISSUED",
      payload: ticketPayload,
      order_status: "TICKETED",
      current_ticket_attempt_id: attemptId,
      ...overrides,
    });

  it("send-time guard: only TICKETED on the same ticket version sends", () => {
    const now = new Date("2026-12-12T10:00:00Z");
    const same = { payloadAttemptId: attemptId, currentAttemptId: attemptId };
    expect(skipReason("TICKET_ISSUED", "TICKETED", null, now, null, null, same))
      .toBeNull();
    // Paid but not ticketed (still HELD) never gets a ticket email.
    expect(skipReason("TICKET_ISSUED", "HELD", null, now, null, null, same))
      .toMatch(/not TICKETED/);
    expect(skipReason("TICKET_ISSUED", "EXPIRED", null, now, null, null, same))
      .toMatch(/not TICKETED/);
    // Superseded version / missing version facts fail closed.
    expect(skipReason("TICKET_ISSUED", "TICKETED", null, now, null, null,
      { payloadAttemptId: attemptId, currentAttemptId: otherAttemptId }))
      .toMatch(/superseded/);
    expect(skipReason("TICKET_ISSUED", "TICKETED", null, now, null, null,
      { payloadAttemptId: null, currentAttemptId: attemptId }))
      .toMatch(/superseded/);
    expect(skipReason("TICKET_ISSUED", "TICKETED", null, now))
      .toMatch(/superseded/);
  });

  it("template carries the send-time link + masked documents only, and requires the link", () => {
    const minted = mintItineraryLink(
      orderId, attemptId, new Date("2026-12-12T10:00:00Z"), linkEnv);
    expect(minted.link).toMatch(
      /^https:\/\/example\.com\/api\/v1\/itinerary\/v1\./);
    expect(minted.expiresAt).toBe("2026-12-15T10:00:00.000Z");
    const { subject, body } = renderNotification(
      "TICKET_ISSUED", ticketPayload, brand, minted);
    expect(subject).toContain("OTA•••56");
    expect(body).toContain(minted.link);
    expect(body).toContain("***0123");
    expect(body).toContain("Hỗ trợ Muse");
    expect(body).not.toContain("@");
    expect(body).not.toMatch(/PNR|mã đặt chỗ [A-Z0-9]{6}|\d{13}/);
    // No link minted -> fail closed, never a link-less ticket mail.
    expect(() => renderNotification("TICKET_ISSUED", ticketPayload, brand))
      .toThrow(/itinerary link/);
  });

  it("#345 provider-QR-paid ticket mail carries the manual agency cancel/refund notice", () => {
    const minted = mintItineraryLink(
      orderId, attemptId, new Date("2026-12-12T10:00:00Z"), linkEnv);
    const paid = renderNotification(
      "TICKET_ISSUED", { ...ticketPayload, providerPaid: true },
      brand, minted);
    expect(paid.body).toContain("đang do hãng/agency giữ");
    expect(paid.body).toContain("thủ công qua agency");
    expect(paid.body).toContain("không cam kết trước số tiền/thời gian hoàn");
    expect(paid.body).toContain(minted.link);
    // Gateway-recorded money alone never claims the agency holds it,
    // and a ticket with no recorded payment shows no such notice.
    for (const extra of [{ recordedPayment: true }, {}]) {
      const other = renderNotification(
        "TICKET_ISSUED", { ...ticketPayload, ...extra }, brand, minted);
      expect(other.body).not.toContain("thủ công qua agency");
      expect(other.body).not.toContain("đang do hãng/agency giữ");
    }
  });

  it("minted token matches the API verifier's HMAC format; config fails closed in production", () => {
    const now = new Date("2026-12-12T10:00:00Z");
    const { link } = mintItineraryLink(orderId, attemptId, now, linkEnv);
    const token = link.split("/").at(-1) as string;
    const [version, oid, aid, exp, sig] = token.split(".");
    expect(version).toBe("v1");
    expect(oid).toBe(orderId);
    expect(aid).toBe(attemptId);
    const expected = createHmac("sha256", linkEnv.ITINERARY_LINK_SECRET as string)
      .update(`itinerary:v1:${orderId}:${attemptId}:${exp}`)
      .digest("base64url");
    expect(sig).toBe(expected);
    expect(() => assertItineraryLinkConfigured(
      { NODE_ENV: "production" } as NodeJS.ProcessEnv))
      .toThrow(/ITINERARY_LINK_SECRET/);
    expect(() => mintItineraryLink(orderId, attemptId, now,
      { NODE_ENV: "production" } as NodeJS.ProcessEnv))
      .toThrow(/ITINERARY_LINK_SECRET/);
    expect(() => assertItineraryLinkConfigured(
      { ITINERARY_LINK_TTL_HOURS: "0" } as NodeJS.ProcessEnv))
      .toThrow(/ITINERARY_LINK_TTL_HOURS/);
  });

  it("sends once with a fresh link; token stays out of log and outbox writes", async () => {
    const sender = new FakeNotificationSender();
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM notification_outbox")) {
        return { rows: [ticketRow()], rowCount: 1 };
      }
      if (text.includes('"SystemConfig"')) {
        return { rows: [{ config: { brandName: "Muse Travel", supportChannelLabel: "Hỗ trợ Muse" } }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const outcome = await processNotificationOnce(
        db, sender, new Date(), linkEnv);
      expect(outcome).toMatchObject({ action: "sent", kind: "TICKET_ISSUED" });
    } finally {
      const logged = logSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      logSpy.mockRestore();
      expect(sender.sent).toHaveLength(1);
      const linkMatch = sender.sent[0].body.match(
        /https:\/\/example\.com\/api\/v1\/itinerary\/(v1\.\S+)/);
      expect(linkMatch).not.toBeNull();
      const token = linkMatch![1];
      // Fake sender logs kind + masked destination only.
      expect(logged).not.toContain(token);
      expect(logged).toContain("k***@example.com");
      // No outbox write (or any query param) carries the raw token.
      expect(JSON.stringify(calls.map((c) => c.params ?? [])))
        .not.toContain(token);
      expect(sender.sent[0].body).not.toMatch(/\d{13}/);
      const update = calls.find((c) => c.text.includes("status = 'SENT'"));
      expect(update?.text).toContain("destination_encrypted = ''");
      expect(calls.some((c) => /UPDATE orders/.test(c.text))).toBe(false);
    }
  });

  it("skips when the order left TICKETED or the version was superseded", async () => {
    for (const overrides of [
      { order_status: "HELD" },
      { current_ticket_attempt_id: otherAttemptId },
      { current_ticket_attempt_id: null },
    ]) {
      const sender = new FakeNotificationSender();
      const { db, calls } = mockDb((text) => {
        if (text.includes("FROM notification_outbox")) {
          return { rows: [ticketRow(overrides)], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      });
      const outcome = await processNotificationOnce(
        db, sender, new Date(), linkEnv);
      expect(outcome.action).toBe("skipped");
      expect(sender.sent).toHaveLength(0);
      const update = calls.find((c) => c.text.includes("status = 'SKIPPED'"));
      expect(update?.text).toContain("destination_encrypted = ''");
      expect(calls.some((c) => /UPDATE orders/.test(c.text))).toBe(false);
    }
  });

  it("send failure retries on the outbox only; the ticketed order is untouched", async () => {
    const failing: NotificationSender = {
      send: async () => {
        throw new Error("provider down");
      },
    };
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM notification_outbox")) {
        return { rows: [ticketRow()], rowCount: 1 };
      }
      if (text.includes('"SystemConfig"')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processNotificationOnce(
      db, failing, new Date(), linkEnv);
    expect(outcome).toMatchObject({ action: "retry", kind: "TICKET_ISSUED" });
    const update = calls.find(
      (c) => c.text.includes("UPDATE notification_outbox") && c.params?.[1] === "PENDING");
    expect(update?.params?.[2]).toBe(1); // attempts
    expect(calls.some((c) => /UPDATE orders/.test(c.text))).toBe(false);
  });

  it("email exhaustion (OTA-062): FAILED + destination cleared, ticketed order untouched, no re-issue path", async () => {
    const failing: NotificationSender = {
      send: async () => {
        throw new Error("provider down");
      },
    };
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM notification_outbox")) {
        return {
          rows: [ticketRow({ attempts: MAX_SEND_ATTEMPTS - 1 })],
          rowCount: 1,
        };
      }
      if (text.includes('"SystemConfig"')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processNotificationOnce(
      db, failing, new Date(), linkEnv);
    expect(outcome).toMatchObject({ action: "failed", kind: "TICKET_ISSUED" });
    const update = calls.find(
      (c) => c.text.includes("UPDATE notification_outbox") &&
        c.params?.[1] === "FAILED");
    expect(update).toBeDefined();
    expect(update?.params?.[2]).toBe(MAX_SEND_ATTEMPTS);
    expect(update?.text).toContain(
      "destination_encrypted = CASE WHEN $2 = 'FAILED' THEN ''");
    // The ticket itself is not the email: exhaustion never writes
    // the order, so nothing here can un-ticket or re-issue it.
    expect(calls.some((c) => /UPDATE orders/.test(c.text))).toBe(false);
    // (The outbox SELECT joins ticketing_attempts read-only to
    // check the current version; no write may touch either table.)
    expect(calls.some((c) =>
      /(UPDATE|INSERT INTO|DELETE FROM)\s+(ticketing_attempts|ticket_documents)/
        .test(c.text))).toBe(false);
  });
});
