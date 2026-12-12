/**
 * OTA-020 (#21): filtered provider-response samples in MongoDB.
 *
 * Purpose: keep a small, privacy-safe sample of what the provider
 * returned for each search, so support/debugging can replay a pricing or
 * availability dispute without touching customer data. Only the fields
 * listed in `buildSearchSample` are ever recorded — the projection is an
 * allowlist, so a field that is not named here cannot leak into MongoDB
 * even if the raw provider payload carries it (session id, contact,
 * tokens, API keys, PNR/OTP, ...).
 *
 * Guarantees:
 * - A sample sink never throws and never blocks the booking flow:
 *   `record()` always resolves; the API calls it fire-and-forget.
 *   WARNING (#133): never `await record()` on a request path — when
 *   MongoDB is unreachable it can take ~2s (server-selection timeout)
 *   to resolve, even though it never rejects. A 60s cooldown after a
 *   failed write keeps later calls cheap until Mongo recovers.
 *   MongoDB down (or unset MONGO_URL) degrades to the in-memory sink
 *   and booking on the fake provider keeps working (acceptance: "Tắt
 *   MongoDB vẫn đặt được trên fake").
 * - TTL 7 days: MongoDB TTL index on `recordedAt` (stored as a BSON
 *   Date — a string would never expire); the memory sink prunes expired
 *   samples on every record.
 * - Quota: one sample per searchId (unique index / dedupe) plus a
 *   100-sample cap for the memory sink; over-quota samples are dropped
 *   and counted in `droppedQuota`.
 * - Write-error metric: `writeErrors` counts failed MongoDB writes
 *   (and is visible in GET /health as `samples`); failures only warn to
 *   the log, never with sample content.
 */
import { MongoClient, type Collection } from "mongodb";
import type { FlightOffer, PassengerCounts, Scenario } from "@ota/contracts";
import { redactText } from "./observability.js";

/** Samples live 7 days, then MongoDB's TTL monitor removes them. */
export const SAMPLE_TTL_MS = 7 * 24 * 3600_000;
export const SAMPLE_TTL_SECONDS = 7 * 24 * 3600;
/** Memory fallback keeps at most this many samples (quota). */
export const MEMORY_MAX_SAMPLES = 100;
export const MONGO_COLLECTION = "provider_samples";
/** Fail fast when MongoDB is unreachable so a dead database never
 *  delays a search response; a failed write then cools down for 60s
 *  before the sink tries again (no retry storm per search). */
const MONGO_SERVER_SELECTION_TIMEOUT_MS = 2000;
const MONGO_WRITE_COOLDOWN_MS = 60_000;

export interface SampleFarePackage {
  packageId: string;
  name: string;
  fareGroup: string;
  bookingClass: string;
  baggageKg: number;
  cabinBaggageKg: number;
  checkedPieces: number | undefined;
  cabinPieces: number | undefined;
  totalPriceVnd: number;
  serviceFeeVnd: number;
}
export interface SampleOffer {
  offerId: string;
  airlineCode: string;
  flightNumber: string;
  departureAt: string;
  arrivalAt: string;
  durationMinutes: number;
  stops: number;
  farePackages: SampleFarePackage[];
}
/**
 * Allowlisted sample of one provider search response. Deliberately has
 * NO sessionId, NO passenger names/contact, NO tokens/keys, NO PNR/OTP.
 */
export interface ProviderSample {
  searchId: string;
  provider: string;
  providerRef: string;
  scenario: Scenario;
  origin: string;
  destination: string;
  departureDate: string;
  passengers: PassengerCounts;
  offers: SampleOffer[];
  recordedAt: string; // ISO 8601; stored as a BSON Date in MongoDB
}

export interface SampleMetrics {
  backend: "mongo" | "memory";
  recorded: number;
  droppedQuota: number;
  writeErrors: number;
}

export interface SampleSink {
  /** Never throws: a failed write is counted, never propagated. */
  record(sample: ProviderSample): Promise<void>;
  metrics(): SampleMetrics;
  close(): Promise<void>;
}

/**
 * Project raw offers onto the allowlist. Only the fields copied here
 * reach any sink — extra properties on the input (contact, tokens, ...)
 * are dropped by construction, never by a denylist that could miss one.
 */
export function buildSearchSample(input: {
  searchId: string;
  provider: string;
  providerRef: string;
  scenario: Scenario;
  origin: string;
  destination: string;
  departureDate: string;
  passengers: PassengerCounts;
  offers: FlightOffer[];
  recordedAt?: string;
}): ProviderSample {
  return {
    searchId: input.searchId,
    provider: input.provider,
    providerRef: input.providerRef,
    scenario: input.scenario,
    origin: input.origin,
    destination: input.destination,
    departureDate: input.departureDate,
    passengers: {
      adults: input.passengers.adults,
      children: input.passengers.children,
      infants: input.passengers.infants,
    },
    offers: input.offers.map((o) => ({
      offerId: o.offerId,
      airlineCode: o.airlineCode,
      flightNumber: o.flightNumber,
      departureAt: o.departureAt,
      arrivalAt: o.arrivalAt,
      durationMinutes: o.durationMinutes,
      stops: o.stops,
      farePackages: o.farePackages.map((p) => ({
        packageId: p.packageId,
        name: p.name,
        fareGroup: p.fareGroup,
        bookingClass: p.bookingClass,
        baggageKg: p.baggageKg,
        cabinBaggageKg: p.cabinBaggageKg,
        checkedPieces: p.checkedPieces,
        cabinPieces: p.cabinPieces,
        totalPriceVnd: p.totalPriceVnd,
        serviceFeeVnd: p.serviceFeeVnd,
      })),
    })),
    recordedAt: input.recordedAt ?? new Date().toISOString(),
  };
}

