/**
 * One-step migrate/seed hook, run automatically before the API starts in
 * Docker Compose (`node dist/migrate.js && node dist/index.js`).
 * TODO(OTA-004/OTA-005): run TypeORM migrations (synchronize: false) and
 * seed the `SystemConfig` table with DEFAULT_SYSTEM_CONFIG from
 * @ota/contracts if empty — never overwrite PO-edited config.
 */
console.log("[api] migrate/seed: no DB schema yet (OTA-004/OTA-005), SystemConfig seed = Muse defaults");
