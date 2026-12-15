// Rover MCP — License validation
// Key types:
//   ROVER-XXXX-XXXX-XXXX   → Polar subscription key (validated online; the last good validation is cached in
//                            ~/.rover-mcp/license.json so a network outage keeps Pro for GRACE_DAYS)
//   ROVER-TEST-XXXX-XXXX   → Promo key (validated offline against embedded SHA-256 hashes, expires PROMO_EXPIRES_AT)
//
// Tiers (gateCheck):
//   • no ROVER_LICENSE_KEY            → NO_KEY_TIER ("standalone"): nothing is gated — the self-hosted default.
//   • valid Polar / promo key         → "pro": nothing is gated.
//   • invalid or expired key, or Polar unreachable with no validation cached within GRACE_DAYS
//                                     → "free": the PRO_TOOLS set answers with a 🔒 message.
//   Every tool registered through tool() in index.ts applies gateCheck to exactly PRO_TOOLS.
//
// TODO(owner): whether "no key" should be "free" (as the README pricing table implies) is a product decision —
//   flip NO_KEY_TIER below; nothing else needs to change. Keep a promo key in your own env if you do.

import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, chmodSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const POLAR_VALIDATE_URL = "https://api.polar.sh/v1/customer-portal/license-keys/validate";
const POLAR_ORG_ID = "cac15b2c-5a3c-461f-810d-28645bb928e7";
const POLAR_PRO_BENEFIT_ID = "e75f20bc-e9cd-499f-87b3-98551cfb7535";
const POLAR_TIMEOUT_MS = 20_000;
const GRACE_DAYS = 7;
const LICENSE_CACHE = join(homedir(), ".rover-mcp", "license.json");

// ── Promo / test keys (SHA-256 hashed — not reversible) ──────────
// Generated once, distributed to friends. They stop working after PROMO_EXPIRES_AT.
const PROMO_EXPIRES_AT = "2026-12-31";
const PROMO_KEY_HASHES = new Set([
  "9790a9891ef9212b3d846057aa0edc4754cf99385816468af5f61267b830482c",
  "e532af03a194062fbf1d91c23a07c4b36172374bce52b97fab6ea6dc9e605b3b",
  "26bd97128af0e8fcf02bc53c8d00804ecaa3084867ad7521762e13835ad7aaae",
  "4a9a4b82a1a93ac61c190cbfbc89533bd9680cf64e04df62d93f770a44964688",
  "89c22313c9c02a061d2af9db63477e38c4b96fafc2f3a04b3bfbd929bdee5fdd",
  "fcb5cf3f17cf08d9ff8662967da7f5640bb32b2d6aacc167af7adcf02f7bdfab",
  "d73b074ebb00890cb84468a78342cf5c040b0c3bbca777d70aff90d42561ea83",
  "a421cfff78e61421359c71990773a84e7367ed7ce75e47b476fb292d96a5d9b3",
  "45dd62cd3afde2d6549422f30c693381880caf1bcf730b2eae9bb084e5847ef1",
  "af2a0ce4a858a25cfe7a27ca4e44c91f58ab53c573ac2b047995cb00c1da3cdf",
]);

// ── Tier definition ───────────────────────────────────────────────
export type Tier = "free" | "pro" | "standalone";

/** Tier used when ROVER_LICENSE_KEY is not set at all. */
export const NO_KEY_TIER: Tier = "standalone";

export interface LicenseResult {
  valid: boolean;
  tier: Tier;
  source: "polar" | "promo" | "none";
  expiresAt?: string;
  message: string;
}

interface CachedValidation { keyHash: string; validatedAt: string; expiresAt?: string }

function keyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function readCache(): CachedValidation | null {
  try {
    if (!existsSync(LICENSE_CACHE)) return null;
    const data = JSON.parse(readFileSync(LICENSE_CACHE, "utf8"));
    return data && typeof data.keyHash === "string" && typeof data.validatedAt === "string" ? data : null;
  } catch {
    return null;
  }
}

function writeCache(entry: CachedValidation): void {
  try {
    mkdirSync(join(homedir(), ".rover-mcp"), { recursive: true });
    writeFileSync(LICENSE_CACHE, JSON.stringify(entry, null, 2));
    chmodSync(LICENSE_CACHE, 0o600);
  } catch {}
}

function clearCache(): void {
  try { if (existsSync(LICENSE_CACHE)) unlinkSync(LICENSE_CACHE); } catch {}
}

