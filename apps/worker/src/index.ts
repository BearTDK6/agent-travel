/**
 * Worker process (separate from api): PostgreSQL outbox consumer for hold
 * commands. Polls hold_commands every second; on restart it re-reads durable
 * state (DONE is never reprocessed, stale DISPATCHING/UNKNOWN reconcile by
 * client_ref) and never guesses whether a provider command was sent.
 *
 * Logs carry ids/status/scenario/attempts only — no customer data, no PNR,
 * no connection string.
 */
import { hostname } from "node:os";
import { Pool } from "pg";
import { holdProviderFromEnv, processOnce, type Db, type HoldProvider } from "./hold.js";
import {
  assertItineraryLinkConfigured,
  assertPiiKeyConfigured,
  enqueueDueReminders,
  processNotificationOnce,
  processOtpOnce,
  scrubStoredError,
  senderFromEnv,
  type NotificationSender,
} from "./notify.js";
import {
  purgeExpiredEphemeralData,
  RETENTION_INTERVAL_MS,
} from "./retention.js";
import { resolveProviderMode } from "./provider-mode.js";

export const POLL_INTERVAL_MS = 1_000;
export const MAX_BACKOFF_MS = 30_000;

export function workerStatus(): { status: string; providerMode: string } {
  // OTA-006: report the resolved mode, never the raw env label — an
  // unsupported PROVIDER_MODE must not masquerade as a real source.
  return { status: "polling", providerMode: resolveProviderMode() };
}

/**
 * OTA-068: error messages are the one free-text thing the worker
 * logs. Scrub connection URLs (which embed credentials), bearer
 * tokens, labelled secrets, emails and long digit runs before
 * logging — the API side does the same via redactText.
 */
export function safeErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : "unknown error";
  // QA #129: one scrub implementation for log + stored errors —
  // the previous inline copy missed card/phone separators and
  // enc:v1: blobs that scrubStoredError already handled.
  return scrubStoredError(message);
}

