/**
 * Idempotent PostgreSQL schema for the S0 fake demo. PostgreSQL is the
 * source of truth for searches/quotes/orders/hold_commands; MongoDB exists
 * in compose for filtered error samples only (#133: no Redis service —
 * no code path uses it).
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
  -- OTA-RT-01 (#160): round-trip search (legacy rows read OW / NULL).
  trip_type TEXT,
  return_date TEXT,
  offers JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- OTA-018: backfill for databases created before these columns existed.
ALTER TABLE flight_searches ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE flight_searches ADD COLUMN IF NOT EXISTS provider_ref TEXT;
ALTER TABLE flight_searches ADD COLUMN IF NOT EXISTS fee_version INTEGER;
-- OTA-RT-01 (#160): backfill for databases created before RT search.
ALTER TABLE flight_searches ADD COLUMN IF NOT EXISTS trip_type TEXT;
ALTER TABLE flight_searches ADD COLUMN IF NOT EXISTS return_date TEXT;
-- #162: server-only provider book snapshot (Airdata fareValue etc.).
-- NEVER returned to the FE; copied search -> quote -> order so the
-- worker books from the server snapshot, not from client prices.
ALTER TABLE flight_searches ADD COLUMN IF NOT EXISTS provider_snapshot JSONB;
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
-- #162: provider snapshot copies + Airdata draft booking code
-- (while AWAITING_PAYMENT; not a PNR, not a hold code).
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS provider_snapshot JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_snapshot JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_booking_code TEXT;
-- #171: provider paymentStatus (Airdata QR flow) recorded by the
-- worker; NULL for fake/legacy orders. PAID-like + HELD means the
-- provider already took the money — never invite a second payment.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_payment_status TEXT;
-- #171: provider QR payment instructions (qrCodeUrl, bank fields,
-- paymentCode, paymentAmountVnd) recorded by the worker from the
-- Airdata book/order response; NULL for fake/legacy orders. The API
-- exposes it ONLY while the order is AWAITING_PAYMENT.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS provider_payment_instructions JSONB;
-- OTA-030: what the provider confirmed at book time (see
-- docs/booking-reconciliation.md). NULL until the worker records a hold
-- outcome: pnr is the provider booking reference, booked_total_price_vnd
-- the confirmed total, price_delta_vnd = booked − accepted total.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pnr TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS booked_total_price_vnd BIGINT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS price_delta_vnd BIGINT;
-- OTA-030: safe reconciliation log (append-only). One row per hold
-- outcome, written in the SAME transaction as the status change it
-- records (like order_events, OTA-029). reference_hash is sha256 of
-- the provider reference — the log never stores a PNR / hold code /
-- client_ref in cleartext, so ops can match it against provider records
-- by hashing without the log itself leaking a usable booking code.
-- price_delta_vnd is NULL for outcomes without a confirmed price
-- (UNKNOWN, REJECTED). Rows are never updated or deleted.
CREATE TABLE IF NOT EXISTS reconciliation_log (
  id BIGSERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id),
  command_id UUID NOT NULL,
  outcome TEXT NOT NULL,
  reference_hash TEXT NOT NULL,
  price_delta_vnd BIGINT,
  note TEXT NOT NULL DEFAULT '',
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reconciliation_log_order_idx ON reconciliation_log(order_id, id);
-- OTA-031 (TC-25): retrieve requests — the outbox for re-reading an
-- order from the provider (see docs/retrieve.md). The API only queues;
-- the worker applies the provider state, so the API never calls the
-- provider itself. One PENDING request per order (partial unique index)
-- so a double-tap on "read again" cannot queue two syncs. outcome is
-- APPLIED (a newer provider state was stored), STALE (already current
-- or older than what is stored — nothing overwritten) or NOT_READY
-- (no provider outcome to read yet: DRAFT/PENDING). Rows are never
-- deleted; they are the audit trail of every re-read.
CREATE TABLE IF NOT EXISTS retrieve_requests (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id),
  session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  outcome TEXT,
  source_version BIGINT,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS retrieve_requests_one_pending_idx
  ON retrieve_requests(order_id) WHERE status = 'PENDING';
-- OTA-031: versioned sync state on the order itself. retrieve_version
-- is the provider-side version of the last applied sync (0 = never
-- synced); last_retrieved_at is the wall time of that sync (NULL =
-- never synced). A retrieve applies only when its sourceVersion is
-- strictly greater — an older provider event can never overwrite the
-- order, whatever order the events arrive in.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS retrieve_version BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS last_retrieved_at TIMESTAMPTZ;
-- OTA-032: payment lock + support escalation (see docs/lost-response.md).
-- payment_lock_expires_at is set when the hold is dispatched (= hold
-- deadline); the worker expires HELD/UNKNOWN orders past it instead of
-- locking payment/re-booking forever. support_escalated_at is set when
-- reconcile-by-reference stays inconclusive past the attempt limit and
-- the order moves to SUPPORT_REVIEW (lock released at hand-off).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_lock_expires_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS support_escalated_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS order_passengers (
  id SERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  date_of_birth TEXT NOT NULL
);
-- OTA-033: infant -> associated adult (index in the order's passenger
-- list); NULL for ADT/CHD and pre-OTA-033 rows.
ALTER TABLE order_passengers ADD COLUMN IF NOT EXISTS associated_adult_index INTEGER;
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
-- OTA-032: bounded reconcile-by-reference. reconcile_attempts counts
-- inconclusive lookups (never re-sends of Book — that is attempts);
-- next_reconcile_at is the backoff schedule; escalated_at marks the
-- hand-off to support, after which the worker never touches the
-- command again.
ALTER TABLE hold_commands ADD COLUMN IF NOT EXISTS reconcile_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hold_commands ADD COLUMN IF NOT EXISTS next_reconcile_at TIMESTAMPTZ;
ALTER TABLE hold_commands ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ;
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
-- OTA-032 backfill: orders held before the payment-lock column existed
-- lock until their hold deadline, exactly like newly dispatched holds.
UPDATE orders SET payment_lock_expires_at = hold_until
 WHERE payment_lock_expires_at IS NULL AND hold_until IS NOT NULL
   AND status IN ('HELD', 'UNKNOWN');
-- OTA-039 (#40): worker heartbeat for outbox monitoring. Each worker
-- process upserts its own row every poll (throttled to 1/s); the API
-- reads the freshest row to tell "worker stopped" from "queue empty".
-- Rows are never deleted by the app: a stale row is exactly the signal
-- ops needs, and worker_id carries no customer data.
CREATE TABLE IF NOT EXISTS worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  poll_count BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS airlines (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  country_code TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- OTA-040 (TC-26/TC-27): cross-device order lookup. A challenge row is
-- written for EVERY lookup request (order_id NULL = decoy: no match,
-- ambiguous shared code, or contact mismatch) so responses and stored
-- state never reveal whether an order exists. otp_hash is an HMAC, never
-- the OTP; attempts/expiry/consumed_at enforce one-time use. The outbox
-- row exists only for a real match and holds destination + OTP encrypted
-- (pii.ts) until the sender (OTA-041 / real provider) delivers and
-- clears it; rows past expires_at must never be sent.
CREATE TABLE IF NOT EXISTS order_lookup_challenges (
  id UUID PRIMARY KEY,
  order_id UUID REFERENCES orders(id),
  session_id TEXT NOT NULL,
  request_key_hash TEXT NOT NULL,
  contact_hash TEXT NOT NULL,
  otp_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_lookup_challenges_key_idx
  ON order_lookup_challenges(request_key_hash, created_at);
CREATE INDEX IF NOT EXISTS order_lookup_challenges_session_idx
  ON order_lookup_challenges(session_id, created_at);
CREATE TABLE IF NOT EXISTS order_lookup_otp_outbox (
  id UUID PRIMARY KEY,
  challenge_id UUID NOT NULL REFERENCES order_lookup_challenges(id),
  channel TEXT NOT NULL,
  destination_encrypted TEXT NOT NULL,
  otp_encrypted TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- #125 two-phase outbox: updated_at is the claim clock. The worker
-- commits status='SENDING' + updated_at before sending, sends
-- outside the transaction, then records the outcome separately; a
-- stale SENDING row is reclaimed with the same idempotency key.
-- Notification rows reuse their existing updated_at the same way
-- (status gains SENDING; no DDL needed there).
ALTER TABLE order_lookup_otp_outbox
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- OTA-040: the read grant issued after a correct OTP. Only the token
-- hash is stored; scope is one order, read-only, bound to the session
-- that proved the OTP, and it expires (15 minutes) on its own.
CREATE TABLE IF NOT EXISTS order_lookup_grants (
  grant_hash TEXT PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id),
  session_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_pnr_idx ON orders(upper(pnr));
-- OTA-041 (TC-30): transactional notification outbox (see
-- docs/notifications.md). One row per customer-facing event, written in
-- the SAME transaction as the order state change it announces;
-- dedupe_key UNIQUE is the lock against double-sending the same event
-- (reconcile re-runs, worker restarts). destination_encrypted copies the
-- already-encrypted contact email (enc:v1:, pii.ts) and is cleared once
-- sent/skipped/failed for good. payload holds ONLY masked facts
-- (masked order code, route, departure, total, hold deadline) — never
-- PNR, hold code, contact or passenger data, so the rendered template
-- cannot leak what it never receives. scheduled_for is the reminder
-- time for HOLD_EXPIRY_REMINDER; next_attempt_at is the send-retry
-- backoff. A send failure never touches the order row.
-- OTA-057 (#58): kind TICKET_ISSUED reuses this table unchanged (kind
-- is TEXT, no new column): queued by the API store in the TICKETED
-- transaction with dedupe_key order:{id}:TICKET_ISSUED:{attemptId}
-- (one row per ticket version) and payload attemptId +
-- documentsMasked. The signed itinerary link is minted by the worker
-- at send time and never stored here. Because no DDL changes, a
-- restore drill (OTA-052) quarantines PENDING TICKET_ISSUED rows with
-- the same generic UPDATE as every other kind, and pre-OTA-057
-- backups drill unchanged (docs/itinerary-delivery.md).
CREATE TABLE IF NOT EXISTS notification_outbox (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id),
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL DEFAULT 'email',
  destination_encrypted TEXT NOT NULL DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempts INTEGER NOT NULL DEFAULT 0,
  scheduled_for TIMESTAMPTZ NOT NULL DEFAULT now(),
  next_attempt_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notification_outbox_due_idx
  ON notification_outbox(status, scheduled_for, next_attempt_at);
-- OTA-042 (#43): support console (see docs/support-console.md). One case
-- row per order a staff member has touched; assignee NULL = released /
-- unassigned (the row stays so claimed history is not lost). Notes are
-- staff-authored and append-only in practice (no update/delete path in
-- the API). The audit log is append-only: every search/view/claim/
-- release/note/sync and every denied attempt, with detail limited to
-- non-PII facts (criteria types, code hash, counts — never raw code,
-- contact or note body). order_id is NULL only for AUTH_DENIED rows,
-- where no order was (or could be) identified.
CREATE TABLE IF NOT EXISTS support_cases (
  order_id UUID PRIMARY KEY REFERENCES orders(id),
  assignee TEXT,
  claimed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_cases_assignee_idx ON support_cases(assignee);
CREATE TABLE IF NOT EXISTS support_notes (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id),
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_notes_order_idx ON support_notes(order_id, created_at);
CREATE TABLE IF NOT EXISTS support_audit (
  id BIGSERIAL PRIMARY KEY,
  order_id UUID REFERENCES orders(id),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_audit_order_idx ON support_audit(order_id, id);
CREATE INDEX IF NOT EXISTS support_audit_actor_idx ON support_audit(actor, created_at);
-- OTA-043 (#44): multi-PNR legs + schedule-change tracking (see
-- docs/multi-pnr.md). One row per direction: a round trip can hold a
-- PNR per direction, and one direction can be refused while the other
-- is held (order status PARTIAL, payment blocked). departure_at is the
-- current departure; previous_departure_at + schedule_changed record a
-- provider schedule change. Orders created before OTA-043 have no rows
-- here — the API synthesizes the outbound leg on read (store.ts).
CREATE TABLE IF NOT EXISTS order_pnrs (
  order_id UUID NOT NULL REFERENCES orders(id),
  direction TEXT NOT NULL,
  status TEXT NOT NULL,
  pnr TEXT,
  passenger_count INTEGER NOT NULL DEFAULT 0,
  departure_at TIMESTAMPTZ,
  previous_departure_at TIMESTAMPTZ,
  schedule_changed BOOLEAN NOT NULL DEFAULT false,
  reason TEXT,
  -- OTA-RT-01 (#160): per-direction hold code / pure fare / deadlines.
  hold_code TEXT,
  total_price_vnd BIGINT,
  hold_until TIMESTAMPTZ,
  pay_by TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, direction)
);
-- OTA-RT-01 (#160): backfill for order_pnrs created before RT legs.
ALTER TABLE order_pnrs ADD COLUMN IF NOT EXISTS hold_code TEXT;
ALTER TABLE order_pnrs ADD COLUMN IF NOT EXISTS total_price_vnd BIGINT;
ALTER TABLE order_pnrs ADD COLUMN IF NOT EXISTS hold_until TIMESTAMPTZ;
ALTER TABLE order_pnrs ADD COLUMN IF NOT EXISTS pay_by TIMESTAMPTZ;
-- OTA-043: when the provider last moved a departure on this order.
-- Non-NULL blocks payment (pay_by / payment lock cleared by worker)
-- until support resolves the change with the customer.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS schedule_changed_at TIMESTAMPTZ;
-- OTA-044 (#45): when the provider-confirmed total after a hold first
-- differed from the accepted total (price_delta_vnd <> 0). Non-NULL
-- blocks payment (pay_by / payment lock cleared, support escalated by
-- the worker) until staff resolve the difference with the customer —
-- a post-hold price move is never silently charged. See
-- docs/price-mismatch.md.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS price_mismatch_at TIMESTAMPTZ;
-- OTA-053 (#54): payment transactions (see docs/payment-transaction.md).
-- One row per gateway session opened for a HELD order; amount_vnd is
-- copied from the order's server-side total, never from the client.
-- gateway is 'fake' until a real gateway contract/sandbox exists
-- (OTA-045/051) and redirect_url points at the fake gateway (.invalid);
-- the endpoint that creates these rows is disabled unless
-- PAYMENT_GATEWAY_MODE=fake outside production. The partial unique
-- index is the last line of defence for "one OPEN transaction per
-- order" (two tabs share it); creation also locks the order row
-- (store.ts). expires_at = min(created + 15m, deadline - 10m buffer)
-- so a session can never outlive the hold. Rows are never deleted:
-- EXPIRED rows are the audit trail, and a restore drill expires every
-- OPEN row before the restored DB may serve (scripts/restore-drill.sh).
CREATE TABLE IF NOT EXISTS payment_transactions (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id),
  amount_vnd BIGINT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'VND',
  status TEXT NOT NULL DEFAULT 'OPEN',
  gateway TEXT NOT NULL DEFAULT 'fake',
  redirect_url TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_transactions_one_open_idx
  ON payment_transactions(order_id) WHERE status = 'OPEN';
CREATE INDEX IF NOT EXISTS payment_transactions_order_idx
  ON payment_transactions(order_id, created_at);
-- OTA-054 (#55): verified IPN result (see docs/payment-ipn.md). Status
-- gains PAID/FAILED (OPEN -> PAID/FAILED exactly once, under the row
-- lock in store.ts; duplicates/conflicts write nothing).
-- gateway_transaction_id is the gateway's reference from the verified
-- callback, result_at when it was recorded; both NULL until then,
-- including on rows written before these columns existed. The partial
-- unique index stops one gateway reference being recorded on two
-- transactions. No signature or secret is ever stored. A restore
-- drill still only expires OPEN rows (scripts/restore-drill.sh does
-- not reference these columns, so pre-OTA-054 backups drill fine).
ALTER TABLE payment_transactions
  ADD COLUMN IF NOT EXISTS gateway_transaction_id TEXT;
ALTER TABLE payment_transactions
  ADD COLUMN IF NOT EXISTS result_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS payment_transactions_gateway_ref_idx
  ON payment_transactions(gateway_transaction_id)
  WHERE gateway_transaction_id IS NOT NULL;
-- OTA-055 (#56): payment reconciliation, late payment, refund records
-- (see docs/payment-reconciliation.md). Status gains LATE_PAID (a
-- verified PAID that arrived after expiry — recorded + handed to an
-- unassigned support case, never ticketed) and REFUNDED (recorded
-- refunds reached 100% of the paid amount). payment_refunds is the
-- evidence-backed recording staff make when money is returned
-- outside this API: recording only, no transfer happens here (no
-- real gateway yet, OTA-051). evidence_ref is an opaque evidence
-- code (safe charset enforced by the API), never customer data.
-- idempotency_key is unique so a staff retry can never double-record;
-- the cumulative cap (sum <= paid amount) is enforced in store.ts
-- under the order + transaction row locks. Rows are never updated or
-- deleted — refund history survives a restore drill untouched
-- (scripts/restore-drill.sh only expires OPEN transactions and
-- guards this table's existence for pre-OTA-055 backups).
CREATE TABLE IF NOT EXISTS payment_refunds (
  id UUID PRIMARY KEY,
  payment_transaction_id UUID NOT NULL REFERENCES payment_transactions(id),
  order_id UUID NOT NULL REFERENCES orders(id),
  amount_vnd BIGINT NOT NULL CHECK (amount_vnd > 0),
  currency TEXT NOT NULL DEFAULT 'VND',
  reason TEXT NOT NULL CHECK (reason IN
    ('LATE_PAYMENT','CUSTOMER_REQUEST','DUPLICATE_PAYMENT',
     'SERVICE_FAILURE','OTHER')),
  evidence_ref TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payment_refunds_idempotency_key_unique
    UNIQUE (idempotency_key)
);
CREATE INDEX IF NOT EXISTS payment_refunds_transaction_idx
  ON payment_refunds(payment_transaction_id, created_at);
CREATE INDEX IF NOT EXISTS payment_refunds_order_idx
  ON payment_refunds(order_id, created_at);
-- OTA-056 (#57): staff-assisted ticket issuance (see
-- docs/ticketing.md). One row per initiation attempt against a PAID
-- payment transaction. The partial unique index is the last line of
-- defence for "only one initiator": at most one ISSUING / UNKNOWN /
-- TICKETED attempt per order, so a second staff member (or an
-- automatic retry) can never start a parallel issuance, and an
-- UNKNOWN attempt (provider timeout) blocks re-initiation until
-- reconcile proves NOT_ISSUED (attempt -> FAILED) or the documents
-- verify (attempt + order -> TICKETED). idempotency_key is unique
-- so a staff retry replays the same attempt. expected_* snapshot
-- the document set verification requires (every passenger x every
-- leg) at claim time. provider is 'fake' until a real agency/BGT
-- adapter exists (OTA-045/051); the endpoints are disabled unless
-- TICKETING_MODE=fake outside production. Rows are never deleted:
-- FAILED attempts are the audit trail that a retry was safe.
CREATE TABLE IF NOT EXISTS ticketing_attempts (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id),
  payment_transaction_id UUID NOT NULL REFERENCES payment_transactions(id),
  provider TEXT NOT NULL DEFAULT 'fake',
  status TEXT NOT NULL DEFAULT 'ISSUING'
    CHECK (status IN ('ISSUING','UNKNOWN','TICKETED','FAILED')),
  initiated_by TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  expected_passenger_count INTEGER NOT NULL CHECK (expected_passenger_count > 0),
  expected_directions JSONB NOT NULL,
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT ticketing_attempts_idempotency_key_unique
    UNIQUE (idempotency_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS ticketing_attempts_one_active_idx
  ON ticketing_attempts(order_id)
  WHERE status IN ('ISSUING','UNKNOWN','TICKETED');
CREATE INDEX IF NOT EXISTS ticketing_attempts_order_idx
  ON ticketing_attempts(order_id, created_at);
-- OTA-056: verified ticket documents, one per passenger per leg.
-- Only the sha256 of the document number + its last 4 characters
-- are stored — never the full number (matching a provider record
-- is done by hashing, like reconciliation_log). The unique
-- constraints stop one document covering two passengers/legs and
-- stop a second document for the same passenger/leg.
CREATE TABLE IF NOT EXISTS ticket_documents (
  id UUID PRIMARY KEY,
  attempt_id UUID NOT NULL REFERENCES ticketing_attempts(id),
  order_id UUID NOT NULL REFERENCES orders(id),
  passenger_index INTEGER NOT NULL CHECK (passenger_index >= 0),
  direction TEXT NOT NULL CHECK (direction IN ('outbound','return')),
  document_hash TEXT NOT NULL,
  document_last4 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ticket_documents_attempt_passenger_leg_unique
    UNIQUE (attempt_id, passenger_index, direction),
  CONSTRAINT ticket_documents_hash_unique UNIQUE (document_hash)
);
CREATE INDEX IF NOT EXISTS ticket_documents_order_idx
  ON ticket_documents(order_id, created_at);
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
