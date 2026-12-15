// ClawBot Bridge — Interface for a future ClawBot integration
//
// STATUS: dead code by design. connect() is a no-op unless CLAWBOT_ENDPOINT is
// set, and even then nothing is transmitted (no transport exists yet). Every
// method below returns a local stub result. Nothing in this file performs
// network I/O.
//
// Integration options (to be decided):
//   Option A — ClawBot calls rover-mcp as MCP server (current setup, works today)
//   Option B — rover-mcp connects to ClawBot via WebSocket (cloud routing)
//   Option C — Native messaging (extension ↔ ClawBot desktop app directly)

import { EventEmitter } from "events";
import { config } from "./config.js";

export interface ClawBotConfig {
  endpoint?: string;       // e.g. "ws://localhost:8765" or "wss://api.clawbot.ai"
  apiKey?: string;         // ClawBot API key (for auth + billing)
  userId?: string;
  tier?: "free" | "pro" | "team" | "standalone";
  mlSync?: boolean;        // opt-in ML data sharing (default: false)
  rewardWallet?: string;   // crypto wallet address for ML data rewards
}

export interface ClawBotEvent {
  type: "tool_call" | "tool_result" | "session_start" | "session_end" | "ml_sync";
  sessionId: string;
  payload: unknown;
  timestamp: string;
}

// What an ML sync payload entry may contain. Host only (never a URL/path),
// element text capped at 40 chars and dropped when it looks like PII.
export interface AnonymizedPattern {
  host: string;
  text: string | null;
  xNorm: number;
  yNorm: number;
  count: number;
  successRate: number;
}

const MAX_TEXT = 40;
const PII_RE = /@|\+?\d[\d\s().-]{6,}\d|\b\d{4,}\b|https?:\/\//i;

export function anonymizePatterns(patterns: unknown): AnonymizedPattern[] {
  // Accept either the raw model.patterns record or getModelStats().topPatterns array
  const entries: Array<[string, any]> = Array.isArray(patterns)
    ? patterns.filter((p) => p && typeof p.key === "string").map((p) => [p.key, p])
    : patterns && typeof patterns === "object" ? Object.entries(patterns as Record<string, any>) : [];

  const out: AnonymizedPattern[] = [];
  for (const [key, data] of entries) {
    const [urlPattern, ...textParts] = key.split("::");
    const host = (urlPattern || "").split("/")[0].toLowerCase();
    if (!host || host === "unknown") continue;
    let text: string | null = textParts.join("::").trim().slice(0, MAX_TEXT);
    if (!text || PII_RE.test(text)) text = null;
    const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
    out.push({
      host,
      text,
      xNorm: Math.round(num(data?.xNorm) * 1000) / 1000,
      yNorm: Math.round(num(data?.yNorm) * 1000) / 1000,
      count: num(data?.count),
      successRate: Math.round(num(data?.successRate) * 100) / 100,
    });
  }
  return out;
}

export class ClawBotBridge extends EventEmitter {
  private config: ClawBotConfig;
  private connected = false;
  private sessionId: string;

  constructor(config: ClawBotConfig = {}) {
    super();
    this.config = config;
    this.sessionId = `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  // ── Connect to ClawBot (no-op unless CLAWBOT_ENDPOINT is set; no transport yet) ──
  async connect(): Promise<boolean> {
    if (!this.config.endpoint) return false; // standalone — nothing to do
    // TODO: WebSocket connection to ClawBot cloud. Until then: no connection, no I/O.
    console.error("[rover-mcp] ClawBot bridge: CLAWBOT_ENDPOINT is set but the bridge is not implemented yet — ignoring");
    return false;
  }

  // ── Validate API key / tier (stub) ───────────────────────────────
  async validateLicense(): Promise<{ valid: boolean; tier: string; message: string }> {
    if (!this.config.apiKey) {
      return { valid: true, tier: "standalone", message: "Running without ClawBot license (standalone mode)" };
    }
    return { valid: true, tier: this.config.tier || "free", message: "License check stub — always valid" };
  }

  // ── Sync ML data to ClawBot servers (opt-in, not implemented) ────
  // Payload shape is fixed by anonymizePatterns(): host + ≤40-char text + positions.
  // No URLs, no paths, no userId/wallet mixed into browsing data.
  async syncMLData(patterns: unknown): Promise<{ synced: boolean; pointsEarned?: number; wouldSend?: number }> {
    if (!this.config.mlSync) return { synced: false }; // opt-in required — never sync by default
    if (!this.connected || !this.config.apiKey) return { synced: false };
    const anonymized = anonymizePatterns(patterns);
    // TODO: POST anonymized to the ClawBot ML aggregation endpoint (endpoint not live).
    console.error(`[rover-mcp] ML sync opt-in: would send ${anonymized.length} anonymized patterns (endpoint not yet live)`);
    return { synced: false, pointsEarned: 0, wouldSend: anonymized.length };
  }

  // ── Check reward balance (stub) ───────────────────────────────────
  async getRewardBalance(): Promise<{ points: number; wallet?: string; tier: string }> {
    return {
      points: 0,
      wallet: this.config.rewardWallet ? `${this.config.rewardWallet.slice(0, 6)}…` : undefined,
      tier: this.config.tier || "standalone",
    };
  }

  // ── Track tool usage for billing (stub) ──────────────────────────
  async trackUsage(_tool: string, _tier: string): Promise<void> {
    if (!this.connected) return;
  }

  // ── Check if a tool is allowed for current tier ──────────────────
  isToolAllowed(tool: string): { allowed: boolean; reason?: string } {
    const tier = this.config.tier || "standalone";
    if (!this.config.apiKey) return { allowed: true }; // standalone = all tools allowed locally
    if (tier === "free" && (tool === "rover_auto" || tool === "rover_hybrid" || tool === "browser_auto" || tool === "browser_hybrid")) {
      return { allowed: false, reason: "Vision loop requires Pro tier. Upgrade at clawbot.ai" };
    }
    return { allowed: true };
  }

  get isConnected() { return this.connected; }
  get currentSession() { return this.sessionId; }
}

// Singleton — initialized from config (env vars) if present
// To enable ML sync + rewards (once a backend exists):
//   CLAWBOT_ML_SYNC=true (or ROVER_ML_SYNC=true)
//   CLAWBOT_REWARD_WALLET=0x... (or ROVER_ML_WALLET)
export const clawbot = new ClawBotBridge({
  endpoint: config.clawbotEndpoint || undefined,
  apiKey: config.clawbotApiKey || undefined,
  userId: process.env.CLAWBOT_USER_ID,
  tier: (process.env.CLAWBOT_TIER as ClawBotConfig["tier"]) || "standalone",
  mlSync: config.mlSync,                                  // opt-in, default OFF
  rewardWallet: config.mlWallet || undefined,
});
