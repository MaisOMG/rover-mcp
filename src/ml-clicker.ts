// Local ML Click Learner
// Learns where buttons/fields are on specific apps/sites
// 0 cost — runs entirely on the user's machine
// Data stored at ~/.rover-mcp/click-model.json
//
// NOTE: this is a coordinate lookup table keyed by host/path + element text,
// not a model. Predictions are only ever returned for the SAME host unless the
// caller explicitly opts into cross-site matching.

import { readFile, writeFile, mkdir, rename } from "fs/promises";
import { existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { screenToBrowserNorm, browserNormToScreen, getScreenSize } from "./os-control.js";

const DB_DIR = join(homedir(), ".rover-mcp");
const DB_PATH = join(DB_DIR, "click-model.json");
const SCREEN_PATH = join(DB_DIR, "screen-config.json");

// Click threshold used by index.ts (ml predict) — heuristics must stay BELOW it.
export const CLICK_CONFIDENCE_THRESHOLD = 0.15;
const HEURISTIC_CONFIDENCE = 0.1;

// ── Screen config ────────────────────────────────────────────────
export interface ScreenConfig {
  width: number;
  height: number;
  scaleFactor: number; // Retina = 2
  detectedAt: string;
}

export async function detectScreen(): Promise<ScreenConfig> {
  const parsed = await getScreenSize();
  const config: ScreenConfig = {
    ...parsed,
    detectedAt: new Date().toISOString(),
  };

  await ensureDB();
  await atomicWrite(SCREEN_PATH, JSON.stringify(config, null, 2));
  return config;
}

// ── Click sample ─────────────────────────────────────────────────
export interface ClickSample {
  // Context
  url: string;
  urlPattern: string; // simplified: domain + path pattern
  appName: string;
  // Element info
  elementType: string; // button, input, link, etc.
  elementText: string;
  elementRole?: string;
  // Position (normalized 0-1 relative to screen)
  xNorm: number;
  yNorm: number;
  // Absolute
  x: number;
  y: number;
  // Success tracking
  success: boolean;
  timestamp: string;
}

export interface ClickModel {
  version: number;
  screen: ScreenConfig | null;
  samples: ClickSample[];
  // Learned patterns: key = "domain::elementText" → avg position
  patterns: Record<string, { xNorm: number; yNorm: number; count: number; successRate: number }>;
  totalClicks: number;
  lastUpdated: string;
}

async function ensureDB(): Promise<void> {
  if (!existsSync(DB_DIR)) await mkdir(DB_DIR, { recursive: true });
}

async function loadModel(): Promise<ClickModel> {
  await ensureDB();
  if (!existsSync(DB_PATH)) {
    return {
      version: 1,
      screen: null,
      samples: [],
      patterns: {},
      totalClicks: 0,
      lastUpdated: new Date().toISOString(),
    };
  }
  try {
    const raw = await readFile(DB_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.patterns) throw new Error("bad shape");
    parsed.samples ??= [];
    parsed.totalClicks ??= 0;
    return parsed as ClickModel;
  } catch {
    console.error(`[rover-mcp] ${DB_PATH} is corrupted — starting with an empty click model`);
    return { version: 1, screen: null, samples: [], patterns: {}, totalClicks: 0, lastUpdated: new Date().toISOString() };
  }
}

// Write to a temp file then rename (atomic on the same filesystem), serialised.
let writeQueue: Promise<void> = Promise.resolve();
async function atomicWrite(path: string, data: string): Promise<void> {
  const job = writeQueue.then(async () => {
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, path);
  });
  writeQueue = job.catch(() => {});
  return job;
}

async function saveModel(model: ClickModel): Promise<void> {
  await ensureDB();
  model.lastUpdated = new Date().toISOString();
  await atomicWrite(DB_PATH, JSON.stringify(model, null, 2));
}

