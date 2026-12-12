import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Db } from "../src/hold.js";
import {
  FakeNotificationSender,
  MAX_SEND_ATTEMPTS,
  maskDestination,
  maskOrderCode,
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

  it("PRICE_MISMATCH (OTA-044) only while HELD + flagged; held/reminder suppressed", () => {
    const flagged = new Date("2026-12-12T09:55:00Z");
    expect(skipReason("PRICE_MISMATCH", "HELD", future, now, null, flagged)).toBeNull();
    expect(skipReason("PRICE_MISMATCH", "HELD", future, now)).toMatch(/no price mismatch/);
    expect(skipReason("PRICE_MISMATCH", "EXPIRED", past, now, null, flagged)).toMatch(/EXPIRED/);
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
