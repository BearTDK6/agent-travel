import { describe, expect, it } from "vitest";
import {
  LOOKUP_GRANT_EXPIRED_MESSAGE, LOOKUP_MAX_SENDS, LOOKUP_OTP_ERROR_MESSAGE,
  LOOKUP_SENT_MESSAGE, canResendLookupOtp, formatCountdown, isCompleteLookupOtp,
  lookupErrorMessage, lookupResendCooldownSeconds, maskLookupContactInput,
  normalizeLookupOtpInput, secondsUntil, validateLookupRequest,
} from "../src/logic.js";

/** OTA-046: FE lookup rules — generic copy, bounded resend, expiry. */
describe("validateLookupRequest", () => {
  it("accepts order code / PNR with email or VN phone (incl. +84)", () => {
    expect(validateLookupRequest("OTA7K2P9", "khach@example.com")).toEqual({});
    expect(validateLookupRequest("ab12cd", "0901234567")).toEqual({});
    expect(validateLookupRequest("OTA-7K2P9", "+84 901 234 567")).toEqual({});
  });

  it("flags only shape problems, never whether an order exists", () => {
    expect(validateLookupRequest("", "").code).toBeTruthy();
    expect(validateLookupRequest("ab", "khach@example.com").code).toBeTruthy();
    expect(validateLookupRequest("OTA7K2P9", "khong-phai-email@").contact).toBeTruthy();
    expect(validateLookupRequest("OTA7K2P9", "12345").contact).toBeTruthy();
    // Well-formed but (presumably) non-existent: no error, same flow.
    expect(validateLookupRequest("XXXXXX", "ai-do@example.com")).toEqual({});
  });
});

describe("OTP input + generic messages", () => {
  it("keeps at most 6 digits", () => {
    expect(normalizeLookupOtpInput("12 34-56 78")).toBe("123456");
    expect(normalizeLookupOtpInput("abc")).toBe("");
    expect(isCompleteLookupOtp("012345")).toBe(true);
    expect(isCompleteLookupOtp("12345")).toBe(false);
  });

  it("every verify failure reads the same; grant failure reads expired", () => {
    expect(lookupErrorMessage(401, "LOOKUP_FAILED", "chi tiết máy chủ"))
      .toBe(LOOKUP_OTP_ERROR_MESSAGE);
    expect(lookupErrorMessage(401, "LOOKUP_GRANT_INVALID", "chi tiết máy chủ"))
      .toBe(LOOKUP_GRANT_EXPIRED_MESSAGE);
    expect(lookupErrorMessage(500, undefined, "Lỗi máy chủ")).toBe("Lỗi máy chủ");
    expect(LOOKUP_SENT_MESSAGE).toContain("Nếu mã và thông tin liên hệ khớp");
  });
});

describe("resend limits + countdowns", () => {
  it("cooldown grows and sends are capped like the server (3/15 phút)", () => {
    expect(lookupResendCooldownSeconds(1)).toBe(30);
    expect(lookupResendCooldownSeconds(2)).toBe(60);
    expect(canResendLookupOtp(1, 0)).toBe(true);
    expect(canResendLookupOtp(1, 12)).toBe(false);
    expect(canResendLookupOtp(LOOKUP_MAX_SENDS, 0)).toBe(false);
  });

  it("secondsUntil never goes negative and tolerates bad dates", () => {
    const now = Date.parse("2026-12-12T10:00:00Z");
    expect(secondsUntil("2026-12-12T10:05:00Z", now)).toBe(300);
    expect(secondsUntil("2026-12-12T09:59:00Z", now)).toBe(0);
    expect(secondsUntil("không-phải-ngày", now)).toBe(0);
    expect(formatCountdown(300)).toBe("5:00");
    expect(formatCountdown(65)).toBe("1:05");
    expect(formatCountdown(-3)).toBe("0:00");
  });

  it("masks the typed contact for the OTP step", () => {
    expect(maskLookupContactInput("khach@example.com")).toBe("k***@example.com");
    expect(maskLookupContactInput("0901234567")).toBe("***4567");
  });
});