// ── Learn from a click ────────────────────────────────────────────
export async function learnClick(sample: Omit<ClickSample, "urlPattern" | "timestamp">): Promise<void> {
  const model = await loadModel();

  // Get screen if not set
  if (!model.screen) {
    try { model.screen = await detectScreen(); } catch {}
  }

  // Normalize relative to the browser window (not the screen) for resolution-independence.
  // A click outside the browser window (or with no window detected) is NOT learned —
  // persisting the caller's 0/0 placeholder would poison the pattern.
  if (!Number.isFinite(sample.x) || !Number.isFinite(sample.y)) {
    throw new Error("learn rejected: x/y must be numbers");
  }
  let xNorm: number;
  let yNorm: number;
  try {
    const norm = await screenToBrowserNorm(sample.x, sample.y);
    if (!norm.inBrowser) throw new Error("learn rejected: click is outside the browser window (or no browser window found) — not stored");
    xNorm = norm.xNorm; yNorm = norm.yNorm;
  } catch (e: any) {
    if (String(e?.message).startsWith("learn rejected")) throw e;
    throw new Error(`learn rejected: cannot determine browser window bounds (${e?.message || e})`);
  }
  if (xNorm === 0 && yNorm === 0) throw new Error("learn rejected: (0,0) is a placeholder, not a click");

  // Simplify URL to pattern (domain + first path segment); never store query strings / fragments
  let urlPattern = "unknown";
  let storedUrl = "unknown";
  try {
    const u = new URL(sample.url);
    const pathParts = u.pathname.split("/").filter(Boolean);
    urlPattern = `${u.hostname}/${pathParts[0] || ""}`;
    storedUrl = `${u.origin}${u.pathname}`;
  } catch {}

  const fullSample: ClickSample = {
    ...sample,
    url: storedUrl,
    elementText: sample.elementText.slice(0, 80),
    xNorm,
    yNorm,
    urlPattern,
    timestamp: new Date().toISOString(),
  };

  model.samples.push(fullSample);
  model.totalClicks++;

  // Update learned patterns
  const key = `${urlPattern}::${sample.elementText.toLowerCase().trim()}`;
  const existing = model.patterns[key];
  if (existing) {
    // Running average
    const n = existing.count;
    existing.xNorm = (existing.xNorm * n + xNorm) / (n + 1);
    existing.yNorm = (existing.yNorm * n + yNorm) / (n + 1);
    existing.count++;
    if (sample.success) {
      existing.successRate = (existing.successRate * n + 1) / (n + 1);
    } else {
      existing.successRate = (existing.successRate * n) / (n + 1);
    }
  } else {
    model.patterns[key] = { xNorm, yNorm, count: 1, successRate: sample.success ? 1 : 0 };
  }

  // Keep only last 5000 samples
  if (model.samples.length > 5000) {
    model.samples = model.samples.slice(-5000);
  }

  await saveModel(model);
}

// ── Predict where to click ─────────────────────────────────────────
export interface ClickPrediction {
  found: boolean;
  x: number;
  y: number;
  xNorm: number;
  yNorm: number;
  confidence: number; // 0-1
  source: "learned" | "heuristic" | "none";
  pattern?: string;
}

