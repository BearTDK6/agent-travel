import { useEffect, useState } from "react";
import { DEFAULT_SYSTEM_CONFIG, type SystemConfig } from "@ota/contracts";
import { fetchSystemConfig } from "./systemConfig.js";

export default function App() {
  const [config, setConfig] = useState<SystemConfig>(DEFAULT_SYSTEM_CONFIG);
  useEffect(() => {
    void fetchSystemConfig().then(setConfig);
  }, []);
  return (
    <main style={{ fontFamily: "system-ui, sans-serif", padding: 24 }}>
      <h1 style={{ color: config.primaryColor }}>{config.brandName}</h1>
      <p>{config.brandTagline}</p>
      <p>
        Demo S0 — dữ liệu giả (FakeFlightProvider), chưa bán vé thật.
        Tuyến mẫu:{" "}
        {config.featuredRoutes
          .map((r) => `${r.origin} → ${r.destination}`)
          .join(", ")}
        .
      </p>
    </main>
  );
}
