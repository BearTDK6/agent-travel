/**
 * Worker process (separate from api): PostgreSQL outbox consumer for hold
 * commands, sync and notifications. Scaffold only — the outbox loop lands
 * with OTA-005/OTA-029. On restart it must re-read durable state before
 * acting; never guess whether a provider command was already sent.
 */
export function workerStatus(): { status: string; providerMode: string } {
  return { status: "idle", providerMode: process.env.PROVIDER_MODE ?? "fake" };
}

if (process.argv[1]?.endsWith("index.js") || process.argv[1]?.endsWith("index.ts")) {
  console.log("[worker] scaffold idle, waiting for outbox implementation (OTA-005)");
  setInterval(() => undefined, 60_000);
}
