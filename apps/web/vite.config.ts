import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// OTA-012: the /api proxy target is env-driven so the Playwright e2e
// run can point the preview server at its own isolated API port
// (E2E_API_PORT) instead of a dev API someone may already have on
// 3001. Local dev keeps the historical default.
const apiProxyTarget = process.env.VITE_API_PROXY_TARGET ?? "http://localhost:3001";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/api": apiProxyTarget },
  },
  preview: {
    port: 4173,
    proxy: { "/api": apiProxyTarget },
  },
});
