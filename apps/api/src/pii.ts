/**
 * OTA-028 (TC-15): field-level encryption for customer PII at rest.
 *
 * Passenger names / dates of birth and the order contact are stored
 * encrypted in PostgreSQL (order_passengers columns + orders.contact
 * JSONB). AES-256-GCM with a random 12-byte IV per value; the stored form
 * is `enc:v1:<base64(iv || authTag || ciphertext)>` so a wrong key or a
 * tampered value fails closed instead of silently decrypting garbage.
 *
 * Key: env PII_ENCRYPTION_KEY, base64 of 32 bytes. Generate one with:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 * Unset -> a loud dev-only fallback key (same pattern as SESSION_SECRET):
 * demo data only, never a real deployment. The key is cached per env
 * value so tests can rotate it by changing the env var.
 *
 * Scope: only the PgStore encrypts (that is the persistence layer).
 * InMemoryStore is ephemeral test/local state with no "at rest" — it
 * keeps plaintext and documents that in store.ts. Logs never carry
 * decrypted PII (see observability.redactText).
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { OrderContact, OrderPassenger } from "@ota/contracts";

export const PII_CIPHER_PREFIX = "enc:v1:";
const DEV_FALLBACK_KEY = Buffer.from("ota-demo-dev-only-pii-key-000000", "utf8");

let cachedRaw: string | undefined;
let cachedKey: Buffer | null = null;

export function piiKey(): Buffer {
  const raw = process.env.PII_ENCRYPTION_KEY;
  if (raw === cachedRaw && cachedKey) return cachedKey;
  cachedRaw = raw;
  if (raw) {
    const key = Buffer.from(raw, "base64");
    if (key.length !== 32) {
      throw new Error("PII_ENCRYPTION_KEY must be base64 of 32 bytes");
    }
    cachedKey = key;
    return key;
  }
  console.warn(
    "[api] PII_ENCRYPTION_KEY not set — using dev-only fallback key; " +
      "set a real key before any non-demo deployment",
  );
  cachedKey = DEV_FALLBACK_KEY;
  return cachedKey;
}

/** Encrypt one short PII field. Empty input stays empty (no ciphertext for a missing value). */
export function encryptPiiField(plaintext: string): string {
  if (plaintext === "") return "";
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", piiKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PII_CIPHER_PREFIX + Buffer.concat([iv, tag, ciphertext]).toString("base64");
}

/** Decrypt a value produced by encryptPiiField. Throws on tamper / wrong key / bad format. */
export function decryptPiiField(value: string): string {
  if (value === "") return "";
  if (!value.startsWith(PII_CIPHER_PREFIX)) {
    throw new Error("PII value is not in enc:v1 format (plaintext at rest?)");
  }
  const raw = Buffer.from(value.slice(PII_CIPHER_PREFIX.length), "base64");
  if (raw.length < 12 + 16 + 1) throw new Error("PII ciphertext too short");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", piiKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function isEncryptedPii(value: string): boolean {
  return value.startsWith(PII_CIPHER_PREFIX);
}

export function encryptPassenger(p: OrderPassenger): OrderPassenger {
  return {
    type: p.type,
    firstName: encryptPiiField(p.firstName),
    lastName: encryptPiiField(p.lastName),
    dateOfBirth: encryptPiiField(p.dateOfBirth),
  };
}

export function decryptPassenger(p: OrderPassenger): OrderPassenger {
  return {
    type: p.type,
    firstName: decryptPiiField(p.firstName),
    lastName: decryptPiiField(p.lastName),
    dateOfBirth: decryptPiiField(p.dateOfBirth),
  };
}

export function encryptContact(c: OrderContact): OrderContact {
  return {
    name: encryptPiiField(c.name),
    email: encryptPiiField(c.email),
    phone: encryptPiiField(c.phone),
  };
}

export function decryptContact(c: OrderContact): OrderContact {
  return {
    name: decryptPiiField(c.name),
    email: decryptPiiField(c.email),
    phone: decryptPiiField(c.phone),
  };
}
