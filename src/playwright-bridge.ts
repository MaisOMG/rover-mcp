// ── Rover MCP v2 — Playwright CDP Bridge ────────────────────────────
// Direct CDP connection to Brave/Chrome via Playwright — the engine behind every rover_* tool.
// The implementation lives in src/bridge/* (one module per concern); this file re-exports it
// so `import * as pw from "./playwright-bridge.js"` keeps working unchanged.

export * from "./bridge/state.js";
export * from "./bridge/lifecycle.js";
export * from "./bridge/scan.js";
export * from "./bridge/targeting.js";
export * from "./bridge/input.js";
export * from "./bridge/navigation.js";
export * from "./bridge/forms.js";
export * from "./bridge/content.js";
export * from "./bridge/session.js";
export * from "./bridge/semantic.js";