/** Exponential backoff for DB errors: 1s, 2s, 4s, ... capped at 30s. */
export function backoffDelayMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return POLL_INTERVAL_MS;
  return Math.min(POLL_INTERVAL_MS * 2 ** (consecutiveFailures - 1), MAX_BACKOFF_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const HEARTBEAT_INTERVAL_MS = 1_000;

/** OTA-039: stable per-process id (no customer data). WORKER_ID wins so
 *  ops can name instances; otherwise hostname+pid distinguishes restarts. */
export function workerId(env: NodeJS.ProcessEnv = process.env): string {
  return env.WORKER_ID?.trim() || `${hostname()}-${process.pid}`;
}

export const HEARTBEAT_SQL = `
  INSERT INTO worker_heartbeats (worker_id, started_at, last_seen_at, poll_count)
  VALUES ($1, now(), now(), 1)
  ON CONFLICT (worker_id) DO UPDATE
    SET last_seen_at = now(), poll_count = worker_heartbeats.poll_count + 1`;

/**
 * OTA-039 (#40): upsert this worker's heartbeat. Best-effort by design —
 * a heartbeat failure must never stop hold processing; the stale
 * heartbeat it leaves behind is exactly the WORKER_DOWN signal.
 */
export async function writeHeartbeat(db: Db, id: string): Promise<void> {
  const client = await db.connect();
  try {
    await client.query(HEARTBEAT_SQL, [id]);
  } finally {
    client.release();
  }
}

export async function runWorker(
  db: Db,
  shouldStop: () => boolean,
  sender: NotificationSender = senderFromEnv(),
  provider: HoldProvider = holdProviderFromEnv(),
): Promise<void> {
  let failures = 0;
  const id = workerId();
  let lastHeartbeatAt = 0;
  let lastRetentionAt = 0;
  while (!shouldStop()) {
    try {
      // OTA-068: hourly retention purge of expired ephemeral rows
      // (lookup grants/challenges/OTP outbox, stale searches/quotes,
      // terminal notifications, dead heartbeats). Best-effort like
      // the heartbeat: a purge failure is logged (counts/message
      // only) and retried next hour, never blocks hold processing.
      if (Date.now() - lastRetentionAt >= RETENTION_INTERVAL_MS) {
        lastRetentionAt = Date.now();
        await purgeExpiredEphemeralData(db)
          .then((counts) => {
            const total = Object.values(counts).reduce((a, b) => a + b, 0);
            if (total > 0) {
              console.log(`[worker] retention purge deleted=${total} ${JSON.stringify(counts)}`);
            }
          })
          .catch((err: unknown) => {
            console.error(`[worker] retention purge failed: ${safeErrorMessage(err)}`);
          });
      }
      if (Date.now() - lastHeartbeatAt >= HEARTBEAT_INTERVAL_MS) {
        lastHeartbeatAt = Date.now();
        await writeHeartbeat(db, id).catch((err: unknown) => {
          console.error(
            `[worker] heartbeat failed: ${safeErrorMessage(err)}`,
          );
        });
      }
      const outcome = await processOnce(db, new Date(), provider);
      // OTA-041: drain one OTP + one notification per poll and queue
      // reminders entering their window. Logs carry ids/kind/status
      // only — never destination, OTP or order code.
      const otp = await processOtpOnce(db, sender);
      if (otp.action !== "idle") {
        console.log(`[worker] otp ${otp.action} outbox=${otp.outboxId} channel=${otp.channel}`);
      }
      await enqueueDueReminders(db);
      const notice = await processNotificationOnce(db, sender);
      if (notice.action !== "idle") {
        console.log(
          `[worker] notify ${notice.action} kind=${notice.kind} notification=${notice.notificationId} order=${notice.orderId} attempts=${notice.attempts}`,
        );
      }
      failures = 0;
      if (outcome.action === "idle" && otp.action === "idle" && notice.action === "idle") {
        await sleep(POLL_INTERVAL_MS);
      } else if (outcome.action === "idle") {
        // Notification/OTP work happened; yield briefly, then poll again.
        await sleep(10);
      } else if ("retrieveId" in outcome) {
        // OTA-031: a re-read resolved (retrieved / retrieve-stale /
        // retrieve-skipped) — no hold command involved.
        console.log(
          `[worker] retrieve ${outcome.action} retrieve=${outcome.retrieveId} order=${outcome.orderId} scenario=${outcome.scenario ?? "success"}`,
        );
      } else {
        // Drain promptly, but still yield so a hot queue cannot starve timers.
        console.log(
          `[worker] hold ${outcome.action} command=${outcome.commandId} order=${outcome.orderId} scenario=${outcome.scenario ?? "success"} attempts=${outcome.attempts}`,
        );
      }
    } catch (err) {
      failures += 1;
      const delay = backoffDelayMs(failures);
      const message = safeErrorMessage(err);
      console.error(`[worker] poll failed (attempt ${failures}), retry in ${delay}ms: ${message}`);
      await sleep(delay);
    }
  }
}

async function main(): Promise<void> {
  // OTA-006/#162: production+fake without the explicit demo opt-in,
  // an unsupported PROVIDER_MODE, or airdata-dev without key/dev
  // host fails fast before polling hold commands.
  resolveProviderMode();
  // OTA-057: fail fast when production has no itinerary-link
  // signing secret (or a malformed TTL/base URL) instead of
  // minting customer links with the dev placeholder at send time.
  assertItineraryLinkConfigured();
  // OTA-068: same fail-fast for the PII key the worker decrypts
  // notification destinations / OTPs with.
  assertPiiKeyConfigured();
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error("[worker] DATABASE_URL is not set; cannot poll hold_commands");
    process.exitCode = 1;
    return;
  }
  const pool = new Pool({ connectionString, max: 2 });
  // A pool-level error (e.g. idle client dropped) must not crash the loop;
  // the next poll surfaces real failures through backoff.
  pool.on("error", (err) => {
    console.error(`[worker] pool error: ${safeErrorMessage(err)}`);
  });

  let stopping = false;
  const stop = (signal: string) => {
    console.log(`[worker] ${signal} received, finishing current poll then exiting`);
    stopping = true;
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));

  console.log(
    `[worker] polling hold_commands every ${POLL_INTERVAL_MS}ms (providerMode=${workerStatus().providerMode})`,
  );
  try {
    await runWorker(pool as unknown as Db, () => stopping);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

if (process.argv[1]?.endsWith("index.js") || process.argv[1]?.endsWith("index.ts")) {
  main().catch((err: unknown) => {
    console.error(`[worker] fatal: ${safeErrorMessage(err)}`);
    process.exitCode = 1;
  });
}
