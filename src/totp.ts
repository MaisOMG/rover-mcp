// TOTP — RFC 6238 implementation, pure Node.js, 0 dependencies
// Generates 6-digit time-based one-time passwords
// Secret stored in vault — never logged

import { createHmac } from "crypto";
import { vaultGet, vaultSet } from "./credential-vault.js";

// ── TOTP algorithm (RFC 6238) ─────────────────────────────────────

function base32Decode(base32: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = base32.toUpperCase().replace(/[=\s]/g, "");
  let bits = 0;
  let value = 0;
  let index = 0;
  const output = new Uint8Array(Math.floor((cleaned.length * 5) / 8));

  for (const char of cleaned) {
    const charIndex = alphabet.indexOf(char);
    if (charIndex === -1) continue;
    value = (value << 5) | charIndex;
    bits += 5;
    if (bits >= 8) {
      output[index++] = (value >>> (bits - 8)) & 255;
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function hotp(secret: Buffer, counter: bigint, digits = 6): string {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter);

  const hmac = createHmac("sha1", secret);
  hmac.update(counterBuf);
  const hash = hmac.digest();

  const offset = hash[hash.length - 1] & 0xf;
  const code =
    ((hash[offset] & 0x7f) << 24) |
    ((hash[offset + 1] & 0xff) << 16) |
    ((hash[offset + 2] & 0xff) << 8) |
    (hash[offset + 3] & 0xff);

  return String(code % Math.pow(10, digits)).padStart(digits, "0");
}

export interface TOTPResult {
  code: string;
  validFor: number;  // seconds remaining
  period: number;    // total period (usually 30s)
}

export function generateTOTP(secretBase32: string, period = 30, digits = 6): TOTPResult {
  const secret = base32Decode(secretBase32);
  const now = Math.floor(Date.now() / 1000);
  const counter = BigInt(Math.floor(now / period));
  const code = hotp(secret, counter, digits);
  const validFor = period - (now % period);
  return { code, validFor, period };
}

// ── Vault-integrated TOTP ──────────────────────────────────────────

// Store a TOTP secret in the vault
// alias convention: GITHUB_TOTP, LINKEDIN_TOTP, etc.
export async function storeTOTPSecret(alias: string, secret: string): Promise<void> {
  const normalizedAlias = alias.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  // Store with _TOTP suffix if not already there
  const key = normalizedAlias.endsWith("_TOTP") ? normalizedAlias : `${normalizedAlias}_TOTP`;
  await vaultSet(key, secret.toUpperCase().replace(/\s/g, ""));
}

// Generate a TOTP code from a stored secret
// Returns the code WITHOUT logging it
export async function generateTOTPFromVault(alias: string): Promise<TOTPResult> {
  const normalizedAlias = alias.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  const key = normalizedAlias.endsWith("_TOTP") ? normalizedAlias : `${normalizedAlias}_TOTP`;

  const secret = await vaultGet(key);
  if (!secret) throw new Error(`TOTP secret "${key}" not found in vault. Store it with totp_store first.`);

  return generateTOTP(secret);
}

// Wait until there's enough time left to type (avoid code expiring mid-entry)
export async function generateTOTPSafe(alias: string, minValidFor = 10): Promise<TOTPResult> {
  let result = await generateTOTPFromVault(alias);

  // If code expires in less than minValidFor seconds, wait for next window
  if (result.validFor < minValidFor) {
    const waitMs = (result.validFor + 1) * 1000;
    await new Promise((r) => setTimeout(r, waitMs));
    result = await generateTOTPFromVault(alias);
  }

  return result;
}
