import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { processOnce, type Db } from "../src/hold.js";
import {
  FakeNotificationSender,
  MAX_SEND_ATTEMPTS,
  processNotificationOnce,
  processOtpOnce,
  type NotificationSender,
  type OutboundMessage,
} from "../src/notify.js";

/**
 * #125 two-phase outbox: claim commits before the external send,
 * outcome is recorded in a separate transaction, and a crash after
 * send replays with the same idempotency key — never rolls back to
 * an unclaimed PENDING that would send a second, distinct message.
 */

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

const payload = {
  maskedOrderCode: "OTA•••56",
  route: "HAN → SGN",
  departureAt: "2026-12-20T08:00:00+07:00",
  totalPriceVnd: 1_500_000,
  holdUntil: null,
};

function notificationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "n-1",
    dedupe_key: "order:o-1:ORDER_HELD",
    status: "PENDING",
    order_id: "o-1",
    kind: "ORDER_HELD",
    channel: "email",
    destination_encrypted: encryptField("khach@example.com"),
    payload,
    attempts: 0,
    order_status: "HELD",
    hold_until: null,
    schedule_changed_at: null,
    price_mismatch_at: null,
    current_ticket_attempt_id: null,
    ...overrides,
  };
}

describe("two-phase notification outbox (#125)", () => {
  it("commits the SENDING claim before send, records SENT in a second transaction", async () => {
    const events: string[] = [];
    const { db, calls } = mockDb((text) => {
      if (text === "BEGIN" || text === "COMMIT") events.push(text);
      if (text.includes("FROM notification_outbox")) return { rows: [notificationRow()], rowCount: 1 };
      if (text.includes('"SystemConfig"')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const sender: NotificationSender = {
      send: async (message: OutboundMessage) => {
        events.push(`SEND:${message.idempotencyKey}`);
      },
    };
    const outcome = await processNotificationOnce(db, sender);
    expect(outcome.action).toBe("sent");
    // Claim tx commits, then send, then outcome tx — send is never
    // inside a transaction.
    expect(events).toEqual(["BEGIN", "COMMIT", "SEND:order:o-1:ORDER_HELD", "BEGIN", "COMMIT"]);
    const claimIdx = calls.findIndex((c) => c.text.includes("status = 'SENDING'"));
    const firstCommitIdx = calls.findIndex((c) => c.text === "COMMIT");
    const sentIdx = calls.findIndex((c) => c.text.includes("status = 'SENT'"));
    expect(claimIdx).toBeGreaterThan(-1);
    expect(claimIdx).toBeLessThan(firstCommitIdx);
    expect(sentIdx).toBeGreaterThan(firstCommitIdx);
    expect(calls[sentIdx].text).toContain("status = 'SENDING'");
  });

  it("stale SENDING (crash after send) replays with the same idempotency key, no duplicate", async () => {
    const sender = new FakeNotificationSender();
    // The pre-crash send already reached the provider.
    await sender.send({
      kind: "ORDER_HELD",
      channel: "email",
      destination: "khach@example.com",
      subject: "s",
      body: "b",
      idempotencyKey: "order:o-1:ORDER_HELD",
    });
    expect(sender.sent).toHaveLength(1);
    const { db } = mockDb((text) => {
      if (text.includes("FROM notification_outbox")) {
        return { rows: [notificationRow({ status: "SENDING", attempts: 1 })], rowCount: 1 };
      }
      if (text.includes('"SystemConfig"')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processNotificationOnce(db, sender);
    expect(outcome).toMatchObject({ action: "sent", attempts: 2 });
    // Provider deduped on the key: still exactly one delivery.
    expect(sender.sent).toHaveLength(1);
  });

  it("stale SENDING with attempts exhausted fails without sending again", async () => {
    const sender = new FakeNotificationSender();
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM notification_outbox")) {
        return {
          rows: [notificationRow({ status: "SENDING", attempts: MAX_SEND_ATTEMPTS })],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processNotificationOnce(db, sender);
    expect(outcome.action).toBe("failed");
    expect(sender.sent).toHaveLength(0);
    expect(calls.some((c) => c.text.includes("status = 'FAILED'"))).toBe(true);
  });
});

describe("two-phase OTP outbox (#125)", () => {
  function otpRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "otp-1",
      status: "PENDING",
      channel: "email",
      destination_encrypted: encryptField("khach@example.com"),
      otp_encrypted: encryptField("123456"),
      expires_at: new Date(Date.now() + 60_000),
      ...overrides,
    };
  }

  it("commits the SENDING claim before send, keyed by outbox id", async () => {
    const events: string[] = [];
    const { db, calls } = mockDb((text) => {
      if (text === "BEGIN" || text === "COMMIT") events.push(text);
      if (text.includes("FROM order_lookup_otp_outbox")) return { rows: [otpRow()], rowCount: 1 };
      if (text.includes('"SystemConfig"')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const sender: NotificationSender = {
      send: async (message: OutboundMessage) => {
        events.push(`SEND:${message.idempotencyKey}`);
      },
    };
    const outcome = await processOtpOnce(db, sender);
    expect(outcome.action).toBe("otp-sent");
    expect(events).toEqual(["BEGIN", "COMMIT", "SEND:otp:otp-1", "BEGIN", "COMMIT"]);
    const claimIdx = calls.findIndex((c) => c.text.includes("status = 'SENDING'"));
    expect(claimIdx).toBeLessThan(calls.findIndex((c) => c.text === "COMMIT"));
  });

  it("stale SENDING OTP past expiry is expired, never re-sent", async () => {
    const sender = new FakeNotificationSender();
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM order_lookup_otp_outbox")) {
        return {
          rows: [otpRow({ status: "SENDING", expires_at: new Date(Date.now() - 1000) })],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processOtpOnce(db, sender);
    expect(outcome.action).toBe("otp-expired");
    expect(sender.sent).toHaveLength(0);
    expect(calls.some((c) => c.text.includes("status = 'EXPIRED'"))).toBe(true);
  });
});

describe("two-phase hold dispatch (#125)", () => {
  it("commits DISPATCHING claim before the outcome transaction", async () => {
    const { db, calls } = mockDb((text) => {
      if (text.includes("FROM orders o")) return { rows: [], rowCount: 0 }; // expiry sweep
      if (text.includes("status = 'UNKNOWN'")) return { rows: [], rowCount: 0 }; // reconcile
      if (text.includes("FROM retrieve_requests")) return { rows: [], rowCount: 0 };
      if (text.includes("FROM hold_commands") && text.includes("status = 'PENDING'")) {
        return {
          rows: [{
            id: "cmd-1",
            order_id: "o-1",
            client_ref: "ref-1",
            scenario: "success",
            status: "PENDING",
            attempts: 0,
            reconcile_attempts: 0,
          }],
          rowCount: 1,
        };
      }
      if (text.includes("total_price_vnd") && text.includes("FROM orders")) {
        return {
          rows: [{
            total_price_vnd: 1_500_000,
            service_fee_vnd: 0,
            passenger_count: 1,
            departure_at: "2026-12-20T08:00:00+07:00",
          }],
          rowCount: 1,
        };
      }
      // enqueueNotification: no contact row -> queues nothing.
      if (text.includes("order_code, contact, offer")) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 1 };
    });
    const outcome = await processOnce(db, new Date("2026-12-12T10:00:00Z"));
    expect(outcome.action).toBe("held");
    const texts = calls.map((c) => c.text);
    const dispatchIdx = texts.findIndex((t) => t.includes("'DISPATCHING'"));
    const commits = texts.flatMap((t, i) => (t === "COMMIT" ? [i] : []));
    const begins = texts.flatMap((t, i) => (t === "BEGIN" ? [i] : []));
    const heldIdx = texts.findIndex((t) => t.includes("SET status = 'HELD'"));
    // Claim (DISPATCHING) commits in tx1; outcome (HELD) is written
    // in tx2 and committed after — provider call sits between.
    expect(dispatchIdx).toBeGreaterThan(-1);
    expect(commits).toHaveLength(2);
    expect(begins).toHaveLength(2);
    expect(dispatchIdx).toBeLessThan(commits[0]);
    expect(begins[1]).toBeGreaterThan(commits[0]);
    expect(heldIdx).toBeGreaterThan(begins[1]);
    expect(heldIdx).toBeLessThan(commits[1]);
  });
});