/** Pro if the same key validated online within GRACE_DAYS; otherwise free with a clear reason. */
function offlineResult(hash: string, why: string): LicenseResult {
  const cached = readCache();
  const ageMs = cached && cached.keyHash === hash ? Date.now() - Date.parse(cached.validatedAt) : Infinity;
  if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < GRACE_DAYS * 86_400_000) {
    const daysLeft = Math.max(1, Math.ceil(GRACE_DAYS - ageMs / 86_400_000));
    console.error(`[rover-mcp] Polar unreachable (${why}) — offline grace, ${daysLeft} day(s) left`);
    return {
      valid: true, tier: "pro", source: "polar", expiresAt: cached!.expiresAt,
      message: `Offline grace mode — last validated ${cached!.validatedAt.slice(0, 10)}, Pro kept for ${daysLeft} more day(s) until Polar is reachable`,
    };
  }
  console.error(`[rover-mcp] Polar unreachable (${why}) and no validation cached in the last ${GRACE_DAYS} days — Pro tools locked`);
  return {
    valid: false, tier: "free", source: "polar",
    message: `Could not reach Polar (${why}) and this key has not validated in the last ${GRACE_DAYS} days — Pro tools locked until the next successful validation (rover_license re-checks)`,
  };
}

// ── Validate key ──────────────────────────────────────────────────
export async function validateLicense(key?: string): Promise<LicenseResult> {
  if (!key || !key.trim()) {
    return {
      valid: true,
      tier: NO_KEY_TIER,
      source: "none",
      message: NO_KEY_TIER === "standalone"
        ? "Standalone mode — no ROVER_LICENSE_KEY set; every tool is available on this self-hosted install."
        : "Free tier — set ROVER_LICENSE_KEY for the Pro tools.",
    };
  }

  const upperKey = key.toUpperCase().trim();
  const hash = keyHash(upperKey);

  // Promo key (offline validation + expiry)
  if (upperKey.startsWith("ROVER-TEST-")) {
    if (!PROMO_KEY_HASHES.has(hash)) return { valid: false, tier: "free", source: "promo", message: "Invalid promo key" };
    if (Date.now() > Date.parse(`${PROMO_EXPIRES_AT}T23:59:59Z`)) {
      return { valid: false, tier: "free", source: "promo", expiresAt: PROMO_EXPIRES_AT, message: `Promo key expired on ${PROMO_EXPIRES_AT}` };
    }
    return { valid: true, tier: "pro", source: "promo", expiresAt: PROMO_EXPIRES_AT, message: `Promo key valid — Pro access until ${PROMO_EXPIRES_AT}` };
  }

  // Polar key (online validation, 20 s cap so a stalled connection never blocks startup)
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POLAR_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(POLAR_VALIDATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: upperKey, organization_id: POLAR_ORG_ID, benefit_id: POLAR_PRO_BENEFIT_ID }),
      signal: controller.signal,
    });
  } catch (err: any) {
    clearTimeout(timer);
    return offlineResult(hash, err?.name === "AbortError" ? "timeout" : "network error");
  }
  clearTimeout(timer);

  if (res.status === 403 || res.status === 404) {
    clearCache();
    return { valid: false, tier: "free", source: "polar", message: "License key invalid or expired" };
  }
  if (!res.ok) return offlineResult(hash, `HTTP ${res.status}`);

  let data: any;
  try { data = await res.json(); } catch { return offlineResult(hash, "bad response"); }

  if (data?.status === "granted") {
    writeCache({ keyHash: hash, validatedAt: new Date().toISOString(), expiresAt: data.expires_at || undefined });
    return {
      valid: true, tier: "pro", source: "polar", expiresAt: data.expires_at,
      message: `Pro license valid${data.expires_at ? ` until ${data.expires_at}` : ""}`,
    };
  }
  clearCache();
  return { valid: false, tier: "free", source: "polar", message: data?.detail || "License not active" };
}

// ── Feature gates ─────────────────────────────────────────────────
export const PRO_TOOLS = new Set([
  "rover_auto",              // Vision loop — screenshot → Claude → OS click
  "rover_hybrid",            // Smart CDP + vision fallback
  "rover_click_text",        // OCR-based click (Vision framework)
  "rover_click_visual",      // Bezier smooth mouse (human-like)
  "rover_fingerprint_spoof", // Anti-bot advice
  "rover_batch",             // Legacy multi-action batch (rover_script is the free successor)
  "rover_network",           // Network capture
]);

export function isProTool(toolName: string): boolean {
  return PRO_TOOLS.has(toolName);
}

export function gateCheck(toolName: string, tier: Tier): string | null {
  if (tier === "pro" || tier === "standalone") return null; // allowed
  if (isProTool(toolName)) {
    return `🔒 ${toolName} requires Rover Pro ($9/mo). Get your key at polar.sh/reejak\nSet ROVER_LICENSE_KEY=your-key in your environment.`;
  }
  return null;
}
