import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App, { AppErrorBoundary } from "./App.js";
import "./styles.css";

// OTA-008: a missing mount node is a broken shell — say so in plain
// text instead of throwing into a blank page.
const rootEl = document.getElementById("root");
if (!rootEl) {
  document.body.textContent =
    "Trang chưa tải được. Vui lòng tải lại trang hoặc liên hệ hỗ trợ.";
} else {
  createRoot(rootEl).render(
    <StrictMode>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </StrictMode>,
  );
}
