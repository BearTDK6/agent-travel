import express, { type Express } from "express";
import { DEFAULT_SYSTEM_CONFIG } from "@ota/contracts";

export function createApp(): Express {
  const app = express();
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", providerMode: process.env.PROVIDER_MODE ?? "fake" });
  });

  // TODO(OTA-004/OTA-005): read from the PostgreSQL `SystemConfig` table
  // (seeded with these Muse defaults, versioned + audited) instead of
  // returning the seed constant. Response shape must stay SystemConfig.
  app.get("/api/v1/system-config", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json(DEFAULT_SYSTEM_CONFIG);
  });

  return app;
}
