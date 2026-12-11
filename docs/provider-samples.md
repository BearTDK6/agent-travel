# Provider response samples (OTA-020, #21)

The API keeps a small, privacy-safe sample of what the provider returned
for each search, in MongoDB collection `provider_samples` — so support can
replay a pricing/availability dispute without touching customer data.

## What is recorded (allowlist only)

`apps/api/src/samples.ts` — `buildSearchSample` copies **only** these
fields; anything else in the raw payload is dropped by construction:

- Search: `searchId`, `provider`, `providerRef`, `scenario`, `origin`,
  `destination`, `departureDate`, passenger **counts** (`adults` /
  `children` / `infants`), `recordedAt`.
- Per offer: `offerId`, `airlineCode`, `flightNumber`, `departureAt`,
  `arrivalAt`, `durationMinutes`, `stops`.
- Per fare package: `packageId`, `name`, `fareGroup`, `bookingClass`,
  `baggageKg`, `cabinBaggageKg`, `checkedPieces`, `cabinPieces`,
  `totalPriceVnd`, `serviceFeeVnd`.

Never recorded: `sessionId`, passenger names / email / phone / date of
birth, CSRF/session tokens, provider API keys, PNR, OTP, payment data.
There is no denylist to keep in sync — a field that is not named above
cannot reach MongoDB.

## TTL, quota, metrics

- **TTL 7 days:** MongoDB TTL index on `recordedAt`
  (`expireAfterSeconds: 604800`). `recordedAt` is stored as a BSON Date —
  a string would never expire. The in-memory fallback prunes expired
  samples on every write.
- **Quota:** one sample per `searchId` (unique index in MongoDB, dedupe
  in memory) plus a 100-sample cap for the in-memory sink. Over-quota
  samples are dropped and counted as `droppedQuota`.
- **Metrics:** `GET /health` returns
  `samples: { backend, recorded, droppedQuota, writeErrors }`.
  `backend` is `"mongo"` when `MONGO_URL` is set, `"memory"` otherwise.

## Failure behaviour (acceptance criterion)

Sampling never blocks booking. `record()` never throws and the API calls
it fire-and-forget after `POST /api/v1/flight-searches`:

- `MONGO_URL` unset → in-memory sink (bounded, same allowlist/TTL/quota).
- MongoDB down → the write fails fast (server selection timeout 2s),
  `writeErrors` increments, a warning is logged (no sample content),
  and sampling pauses for 60s before retrying. Search/quote/order keep
  working on the fake provider.

## Operations

- `MONGO_URL` is already set in `docker-compose.yml`
  (`mongodb://mongo:27017/ota_dev`) and `.env.example` (localhost). No
  migration is needed; indexes are created on first write (failure to
  create an index is logged and counted, sampling continues).
- To inspect samples: `mongosh ota_dev --eval
  'db.provider_samples.find().limit(5)'` — verify no customer fields
  are present before sharing any export.
