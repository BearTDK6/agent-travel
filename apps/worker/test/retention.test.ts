/**
 * OTA-068 (#69): retention purge evidence — expired ephemeral data
 * (lookup grants/challenges/OTP outbox, stale searches/quotes,
 * terminal notifications, old heartbeats) is deleted on a schedule,
 * while orders/payment/audit rows are never touched by the purge.
 * Mock Db records SQL; all values are fake.
 */
import { describe, expect, it } from "vitest";
import type { Db } from "../src/hold.js";
import { purgeExpiredEphemeralData, RETENTION_INTERVAL_MS } from "../src/retention.js";
import { assertPiiKeyConfigured, decryptField, scrubStoredError } from "../src/notify.js";
import { safeErrorMessage } from "../src/index.js";

interface RecordedQuery { text: string; params?: unknown[] }

function mockDb(rowCounts: number[]) {
  const calls: RecordedQuery[] = [];
  let i = 0;
  const db: Db = {
    connect: async () => ({
      query: async (text: string, params?: unknown[]) => {
        calls.push({ text, params });
        const trimmed = text.trim().toUpperCase();
        if (trimmed === "BEGIN" || trimmed === "COMMIT" || trimmed === "ROLLBACK") {
          return { rows: [], rowCount: 0 } as never;
        }
        return { rows: [], rowCount: rowCounts[i++] ?? 0 } as never;
      },
      release: () => undefined,
    }),
  };
  return { db, calls };
}

describe("retention purge (OTA-068)", () => {
  it("deletes only expired ephemeral rows, in FK-safe order, one transaction", async () => {
    const now = new Date("2026-12-12T10:00:00.000Z");
    const { db, calls } = mockDb([2, 3, 4, 5, 6, 7, 8]);
    const counts = await purgeExpiredEphemeralData(db, now);

    expect(counts).toEqual({
      lookupGrants: 2,
      otpOutbox: 3,
      lookupChallenges: 4,
      quotes: 5,
      searches: 6,
      notifications: 7,
      heartbeats: 8,
    });
    const sql = calls.map((c) => c.text.replace(/\s+/g, " ").trim());
    expect(sql[0]).toBe("BEGIN");
    expect(sql.at(-1)).toBe("COMMIT");
    const deletes = sql.filter((s) => s.startsWith("DELETE"));
    expect(deletes).toHaveLength(7);
    // FK order: grants + OTP outbox before challenges; quotes before searches.
    expect(deletes[0]).toContain("order_lookup_grants");
    expect(deletes[0]).toContain("expires_at <=");
    expect(deletes[1]).toContain("order_lookup_otp_outbox");
    // A SENDING OTP row is never purged mid-send.
    expect(deletes[1]).toContain("status <> 'SENDING'");
    expect(deletes[2]).toContain("order_lookup_challenges");
    expect(deletes[3]).toContain("FROM quotes");
    expect(deletes[3]).toContain("NOT EXISTS");
    expect(deletes[4]).toContain("flight_searches");
    expect(deletes[5]).toContain("notification_outbox");
    expect(deletes[6]).toContain("worker_heartbeats");
    // The purge never touches orders/payment/audit/support history.
    for (const s of deletes) {
      expect(s).not.toMatch(/DELETE FROM (orders|payment_|support_|order_events|ticket)/);
    }
    // Cutoffs are bound parameters derived from `now`, never interpolated.
    for (const c of calls) {
      expect(c.text).not.toContain("2026-12-12");
    }
  });

  it("rolls back and rethrows when a delete fails", async () => {
    const calls: string[] = [];
    const db: Db = {
      connect: async () => ({
        query: async (text: string) => {
          calls.push(text.trim());
          if (text.includes("DELETE")) throw new Error("fake db failure");
          return { rows: [], rowCount: 0 } as never;
        },
        release: () => undefined,
      }),
    };
    await expect(purgeExpiredEphemeralData(db, new Date())).rejects.toThrow(/fake db failure/);
    expect(calls).toContain("ROLLBACK");
    expect(calls).not.toContain("COMMIT");
  });

  it("purge cadence is hourly (bounded, not per-poll)", () => {
    expect(RETENTION_INTERVAL_MS).toBe(3600_000);
  });
});

describe("worker error-log scrubbing (OTA-068)", () => {
  it("connection URLs, bearer tokens, labelled secrets and contacts never reach the log", () => {
    const msg = safeErrorMessage(new Error(
      "connect postgres://ota:fake-pass@db:5432/ota_dev failed for khach@example.com " +
      "Bearer fake-token-value otp=123456 phone 0901234567",
    ));
    expect(msg).not.toContain("fake-pass");
    expect(msg).not.toContain("khach@example.com");
    expect(msg).not.toContain("fake-token-value");
    expect(msg).not.toContain("123456");
    expect(msg).not.toContain("0901234567");
    const stored = scrubStoredError(
      "SMTP rejected khach@example.com link https://example.com/api/v1/itinerary/v1.abc.def.123.sig otp=123456",
    );
    expect(stored).not.toContain("khach@example.com");
    expect(stored).not.toContain("v1.abc");
    expect(stored).not.toContain("123456");
    expect(safeErrorMessage("not an error")).toBe("unknown error");
    expect(safeErrorMessage(new Error("plain failure"))).toBe("plain failure");
  });

  it("QA #129: card/phone separators, secretKey/pin/grant labels, OTP without separator, enc:v1:", () => {
    const raw =
      "card 4111 1111 1111 1111 phone +84 901 234 567 secretKey=fake-key " +
      "pin=1357 grant=fake-grant OTP 654321 stored enc:v1:Zm9vYmFy";
    for (const out of [scrubStoredError(raw), safeErrorMessage(new Error(raw))]) {
      expect(out).not.toContain("4111");
      expect(out).not.toContain("901");
      expect(out).not.toContain("fake-key");
      expect(out).not.toContain("1357");
      expect(out).not.toContain("fake-grant");
      expect(out).not.toContain("654321");
      expect(out).not.toContain("Zm9v");
    }
  });
});

describe("worker PII key handling (OTA-068)", () => {
  it("production without PII_ENCRYPTION_KEY fails closed", () => {
    expect(() => assertPiiKeyConfigured({ NODE_ENV: "production" })).toThrow(/PII_ENCRYPTION_KEY/);
    expect(() => assertPiiKeyConfigured({
      NODE_ENV: "production",
      PII_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    })).not.toThrow();
    expect(() => assertPiiKeyConfigured({})).not.toThrow();
  });

  it("decryptField refuses the dev fallback key in production", () => {
    const savedNodeEnv = process.env.NODE_ENV;
    const savedKey = process.env.PII_ENCRYPTION_KEY;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.PII_ENCRYPTION_KEY;
      const fakeCipher = "enc:v1:" + Buffer.alloc(40, 1).toString("base64");
      expect(() => decryptField(fakeCipher)).toThrow(/PII_ENCRYPTION_KEY/);
    } finally {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
      if (savedKey === undefined) delete process.env.PII_ENCRYPTION_KEY;
      else process.env.PII_ENCRYPTION_KEY = savedKey;
    }
  });
});