export async function predictClick(
  elementText: string,
  url: string,
  elementType?: string,
  opts: { crossSite?: boolean } = {},
): Promise<ClickPrediction> {
  const model = await loadModel();
  const screen = model.screen;

  let urlPattern = "unknown";
  let hostname = "";
  try {
    const u = new URL(url);
    const pathParts = u.pathname.split("/").filter(Boolean);
    urlPattern = `${u.hostname}/${pathParts[0] || ""}`;
    hostname = u.hostname;
  } catch {}

  const q = elementText.toLowerCase().trim();

  // Helper: convert stored browser-relative norm → current absolute screen coords
  async function normToAbsolute(xNorm: number, yNorm: number): Promise<{ x: number; y: number }> {
    try {
      return await browserNormToScreen(xNorm, yNorm);
    } catch {
      // Fallback to screen-relative if browser bounds unavailable
      if (screen) return { x: Math.round(xNorm * screen.width), y: Math.round(yNorm * screen.height) };
      return { x: 0, y: 0 };
    }
  }

  // 1. Exact pattern match (same site + same text)
  const exactKey = `${urlPattern}::${q}`;
  if (model.patterns[exactKey] && model.patterns[exactKey].count >= 1) {
    const p = model.patterns[exactKey];
    const { x, y } = await normToAbsolute(p.xNorm, p.yNorm);
    return {
      found: true,
      x, y,
      xNorm: p.xNorm, yNorm: p.yNorm,
      confidence: Math.min(0.95, 0.5 + p.count * 0.1) * p.successRate,
      source: "learned",
      pattern: exactKey,
    };
  }

  // 1.5. Same-site semantic match (Login = Se connecter = Sign in)
  const synonyms = getSynonyms(q);
  for (const syn of synonyms) {
    const synKey = `${urlPattern}::${syn}`;
    if (model.patterns[synKey] && model.patterns[synKey].count >= 1) {
      const p = model.patterns[synKey];
      const { x, y } = await normToAbsolute(p.xNorm, p.yNorm);
      return {
        found: true, x, y,
        xNorm: p.xNorm, yNorm: p.yNorm,
        confidence: Math.min(0.85, 0.4 + p.count * 0.1) * p.successRate,
        source: "learned",
        pattern: synKey + " (synonym)",
      };
    }
  }

  // 2. Fuzzy + semantic match — same HOST only (other paths on this site).
  //    Cross-host matching transplants coordinates between unrelated sites and is
  //    opt-in via { crossSite: true }.
  let bestMatch: { xNorm: number; yNorm: number; score: number; key?: string } | null = null;
  const allTerms = [q, ...synonyms];
  for (const [key, data] of Object.entries(model.patterns)) {
    const [keyPattern, keyText = ""] = key.split("::");
    const keyHost = keyPattern.split("/")[0];
    if (!opts.crossSite && (!hostname || keyHost !== hostname)) continue;
    for (const term of allTerms) {
      if (phraseMatch(keyText, term)) {
        const textSim = Math.min(keyText.length, term.length) / Math.max(keyText.length, term.length);
        const score = textSim * data.successRate * (term === q ? 1 : 0.85) * (keyHost === hostname ? 1 : 0.6);
        if (!bestMatch || score > bestMatch.score) {
          bestMatch = { xNorm: data.xNorm, yNorm: data.yNorm, score, key };
        }
      }
    }
  }

  if (bestMatch && bestMatch.score > 0.4) {
    const { x, y } = await normToAbsolute(bestMatch.xNorm, bestMatch.yNorm);
    return {
      found: true,
      x, y,
      xNorm: bestMatch.xNorm, yNorm: bestMatch.yNorm,
      confidence: bestMatch.score * 0.7,
      source: "learned",
      pattern: bestMatch.key,
    };
  }

  // 3. Heuristic fallback (a guess about common layouts, relative to the browser window).
  //    Confidence is deliberately BELOW CLICK_CONFIDENCE_THRESHOLD so it is only ever a
  //    suggestion — never an automatic click.
  const heuristic = heuristicPosition(q, elementType || "button");
  if (heuristic) {
    const { x, y } = await normToAbsolute(heuristic.xNorm, heuristic.yNorm);
    return {
      found: true,
      x, y,
      xNorm: heuristic.xNorm, yNorm: heuristic.yNorm,
      confidence: HEURISTIC_CONFIDENCE,
      source: "heuristic",
    };
  }

  return { found: false, x: 0, y: 0, xNorm: 0, yNorm: 0, confidence: 0, source: "none" };
}

// Word-boundary phrase match in either direction ("login" ~ "login now", never "ok" ~ "book").
function phraseMatch(a: string, b: string): boolean {
  const na = a.toLowerCase().trim().replace(/\s+/g, " ");
  const nb = b.toLowerCase().trim().replace(/\s+/g, " ");
  if (!na || !nb) return false;
  if (na === nb) return true;
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (short.length < 3) return false;
  return new RegExp(`(^|\\s)${esc(short)}(\\s|$)`).test(long);
}

