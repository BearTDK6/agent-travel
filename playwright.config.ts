import { defineConfig, devices } from "@playwright/test";

/**
 * OTA-012 (#13): browser automation of the S0 demo flow
 * (search HAN->SGN -> pick a fare package -> passenger -> review ->
 * hold -> HELD -> reload), on desktop + mobile viewports.
 *
 * Isolated environment, built from source beforehand
 * (`pnpm build` — see docs/e2e-playwright.md):
 * - API + worker: `node apps/api/dist/index.js` (after the
 *   idempotent migrate/seed) plus `node apps/worker/dist/index.js`,
 *   on its own API port with PROVIDER_MODE=fake. A real Postgres
 *   is required: Book only queues a hold command (order PENDING)
 *   and the worker drains the outbox to HELD, so the API's
 *   in-memory store can never reach HELD. Point E2E_DATABASE_URL
 *   at a throwaway database (CI uses a postgres service container;
 *   local: `docker compose up -d postgres` with a separate DB, see
 *   docs). It is deliberately a separate variable from DATABASE_URL
 *   so an e2e run can never silently write into a dev/demo DB.
 *   MONGO_URL is forced empty (in-memory sample sink).
 * - Web: `vite preview` of the production build on its own port,
 *   proxying /api to that API port (VITE_API_PROXY_TARGET).
 * Ports are overridable (E2E_API_PORT / E2E_WEB_PORT) so parallel
 * checkouts on one machine do not collide; reuseExistingServer is
 * off on purpose — a stale dev server must never silently become
 * the system under test.
 *
 * Evidence: trace retained on failure only; screenshot/video off
 * (the trace is the evidence, and fewer artefacts = fewer places
 * fake-but-personal-looking test data can leak). CI redacts traces
 * with scripts/redact-trace.py before uploading them.
 */
const apiPort = Number(process.env.E2E_API_PORT ?? 3101);
const webPort = Number(process.env.E2E_WEB_PORT ?? 4173);
const webOrigin = `http://127.0.0.1:${webPort}`;

const databaseUrl = process.env.E2E_DATABASE_URL?.trim();
if (!databaseUrl) {
  throw new Error(
    "E2E_DATABASE_URL is not set. The e2e flow needs an isolated " +
      "Postgres (API + worker outbox -> HELD); the in-memory store " +
      "cannot reach HELD. See docs/e2e-playwright.md.",
  );
}

const serverEnv = {
  NODE_ENV: "test",
  PROVIDER_MODE: "fake",
  DATABASE_URL: databaseUrl,
  MONGO_URL: "",
};

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  outputDir: "test-results",
  use: {
    baseURL: webOrigin,
    // The demo renders flight times in Asia/Ho_Chi_Minh; pin the
    // browser zone so DOM times match the API's +07:00 offsets on
    // any CI runner timezone.
    timezoneId: "Asia/Ho_Chi_Minh",
    locale: "vi-VN",
    trace: "retain-on-failure",
    screenshot: "off",
    video: "off",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: [
    {
      // Migrate/seed, then worker (background) + API (foreground).
      // The trap kills the worker when Playwright stops the shell,
      // so no orphan poller survives the run.
      command:
        "sh -c 'node apps/api/dist/migrate.js && " +
        "{ node apps/worker/dist/index.js & worker_pid=$!; " +
        'trap "kill $worker_pid" EXIT INT TERM; ' +
        "node apps/api/dist/index.js; }'",
      url: `http://127.0.0.1:${apiPort}/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { ...serverEnv, API_PORT: String(apiPort) },
    },
    {
      command: `./node_modules/.bin/vite preview --host 127.0.0.1 --port ${webPort} --strictPort`,
      cwd: "apps/web",
      url: webOrigin,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        VITE_API_PROXY_TARGET: `http://127.0.0.1:${apiPort}`,
      },
    },
  ],
});
