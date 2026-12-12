/**
 * Idempotent PostgreSQL schema for the S0 fake demo. PostgreSQL is the
 * source of truth for searches/quotes/orders/hold_commands; Redis/Mongo exist
 * in compose but are not used by the demo flow yet (tech debt, OTA-005).
 * Unique constraints are the last line of defence against double-booking:
 * one order per quote, one hold command per order, one result per
 * idempotency key.
 */
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";
import { AIRLINE_CATALOG, AIRPORT_CATALOG } from "./catalog.js";
import type { Pool } from "pg";

export const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS "SystemConfig" (
  id TEXT PRIMARY KEY DEFAULT 'global',
  config JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS flight_searches (
  search_id UUID PRIMARY KEY,
  session_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  departure_date TEXT NOT NULL,
  passengers JSONB NOT NULL,
  scenario TEXT NOT NULL DEFAULT 'success',
  status TEXT NOT NULL DEFAULT 'COMPLETED',
  -- OTA-018: search-cache binding (session + provider ref + expiry + fee version).
  expires_at TIMESTAMPTZ,
  provider_ref TEXT,
  fee_version INTEGER,
  offers JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- OTA-018: backfill for databases created before these columns existed.
ALTER TABLE flight_searches ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE flight_searches ADD COLUMN IF NOT EXISTS provider_ref TEXT;
ALTER TABLE flight_searches ADD COLUMN IF NOT EXISTS fee_version INTEGER;
CREATE TABLE IF NOT EXISTS quotes (
  quote_id UUID PRIMARY KEY,
  search_id UUID NOT NULL REFERENCES flight_searches(search_id),
  session_id TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  status TEXT NOT NULL,
  total_price_vnd INTEGER NOT NULL,
  previous_total_price_vnd INTEGER,
  service_fee_vnd INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  offer JSONB NOT NULL,
  passengers JSONB NOT NULL,
  scenario TEXT NOT NULL DEFAULT 'success',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS quotes_session_idx ON quotes(session_id);
CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY,
  order_code TEXT NOT NULL UNIQUE,
  quote_id UUID NOT NULL UNIQUE REFERENCES quotes(quote_id),
  session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  total_price_vnd BIGINT NOT NULL,
  service_fee_vnd INTEGER NOT NULL,
  hold_code TEXT,
  hold_until TIMESTAMPTZ,
  pay_by TIMESTAMPTZ,
  contact JSONB NOT NULL,
  offer JSONB NOT NULL,
  scenario TEXT NOT NULL DEFAULT 'success',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_session_idx ON orders(session_id);
-- OTA-028: immutable price snapshot accepted at order time (see
-- docs/order-snapshot.md). Backfill for pre-OTA-028 rows: NULL here means
-- "rebuilt from the stored offer" (store.snapshotFromRow), never a
-- recorded acceptance.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS price_snapshot JSONB;
CREATE TABLE IF NOT EXISTS order_passengers (
  id SERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  date_of_birth TEXT NOT NULL
);
-- Agreed API<->worker shape (dev3 owns apps/worker): worker polls
-- status='PENDING', marks DISPATCHING before calling the provider, and
-- UPDATEs orders.status/hold_code/hold_until. UNIQUE(order_id) enforces
-- exactly one hold command per order.
CREATE TABLE IF NOT EXISTS hold_commands (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id),
  client_ref TEXT UNIQUE NOT NULL,
  scenario TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hold_commands_poll_idx ON hold_commands(status, created_at);
-- OTA-029 (#30): append-only domain-event log (transactional outbox
-- audit trail). Every order/book state change writes its event in the
-- SAME transaction as the state change itself, so a committed order can
-- never lack its ORDER_CREATED event and a rolled-back attempt can never
-- leave an orphan event. Payload carries only non-PII facts (ids, totals,
-- command refs) — never names, emails, phones or dates of birth.
-- seq is the total order of events; created_at ties inside one
-- transaction are resolved by it.
CREATE TABLE IF NOT EXISTS order_events (
  seq BIGSERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id),
  type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events(order_id, seq);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  session_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, operation, key)
);
CREATE TABLE IF NOT EXISTS airports (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  city TEXT NOT NULL,
  country_code TEXT NOT NULL,
  timezone TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS airlines (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  country_code TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export async function runMigrations(pool: Pool): Promise<void> {
  await pool.query(MIGRATION_SQL);
  // Seed Muse defaults once; never overwrite PO-edited config.
  await pool.query(
    `INSERT INTO "SystemConfig" (id, config, version) VALUES ('global', $1::jsonb, $2)
     ON CONFLICT (id) DO NOTHING`,
    [JSON.stringify(DEFAULT_SYSTEM_CONFIG), DEFAULT_SYSTEM_CONFIG.version],
  );
  // OTA-015 (#16): mirror the code catalog into DB (idempotent upsert;
  // catalog fields win, rows are never deleted here so provider mappings
  // referencing a retired code keep their FK target).
  for (const a of AIRPORT_CATALOG) {
    await pool.query(
      `INSERT INTO airports (code, name, city, country_code, timezone, active, aliases)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
       ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, city=EXCLUDED.city,
         country_code=EXCLUDED.country_code, timezone=EXCLUDED.timezone,
         active=EXCLUDED.active, aliases=EXCLUDED.aliases, updated_at=now()`,
      [a.code, a.name, a.city, a.countryCode, a.timezone, a.active, JSON.stringify(a.aliases)],
    );
  }
  for (const a of AIRLINE_CATALOG) {
    await pool.query(
      `INSERT INTO airlines (code, name, country_code, active, aliases)
       VALUES ($1,$2,$3,$4,$5::jsonb)
       ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name,
         country_code=EXCLUDED.country_code, active=EXCLUDED.active,
         aliases=EXCLUDED.aliases, updated_at=now()`,
      [a.code, a.name, a.countryCode, a.active, JSON.stringify(a.aliases)],
    );
  }
}