// ── Synonym dictionary (zero API, multilingual) ──────────────────
const SYNONYM_GROUPS: string[][] = [
  ["login", "sign in", "log in", "connexion", "se connecter", "iniciar sesión", "anmelden", "accedi"],
  ["sign up", "register", "create account", "s'inscrire", "créer un compte", "registrarse", "registrieren"],
  ["submit", "send", "envoyer", "enviar", "absenden", "invia", "soumettre"],
  ["search", "rechercher", "buscar", "suchen", "cerca", "find"],
  ["next", "continue", "suivant", "continuer", "siguiente", "weiter", "avanti"],
  ["back", "previous", "retour", "précédent", "atrás", "zurück", "indietro"],
  ["cancel", "annuler", "cancelar", "abbrechen", "annulla"],
  ["close", "fermer", "cerrar", "schließen", "chiudi"],
  ["save", "sauvegarder", "enregistrer", "guardar", "speichern", "salva"],
  ["delete", "remove", "supprimer", "eliminar", "löschen", "elimina"],
  ["edit", "modify", "modifier", "editar", "bearbeiten", "modifica"],
  ["accept", "agree", "ok", "accepter", "aceptar", "akzeptieren"],
  ["reject", "decline", "refuse", "refuser", "rechazar", "ablehnen"],
  ["add", "ajouter", "añadir", "hinzufügen", "aggiungi", "new", "nouveau", "nuevo"],
  ["upload", "télécharger", "subir", "hochladen", "carica"],
  ["download", "télécharger", "descargar", "herunterladen", "scarica"],
  ["settings", "preferences", "paramètres", "réglages", "configuración", "einstellungen"],
  ["profile", "profil", "perfil", "profilo", "account", "compte", "cuenta"],
  ["home", "accueil", "inicio", "startseite", "dashboard", "tableau de bord"],
  ["cart", "panier", "carrito", "warenkorb", "carrello", "basket"],
  ["checkout", "payer", "paiement", "pay", "payment"],
  ["compose", "write", "écrire", "rédiger", "new message", "nouveau message"],
  ["reply", "répondre", "responder", "antworten"],
  ["share", "partager", "compartir", "teilen", "condividi"],
  ["like", "j'aime", "me gusta", "gefällt mir"],
  ["follow", "suivre", "seguir", "folgen"],
  ["subscribe", "s'abonner", "suscribirse", "abonnieren"],
];

function getSynonyms(text: string): string[] {
  const q = text.toLowerCase().trim();
  const results: string[] = [];
  for (const group of SYNONYM_GROUPS) {
    if (group.some(s => phraseMatch(s, q))) {
      results.push(...group.filter(s => s !== q));
    }
  }
  return results;
}