function pruneExpired(map: Map<string, ProviderSample>, now: number): void {
  for (const [key, sample] of map) {
    if (Date.parse(sample.recordedAt) + SAMPLE_TTL_MS <= now) map.delete(key);
  }
}

/** Fallback when MONGO_URL is unset, and the test double. Bounded,
 *  deduped per searchId, TTL-pruned — same semantics as the Mongo sink. */
export class MemorySampleSink implements SampleSink {
  private samples = new Map<string, ProviderSample>();
  private counters = { recorded: 0, droppedQuota: 0, writeErrors: 0 };

  async record(sample: ProviderSample): Promise<void> {
    pruneExpired(this.samples, Date.now());
    if (this.samples.has(sample.searchId)) {
      this.counters.droppedQuota += 1;
      return;
    }
    if (this.samples.size >= MEMORY_MAX_SAMPLES) {
      this.counters.droppedQuota += 1;
      return;
    }
    this.samples.set(sample.searchId, sample);
    this.counters.recorded += 1;
  }

  metrics(): SampleMetrics {
    return { backend: "memory", ...this.counters };
  }

  /** Inspection helper for tests: samples currently retained. */
  size(): number {
    pruneExpired(this.samples, Date.now());
    return this.samples.size;
  }

  async close(): Promise<void> {}
}

export class MongoSampleSink implements SampleSink {
  private client: MongoClient | null = null;
  private collection: Collection | null = null;
  private indexesReady = false;
  private unavailableUntil = 0;
  private counters = { recorded: 0, droppedQuota: 0, writeErrors: 0 };

  constructor(
    private readonly url: string,
    private readonly collectionName: string = MONGO_COLLECTION,
  ) {}

  private async ensureCollection(): Promise<Collection | null> {
    if (this.collection) return this.collection;
    if (Date.now() < this.unavailableUntil) return null;
    const client = new MongoClient(this.url, {
      serverSelectionTimeoutMS: MONGO_SERVER_SELECTION_TIMEOUT_MS,
      connectTimeoutMS: MONGO_SERVER_SELECTION_TIMEOUT_MS,
    });
    try {
      await client.connect();
      const db = client.db();
      const collection = db.collection(this.collectionName);
      if (!this.indexesReady) {
        try {
          // One sample per search (quota) + TTL expiry. Index setup must
          // not break sampling: if it fails, inserts still go through.
          await collection.createIndex({ searchId: 1 }, { unique: true });
          await collection.createIndex(
            { recordedAt: 1 },
            { expireAfterSeconds: SAMPLE_TTL_SECONDS },
          );
          this.indexesReady = true;
        } catch (e) {
          this.counters.writeErrors += 1;
          console.warn(
            "[samples] mongo index setup failed (sampling continues):",
            redactText(e instanceof Error ? e.message : String(e)),
          );
        }
      }
      this.client = client;
      this.collection = collection;
      return collection;
    } catch (e) {
      this.counters.writeErrors += 1;
      this.unavailableUntil = Date.now() + MONGO_WRITE_COOLDOWN_MS;
      await client.close().catch(() => undefined);
      console.warn(
        "[samples] mongo unavailable, sampling paused 60s:",
        redactText(e instanceof Error ? e.message : String(e)),
      );
      return null;
    }
  }

  async record(sample: ProviderSample): Promise<void> {
    const collection = await this.ensureCollection();
    if (!collection) return; // Mongo down: counted above, booking unaffected
    try {
      // recordedAt must be a BSON Date for the TTL index to expire it.
      await collection.insertOne({ ...sample, recordedAt: new Date(sample.recordedAt) });
      this.counters.recorded += 1;
    } catch (e) {
      if ((e as { code?: number }).code === 11000) {
        // Duplicate searchId: quota — one sample per search.
        this.counters.droppedQuota += 1;
        return;
      }
      this.counters.writeErrors += 1;
      this.unavailableUntil = Date.now() + MONGO_WRITE_COOLDOWN_MS;
      console.warn(
        "[samples] mongo write failed, sampling paused 60s:",
        redactText(e instanceof Error ? e.message : String(e)),
      );
    }
  }

  metrics(): SampleMetrics {
    return { backend: "mongo", ...this.counters };
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.close().catch(() => undefined);
      this.client = null;
      this.collection = null;
      this.indexesReady = false;
    }
  }
}

/**
 * MONGO_URL set -> MongoDB sink; unset -> bounded in-memory sink.
 * Either way the API keeps working when MongoDB is down.
 */
export function createSampleSink(env: NodeJS.ProcessEnv = process.env): SampleSink {
  if (env.MONGO_URL) return new MongoSampleSink(env.MONGO_URL);
  return new MemorySampleSink();
}
