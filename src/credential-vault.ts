// Credential Vault — secure storage for sensitive data
// Primary backend: macOS Keychain (service "rover-mcp-vault").
// Fallback: AES-256-GCM encrypted file at ~/.rover-mcp/vault.enc, keyed by a
// per-install random secret in ~/.rover-mcp/vault.key (mode 0600).
//
// SECURITY PRINCIPLES:
// - Credentials never appear in logs, flow files, MCP responses or on process
//   command lines (keychain writes go through `security -i` on stdin).
// - Only credential KEYS (aliases) are ever exposed: "FIVERR_EMAIL"
// - {{ALIAS}} placeholders resolve ONLY from the vault. Environment variables
//   are NOT a fallback. The explicit form {{env:NAME}} is allowed only for
//   names starting with ROVER_VAR_ (e.g. {{env:ROVER_VAR_PROMO_CODE}}) so a
//   flow can never read ANTHROPIC_API_KEY, PATH, etc.

import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "crypto";
import { chmod, mkdir, readFile, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";

const execFileAsync = promisify(execFile);
const VAULT_DIR = join(homedir(), ".rover-mcp");
const VAULT_PATH = join(VAULT_DIR, "vault.enc");
const VAULT_KEY_PATH = join(VAULT_DIR, "vault.key");
const KEYCHAIN_SERVICE = "rover-mcp-vault";
const ENV_ALLOWED_PREFIX = /^ROVER_VAR_[A-Z0-9_]+$/;
const ENCRYPTION_KEY_ENV = "BROWSER_MCP_VAULT_KEY"; // optional user-supplied passphrase (overrides vault.key)

function normalizeAlias(alias: string): string {
  return alias.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}

// ── macOS Keychain backend ─────────────────────────────────────────

function isDarwin(): boolean { return process.platform === "darwin"; }

// Writes the item using `security -i` (commands read from stdin) so the secret
// never appears in argv. The interactive parser supports "..." with \" and \\.
async function keychainSet(account: string, secret: string): Promise<void> {
  if (!isDarwin()) throw new Error("Keychain unavailable (not macOS)");
  if (/[\r\n]/.test(secret)) throw new Error("Keychain backend does not support multi-line secrets");
  const escaped = secret.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const cmd = `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${account}" -w "${escaped}"\n`;
  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (e) => reject(new Error(`Keychain write failed: ${e.message}`)));
    child.on("close", (code) => {
      if (code === 0 && !/error|fail/i.test(stderr)) resolve();
      else reject(new Error(`Keychain write failed (exit ${code}): ${stderr.trim().split("\n")[0] || "unknown error"}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(cmd);
  });
  // Verify round-trip (guards against parser surprises)
  const back = await keychainGet(account);
  if (back !== secret) {
    await keychainDelete(account).catch(() => {});
    throw new Error("Keychain write verification failed");
  }
}

// `-g` prints `password: "text"` for plain ASCII and `password: 0xHEX  "…"` otherwise.
async function keychainGet(account: string): Promise<string | null> {
  if (!isDarwin()) return null;
  try {
    const { stderr } = await execFileAsync("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-g"], { timeout: 10_000 });
    const line = stderr.split("\n").find((l) => l.startsWith("password:"));
    if (!line) return null;
    const hex = /^password: 0x([0-9A-Fa-f]+)/.exec(line);
    if (hex) return Buffer.from(hex[1], "hex").toString("utf8");
    const first = line.indexOf('"');
    const last = line.lastIndexOf('"');
    if (first === -1 || last <= first) return null;
    return line.slice(first + 1, last) || null;
  } catch {
    return null;
  }
}

async function keychainDelete(account: string): Promise<boolean> {
  if (!isDarwin()) return false;
  try {
    await execFileAsync("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account], { timeout: 10_000 });
    return true;
  } catch { return false; }
}

// Lists aliases under our service. dump-keychain without -d prints metadata only (no secrets).
async function keychainList(): Promise<string[]> {
  if (!isDarwin()) return [];
  try {
    const { stdout } = await execFileAsync("/usr/bin/security", ["dump-keychain"], { timeout: 20_000, maxBuffer: 32 * 1024 * 1024 });
    const out: string[] = [];
    for (const item of stdout.split("keychain: ")) {
      if (!item.includes(`"svce"<blob>="${KEYCHAIN_SERVICE}"`)) continue;
      const m = /"acct"<blob>="([^"]+)"/.exec(item);
      if (m) out.push(m[1]);
    }
    return out;
  } catch { return []; }
}

// ── Encrypted file fallback (non-macOS or Keychain unavailable) ──

interface VaultFileV2 { v: 2; salt: string; iv: string; tag: string; data: string }

async function ensureVaultDir(): Promise<void> {
  await mkdir(VAULT_DIR, { recursive: true, mode: 0o700 }).catch(() => {});
}

// Per-install random secret (0600). BROWSER_MCP_VAULT_KEY overrides it when set.
async function vaultPassphrase(): Promise<string> {
  const fromEnv = process.env[ENCRYPTION_KEY_ENV];
  if (fromEnv) return fromEnv;
  await ensureVaultDir();
  if (existsSync(VAULT_KEY_PATH)) {
    const k = (await readFile(VAULT_KEY_PATH, "utf-8")).trim();
    if (k.length >= 32) return k;
  }
  const fresh = randomBytes(32).toString("hex");
  await writeFile(VAULT_KEY_PATH, fresh + "\n", { mode: 0o600 });
  await chmod(VAULT_KEY_PATH, 0o600).catch(() => {});
  return fresh;
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32);
}

async function writeEncryptedVault(vault: Record<string, string>): Promise<void> {
  await ensureVaultDir();
  const passphrase = await vaultPassphrase();
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(passphrase, salt), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(vault), "utf8"), cipher.final()]);
  const file: VaultFileV2 = {
    v: 2,
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    data: encrypted.toString("hex"),
  };
  await writeFile(VAULT_PATH, JSON.stringify(file), { mode: 0o600 });
  await chmod(VAULT_PATH, 0o600).catch(() => {});
}

// Legacy (v1) format: base64(iv16 | tag16 | data) with static salt + env/default password.
function readLegacyVault(raw: string): Record<string, string> | null {
  const candidates = [process.env[ENCRYPTION_KEY_ENV], "default-rover-mcp-key"].filter((p): p is string => !!p);
  for (const password of candidates) {
    try {
      const buf = Buffer.from(raw, "base64");
      const decipher = createDecipheriv("aes-256-gcm", scryptSync(password, "rover-mcp-salt-v1", 32), buf.subarray(0, 16));
      decipher.setAuthTag(buf.subarray(16, 32));
      const decrypted = Buffer.concat([decipher.update(buf.subarray(32)), decipher.final()]);
      return JSON.parse(decrypted.toString("utf8"));
    } catch {}
  }
  return null;
}

async function readEncryptedVault(): Promise<Record<string, string>> {
  if (!existsSync(VAULT_PATH)) return {};
  const raw = await readFile(VAULT_PATH, "utf-8");
  let parsed: VaultFileV2 | null = null;
  try { parsed = JSON.parse(raw); } catch {}
  if (!parsed || parsed.v !== 2) {
    // Migrate the legacy format to v2 (per-install key, random salt, 0600)
    const legacy = readLegacyVault(raw.trim());
    if (legacy) {
      delete legacy.__noop__;
      await writeEncryptedVault(legacy).catch(() => {});
      return legacy;
    }
    return {};
  }
  try {
    const passphrase = await vaultPassphrase();
    const decipher = createDecipheriv("aes-256-gcm", deriveKey(passphrase, Buffer.from(parsed.salt, "hex")), Buffer.from(parsed.iv, "hex"));
    decipher.setAuthTag(Buffer.from(parsed.tag, "hex"));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(parsed.data, "hex")), decipher.final()]);
    return JSON.parse(decrypted.toString("utf8"));
  } catch {
    return {};
  }
}

// ── Public API ────────────────────────────────────────────────────

export async function vaultSet(alias: string, secret: string): Promise<void> {
  const normalizedAlias = normalizeAlias(alias);
  if (!normalizedAlias) throw new Error("alias required");
  try {
    await keychainSet(normalizedAlias, secret);
    // Make sure a stale copy in the file vault doesn't shadow the keychain value
    const vault = await readEncryptedVault();
    if (normalizedAlias in vault) { delete vault[normalizedAlias]; await writeEncryptedVault(vault); }
  } catch {
    const vault = await readEncryptedVault();
    vault[normalizedAlias] = secret;
    await writeEncryptedVault(vault);
  }
}

// Resolves ONLY from the vault (keychain, then encrypted file). Never from process.env.
export async function vaultGet(alias: string): Promise<string | null> {
  const normalizedAlias = normalizeAlias(alias);
  const keychainValue = await keychainGet(normalizedAlias);
  if (keychainValue) return keychainValue;
  const vault = await readEncryptedVault();
  return vault[normalizedAlias] || null;
}

export async function vaultDelete(alias: string): Promise<boolean> {
  const normalizedAlias = normalizeAlias(alias);
  const keychainDeleted = await keychainDelete(normalizedAlias);
  const vault = await readEncryptedVault();
  let fileDeleted = false;
  if (normalizedAlias in vault) {
    delete vault[normalizedAlias];
    await writeEncryptedVault(vault);
    fileDeleted = true;
  }
  return keychainDeleted || fileDeleted;
}

// Aliases only — never values. Env entries are listed as "env:ROVER_VAR_…".
export async function vaultList(): Promise<string[]> {
  const keychainKeys = await keychainList();
  const fileVault = await readEncryptedVault();
  const fileKeys = Object.keys(fileVault).filter((k) => k !== "__noop__");
  const envKeys = Object.keys(process.env).filter((k) => ENV_ALLOWED_PREFIX.test(k)).map((k) => `env:${k}`);
  return [...new Set([...keychainKeys, ...fileKeys, ...envKeys])].sort();
}

// Resolve one placeholder name (without braces). Supports "env:ROVER_VAR_X".
export async function resolveAlias(name: string): Promise<string | null> {
  if (name.startsWith("env:")) {
    const envName = name.slice(4);
    if (!ENV_ALLOWED_PREFIX.test(envName)) return null; // only ROVER_VAR_* may be read
    return process.env[envName] ?? null;
  }
  return vaultGet(name);
}

// ── Secure variable resolver ──────────────────────────────────────
// Resolves {{ALIAS}} / {{env:ROVER_VAR_NAME}} placeholders — never logs the values.
const PLACEHOLDER = /\{\{((?:env:)?[A-Z0-9_]+)\}\}/g;

export async function resolveVars(
  vars: Record<string, string>,
  text: string
): Promise<string> {
  // 1. Explicit vars passed by the caller
  let result = text.replace(PLACEHOLDER, (match, name: string) => vars[name] ?? match);

  // 2. Remaining placeholders from the vault (or the ROVER_VAR_ env allow-list)
  const remaining = [...new Set([...result.matchAll(PLACEHOLDER)].map((m) => m[1]))];
  for (const name of remaining) {
    const value = await resolveAlias(name);
    if (value !== null && value !== undefined) {
      result = result.split(`{{${name}}}`).join(value);
    }
  }
  return result;
}

// Async version that hits the vault — use this in flow execution
export async function secureSubstituteVars(
  text: string,
  explicitVars: Record<string, string> = {},
): Promise<string> {
  return resolveVars(explicitVars, text);
}