// ── Heuristics (what we know about common UI layouts) ─────────────
function heuristicPosition(
  text: string,
  _type: string,
): { xNorm: number; yNorm: number } | null {
  // Common patterns observed across most apps (normalized to the browser window)
  const patterns: Array<{ match: RegExp; x: number; y: number }> = [
    { match: /^(login|sign in|connexion|se connecter)$/i, x: 0.5, y: 0.55 },
    { match: /^(submit|send|envoyer|confirm|valider)$/i, x: 0.5, y: 0.6 },
    { match: /^(next|suivant|continue|continuer)$/i, x: 0.7, y: 0.6 },
    { match: /^(back|retour|previous|précédent)$/i, x: 0.3, y: 0.6 },
    { match: /^(cancel|annuler|close|fermer)$/i, x: 0.3, y: 0.6 },
    { match: /^(search|rechercher)$/i, x: 0.5, y: 0.1 },
    { match: /^(accept|accepter|agree|ok)$/i, x: 0.5, y: 0.7 },
    { match: /^(register|sign up|créer un compte|s'inscrire)$/i, x: 0.5, y: 0.55 },
    { match: /^(menu|hamburger)$/i, x: 0.05, y: 0.03 },
  ];

  for (const p of patterns) {
    if (p.match.test(text)) return { xNorm: p.x, yNorm: p.y };
  }
  return null;
}

// ── Get model stats ────────────────────────────────────────────────
export async function getModelStats(): Promise<object> {
  const model = await loadModel();
  return {
    totalClicks: model.totalClicks,
    uniquePatterns: Object.keys(model.patterns).length,
    samples: model.samples.length,
    screen: model.screen,
    lastUpdated: model.lastUpdated,
    topPatterns: Object.entries(model.patterns)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 10)
      .map(([key, data]) => ({ key, ...data })),
  };
}

// ══════════════════════════════════════════════════════════════════
// FLOW MEMORY — Record & replay full action sequences
// Second run = 0 API calls, pure local replay
// ══════════════════════════════════════════════════════════════════

export interface FlowAction {
  type:
    | "click" | "type" | "navigate" | "wait" | "scroll" | "key"
    | "os_click" | "os_type" | "os_key"
    // Branching
    | "if_visible" | "if_not_visible"
    // Popup / multi-tab
    | "wait_popup" | "switch_to_popup" | "switch_to_main" | "close_popup"
    // CAPTCHA
    | "solve_captcha"
    // Control flow
    | "sleep" | "tab_new" | "tab_switch" | "tab_close"
    // Network
    | "network_capture_start" | "network_capture_stop"
    // 2FA/TOTP
    | "totp_fill";  // generate code + type it into focused field

  // DOM-level
  query?: string;
  elementId?: number;
  // OS-level
  x?: number;
  y?: number;
  // Data
  text?: string;        // supports {{VARIABLE}} substitution
  url?: string;         // supports {{VARIABLE}} substitution
  key?: string;
  direction?: string;
  selector?: string;
  // Timing
  delayBefore?: number;
  human?: boolean;
  // Branching (if_visible / if_not_visible)
  then?: FlowAction[];  // actions to run if condition true
  else?: FlowAction[];  // actions to run if condition false
  // Popup
  urlPattern?: string;  // for wait_popup
  timeout?: number;
  // CAPTCHA
  captchaType?: string;
  siteKey?: string;
  // Tab
  tabId?: number;
  // Recorder metadata
  secret?: boolean;     // text was replaced by a {{PLACEHOLDER}} / "[secret]" — never the raw value
  inputType?: string;   // HTML input type at record time (password, email, …)
  timestamp?: number;
}

export interface Flow {
  id: string;
  name: string;
  description?: string;
  urlPattern: string;
  actions: FlowAction[];
  variables?: string[];   // list of variable names used: ["EMAIL", "PASSWORD"]
  createdAt: string;
  lastUsed?: string;
  successCount: number;
  failCount: number;
  lastFailedStep?: number; // index of last failed step (for resume)
  lastFailedReason?: string;
}

const FLOWS_PATH = join(DB_DIR, "flows.json");

async function loadFlows(): Promise<Record<string, Flow>> {
  await ensureDB();
  if (!existsSync(FLOWS_PATH)) return {};
  try {
    const parsed = JSON.parse(await readFile(FLOWS_PATH, "utf-8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    console.error(`[rover-mcp] ${FLOWS_PATH} is corrupted — flows unavailable until it is fixed or deleted`);
    return {};
  }
}

async function saveFlows(flows: Record<string, Flow>): Promise<void> {
  await ensureDB();
  await atomicWrite(FLOWS_PATH, JSON.stringify(flows, null, 2));
}

// ── Recorder hygiene ──────────────────────────────────────────────
// Field names / placeholders that indicate a secret value.
const SECRET_FIELD_RE = /pass|pwd|secret|token|otp|code|pin|cvv|cvc|card|ssn|2fa|mfa|auth/i;
const SECRET_INPUT_TYPES = new Set(["password"]);

function placeholderFor(query: string | undefined, fallback: string): string {
  const base = (query || fallback).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `{{${base || fallback}}}`;
}

// Collapses per-keystroke "type" records into one action per field and replaces
// secret values with {{PLACEHOLDER}} so raw passwords/codes never reach disk.
export function sanitizeRecordedActions(actions: FlowAction[]): FlowAction[] {
  const out: FlowAction[] = [];
  for (const raw of actions) {
    const a: FlowAction = { ...raw };
    if (a.type === "type" || a.type === "os_type") {
      const prev = out[out.length - 1];
      const sameField = prev && prev.type === a.type && (prev.query || "") === (a.query || "") && (prev.selector || "") === (a.selector || "");
      if (sameField) {
        // keystroke-by-keystroke records → keep only the final value, then re-evaluate secrecy
        prev.text = a.text;
        prev.timestamp = a.timestamp ?? prev.timestamp;
        if (a.inputType) prev.inputType = a.inputType;
        delete prev.secret;
        finalizeSecret(prev);
        continue;
      }
      finalizeSecret(a);
    }
    if (a.then) a.then = sanitizeRecordedActions(a.then);
    if (a.else) a.else = sanitizeRecordedActions(a.else);
    out.push(a);
  }
  return out;
}

function finalizeSecret(a: FlowAction): void {
  const isSecretField = (a.inputType && SECRET_INPUT_TYPES.has(a.inputType.toLowerCase()))
    || SECRET_FIELD_RE.test(a.query || "")
    || SECRET_FIELD_RE.test(a.selector || "");
  if (!isSecretField || a.secret) return;
  if (typeof a.text === "string" && /^\{\{[A-Z0-9_:]+\}\}$/.test(a.text)) { a.secret = true; return; } // already a placeholder
  a.text = placeholderFor(a.query, "SECRET");
  a.secret = true;
}

// Browser-side recorder the lead can inject via page.evaluate (index.ts flow record_start).
// Records inputType so password fields are recognised; one record per input event, collapsed at save time.
export const FLOW_RECORDER_SCRIPT = `
(() => {
  if (window.__roverRecorderInstalled) { window.__roverRecording = []; return; }
  window.__roverRecorderInstalled = true;
  window.__roverRecording = [];
  const label = (el) => (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.id)) || (el.labels && el.labels[0] && el.labels[0].textContent) || '';
  document.addEventListener('click', (e) => {
    const el = e.target.closest ? (e.target.closest('button,a,[role=button],input[type=submit],input[type=button],label') || e.target) : e.target;
    const text = (el.innerText || el.value || label(el) || '').trim().slice(0, 50);
    window.__roverRecording.push({ type: 'click', query: text, timestamp: Date.now() });
  }, true);
  document.addEventListener('input', (e) => {
    const el = e.target;
    const type = (el.type || '').toLowerCase();
    window.__roverRecording.push({ type: 'type', query: label(el).trim().slice(0, 50), inputType: type, text: type === 'password' ? '[secret]' : el.value, timestamp: Date.now() });
  }, true);
})();
`;

export async function saveFlow(name: string, actions: FlowAction[], urlPattern: string, description?: string): Promise<Flow> {
  const flows = await loadFlows();
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const flow: Flow = {
    id,
    name,
    description,
    urlPattern,
    actions: sanitizeRecordedActions(actions),
    createdAt: new Date().toISOString(),
    successCount: 0,
    failCount: 0,
  };
  flows[id] = flow;
  await saveFlows(flows);
  return flow;
}

export async function getFlow(id: string): Promise<Flow | null> {
  const flows = await loadFlows();
  return flows[id] || null;
}

export async function listFlows(): Promise<Flow[]> {
  const flows = await loadFlows();
  return Object.values(flows).sort((a, b) => (b.lastUsed || b.createdAt).localeCompare(a.lastUsed || a.createdAt));
}

export async function deleteFlow(id: string): Promise<boolean> {
  const flows = await loadFlows();
  if (!flows[id]) return false;
  delete flows[id];
  await saveFlows(flows);
  return true;
}

export async function markFlowResult(id: string, success: boolean, failedStep?: number, reason?: string): Promise<void> {
  const flows = await loadFlows();
  if (!flows[id]) return;
  flows[id].lastUsed = new Date().toISOString();
  if (success) {
    flows[id].successCount++;
    flows[id].lastFailedStep = undefined;
    flows[id].lastFailedReason = undefined;
  } else {
    flows[id].failCount++;
    flows[id].lastFailedStep = failedStep;
    flows[id].lastFailedReason = reason;
  }
  await saveFlows(flows);
}

// ── Variable substitution ─────────────────────────────────────────
export function substituteVars(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, name) => vars[name] ?? `{{${name}}}`);
}

// ── Extract variable names from flow ─────────────────────────────
export function extractFlowVariables(actions: FlowAction[]): string[] {
  const vars = new Set<string>();
  const pattern = /\{\{([A-Z0-9_]+)\}\}/g;

  function scan(actions: FlowAction[]) {
    for (const a of actions) {
      for (const field of ["text", "url", "query", "urlPattern"] as const) {
        const val = a[field];
        if (val) {
          let m;
          pattern.lastIndex = 0;
          while ((m = pattern.exec(val)) !== null) vars.add(m[1]);
        }
      }
      if (a.then) scan(a.then);
      if (a.else) scan(a.else);
    }
  }
  scan(actions);
  return Array.from(vars);
}

export async function resetModel(): Promise<void> {
  await saveModel({
    version: 1,
    screen: null,
    samples: [],
    patterns: {},
    totalClicks: 0,
    lastUpdated: new Date().toISOString(),
  });
}
