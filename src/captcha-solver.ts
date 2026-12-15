// CAPTCHA Solver — integrates with 2captcha API
// Supports: hCaptcha, reCAPTCHA v2/v3, Cloudflare Turnstile, image CAPTCHAs
// Cost: ~$1 per 1000 solves (2captcha.com)
// API key via: CAPTCHA_API_KEY env var
//
// NOT supported: PerimeterX / HUMAN "press & hold" (what Fiverr uses) — detection
// reports it so the agent can route to rover_press_hold or ask the human.
//
// Network: only https://2captcha.com/in.php and /res.php are contacted, via fetch()
// (no curl, no shell, key never on a command line).

import { config } from "./config.js";

const BASE_URL = "https://2captcha.com";
const POLL_INTERVAL = 3000;
const MAX_WAIT = 120_000; // 2 minutes max
const HTTP_TIMEOUT = 30_000;

export type CaptchaType = "hcaptcha" | "recaptcha_v2" | "recaptcha_v3" | "turnstile" | "image";

export interface CaptchaTask {
  type: CaptchaType;
  siteKey?: string;
  pageUrl: string;
  action?: string;      // reCAPTCHA v3 / Turnstile action
  imageBase64?: string; // for image CAPTCHAs
  minScore?: number;    // reCAPTCHA v3 min score
  enterprise?: boolean; // reCAPTCHA enterprise
}

export interface CaptchaSolution {
  token: string;
  type: CaptchaType;
  cost?: number; // estimated $
  solveTime?: number; // ms
}

function apiKey(): string {
  return config.captchaApiKey || process.env.CAPTCHA_API_KEY || "";
}

export function hasCaptchaKey(): boolean {
  return !!apiKey();
}

// ── Detection ──────────────────────────────────────────────────────
// Run CAPTCHA_DETECT_SCRIPT in the page (page.evaluate / rover_eval) and feed the
// result to parseCaptchaDetection(). It reads the DOM — sitekeys live in attributes
// and iframe URLs, never in innerText.
export const CAPTCHA_DETECT_SCRIPT = `
(() => {
  const q = (sel) => Array.from(document.querySelectorAll(sel));
  const attr = (el, names) => { for (const n of names) { const v = el && el.getAttribute && el.getAttribute(n); if (v) return v; } return null; };
  const iframes = q('iframe').map((f) => f.getAttribute('src') || '').filter(Boolean).slice(0, 40);
  const fromIframe = (re, param) => {
    for (const src of iframes) { if (re.test(src)) { try { const u = new URL(src, location.href); const k = u.searchParams.get(param); if (k) return k; } catch {} } }
    return null;
  };
  const scripts = q('script[src]').map((s) => s.getAttribute('src') || '');
  const out = { url: location.href, recaptcha: null, hcaptcha: null, turnstile: null, perimeterx: false, iframes: iframes.slice(0, 10) };

  // reCAPTCHA
  const rcEl = q('.g-recaptcha[data-sitekey], [data-sitekey][data-callback], #g-recaptcha, [class*="g-recaptcha"]').find((e) => attr(e, ['data-sitekey']));
  const rcKey = (rcEl && attr(rcEl, ['data-sitekey'])) || fromIframe(/recaptcha\\/(api2|enterprise)\\/(anchor|bframe)/, 'k');
  const rcEnterprise = iframes.some((s) => /recaptcha\\/enterprise\\//.test(s)) || scripts.some((s) => /recaptcha\\/enterprise\\.js/.test(s)) || !!(window.grecaptcha && window.grecaptcha.enterprise);
  const rcScriptRender = scripts.map((s) => { try { return new URL(s, location.href).searchParams.get('render'); } catch { return null; } }).find(Boolean);
  const rcV3 = (!rcEl && !!rcScriptRender && rcScriptRender !== 'explicit') || (!!rcEl && (attr(rcEl, ['data-size']) === 'invisible')) || (!rcEl && !!(window.grecaptcha) && !fromIframe(/recaptcha\\/(api2|enterprise)\\/anchor/, 'k'));
  if (rcKey || window.grecaptcha || rcScriptRender) {
    out.recaptcha = { sitekey: rcKey || (rcScriptRender && rcScriptRender !== 'explicit' ? rcScriptRender : null), v3: !!rcV3, enterprise: !!rcEnterprise, action: rcEl ? attr(rcEl, ['data-action']) : null, hasResponseField: !!document.querySelector('[name="g-recaptcha-response"], #g-recaptcha-response') };
  }

  // hCaptcha
  const hcEl = q('.h-captcha[data-sitekey], [data-hcaptcha-widget-id], [data-sitekey][data-hcaptcha-response]').find((e) => attr(e, ['data-sitekey'])) || q('.h-captcha').find((e) => attr(e, ['data-sitekey']));
  const hcKey = (hcEl && attr(hcEl, ['data-sitekey'])) || fromIframe(/hcaptcha\\.com/, 'sitekey');
  if (hcKey || window.hcaptcha) out.hcaptcha = { sitekey: hcKey, callback: hcEl ? attr(hcEl, ['data-callback']) : null };

  // Cloudflare Turnstile
  const tsEl = q('.cf-turnstile[data-sitekey], [data-sitekey][data-theme], [data-sitekey][data-action]').find((e) => attr(e, ['data-sitekey']) && !/g-recaptcha|h-captcha/.test(e.className));
  const tsKey = (tsEl && attr(tsEl, ['data-sitekey'])) || null;
  const tsIframe = iframes.some((s) => /challenges\\.cloudflare\\.com/.test(s));
  if (tsKey || tsIframe || window.turnstile) out.turnstile = { sitekey: tsKey, action: tsEl ? attr(tsEl, ['data-action']) : null, callback: tsEl ? attr(tsEl, ['data-callback']) : null, iframeOnly: !tsKey && tsIframe };

  // PerimeterX / HUMAN press-and-hold (not solvable via 2captcha here)
  out.perimeterx = !!document.querySelector('#px-captcha, [id^="px-captcha"], .px-captcha-container') || iframes.some((s) => /px-captcha|perimeterx|human-challenge/.test(s)) || !!window._pxAppId;

  return JSON.stringify(out);
})()
`;

export interface CaptchaDetection {
  url?: string;
  recaptcha?: { sitekey: string | null; v3?: boolean; enterprise?: boolean; action?: string | null; hasResponseField?: boolean } | null;
  hcaptcha?: { sitekey: string | null; callback?: string | null } | null;
  turnstile?: { sitekey: string | null; action?: string | null; callback?: string | null; iframeOnly?: boolean } | null;
  perimeterx?: boolean;
  iframes?: string[];
}

export type DetectedCaptcha = Partial<CaptchaTask> & { unsupported?: "perimeterx"; note?: string };

// Pure: turns the CAPTCHA_DETECT_SCRIPT result (object or JSON string) into a task stub.
export function parseCaptchaDetection(result: unknown, pageUrl?: string): DetectedCaptcha | null {
  let d: CaptchaDetection | null = null;
  if (typeof result === "string") {
    try { d = JSON.parse(result); } catch { return null; }
  } else if (result && typeof result === "object") {
    d = result as CaptchaDetection;
  }
  if (!d) return null;
  const url = pageUrl || d.url || "";

  if (d.turnstile && (d.turnstile.sitekey || d.turnstile.iframeOnly)) {
    return { type: "turnstile", siteKey: d.turnstile.sitekey ?? undefined, action: d.turnstile.action ?? undefined, pageUrl: url,
      note: d.turnstile.sitekey ? undefined : "Turnstile iframe found but no data-sitekey (managed challenge page) — cannot be solved via 2captcha" };
  }
  if (d.hcaptcha && d.hcaptcha.sitekey) {
    return { type: "hcaptcha", siteKey: d.hcaptcha.sitekey, pageUrl: url };
  }
  if (d.recaptcha && d.recaptcha.sitekey) {
    return {
      type: d.recaptcha.v3 ? "recaptcha_v3" : "recaptcha_v2",
      siteKey: d.recaptcha.sitekey,
      action: d.recaptcha.action ?? undefined,
      enterprise: !!d.recaptcha.enterprise,
      pageUrl: url,
    };
  }
  if (d.perimeterx) {
    return { unsupported: "perimeterx", pageUrl: url, note: "PerimeterX/HUMAN press-and-hold challenge detected — not solvable via 2captcha. Use rover_press_hold with human timing or ask the user." };
  }
  return null;
}

// Legacy text-based detection (innerText rarely contains sitekeys). Kept for
// backwards compatibility — prefer CAPTCHA_DETECT_SCRIPT + parseCaptchaDetection.
export function detectCaptchaFromScan(pageText: string, pageUrl: string): Partial<CaptchaTask> | null {
  const text = pageText.toLowerCase();
  const siteKey = /data-sitekey=["']([^"']+)["']/.exec(pageText)?.[1]
    ?? /[?&](?:k|sitekey)=([A-Za-z0-9_-]{20,})/.exec(pageText)?.[1];

  if (text.includes("cf-turnstile") || text.includes("challenges.cloudflare.com")) {
    return { type: "turnstile", siteKey, pageUrl };
  }
  if (text.includes("hcaptcha") || text.includes("h-captcha")) {
    return { type: "hcaptcha", siteKey, pageUrl };
  }
  if (text.includes("recaptcha") || text.includes("g-recaptcha")) {
    const isV3 = text.includes("grecaptcha.execute") || /render=[a-z0-9_-]{20,}/i.test(text);
    return { type: isV3 ? "recaptcha_v3" : "recaptcha_v2", siteKey, pageUrl };
  }
  return null;
}

// ── HTTP helpers (fetch, no shell) ───────────────────────────────
async function postForm(path: string, params: URLSearchParams): Promise<any> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT),
  });
  return parseJson(res);
}

async function getJson(path: string, params: URLSearchParams): Promise<any> {
  const res = await fetch(`${BASE_URL}${path}?${params.toString()}`, { signal: AbortSignal.timeout(HTTP_TIMEOUT) });
  return parseJson(res);
}

async function parseJson(res: Response): Promise<any> {
  const text = await res.text();
  if (!res.ok) throw new Error(`2captcha HTTP ${res.status}: ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch {
    throw new Error(`2captcha returned non-JSON: ${text.slice(0, 200)}`);
  }
}

// ── Submit CAPTCHA to 2captcha ────────────────────────────────────
async function submitTask(task: CaptchaTask): Promise<string> {
  const key = apiKey();
  if (!key) throw new Error("CAPTCHA_API_KEY not set. Get one at 2captcha.com");

  const params = new URLSearchParams({ key, json: "1" });

  switch (task.type) {
    case "hcaptcha":
      params.set("method", "hcaptcha");
      params.set("sitekey", task.siteKey!);
      params.set("pageurl", task.pageUrl);
      break;
    case "recaptcha_v2":
      params.set("method", "userrecaptcha");
      params.set("googlekey", task.siteKey!);
      params.set("pageurl", task.pageUrl);
      if (task.enterprise) params.set("enterprise", "1");
      break;
    case "recaptcha_v3":
      params.set("method", "userrecaptcha");
      params.set("googlekey", task.siteKey!);
      params.set("pageurl", task.pageUrl);
      params.set("version", "v3");
      params.set("action", task.action || "verify");
      params.set("min_score", String(task.minScore || 0.5));
      if (task.enterprise) params.set("enterprise", "1");
      break;
    case "turnstile":
      params.set("method", "turnstile");
      params.set("sitekey", task.siteKey!);
      params.set("pageurl", task.pageUrl);
      if (task.action) params.set("action", task.action);
      break;
    case "image":
      params.set("method", "base64");
      params.set("body", task.imageBase64!);
      break;
    default:
      throw new Error(`Unsupported CAPTCHA type: ${task.type}`);
  }

  const result = await postForm("/in.php", params);
  if (result.status !== 1) throw new Error(`2captcha submit failed: ${result.request}${result.error_text ? ` — ${result.error_text}` : ""}`);
  return String(result.request); // task ID
}

// ── Poll for solution ─────────────────────────────────────────────
async function pollSolution(taskId: string): Promise<string> {
  const start = Date.now();
  const key = apiKey();

  while (Date.now() - start < MAX_WAIT) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL));
    const result = await getJson("/res.php", new URLSearchParams({ key, action: "get", id: taskId, json: "1" }));
    if (result.status === 1) return String(result.request); // token!
    if (result.request !== "CAPCHA_NOT_READY") {
      throw new Error(`2captcha error: ${result.request}${result.error_text ? ` — ${result.error_text}` : ""}`);
    }
  }

  throw new Error(`CAPTCHA solve timeout after ${MAX_WAIT / 1000}s`);
}

// ── Main solve function ───────────────────────────────────────────
export async function solveCaptcha(task: CaptchaTask): Promise<CaptchaSolution> {
  const start = Date.now();

  if (!task.siteKey && task.type !== "image") {
    throw new Error(`siteKey required for ${task.type}`);
  }
  if (task.type === "image" && !task.imageBase64) {
    throw new Error("imageBase64 required for image CAPTCHAs");
  }

  const taskId = await submitTask(task);
  const token = await pollSolution(taskId);

  return {
    token,
    type: task.type,
    cost: 0.001, // ~$1/1000
    solveTime: Date.now() - start,
  };
}

// ── Inject token into page ────────────────────────────────────────
// Returns JS to run via rover_eval / page.evaluate after solving.
// - textareas get their value via the native setter + input/change events
//   (setAttribute('value') does nothing for <textarea>)
// - reCAPTCHA: walks ___grecaptcha_cfg.clients recursively for `callback`
//   functions (v2) and patches grecaptcha.execute to resolve the token (v3)
// - hCaptcha / Turnstile: data-callback attribute, or any registered callback
export function getInjectionScript(solution: CaptchaSolution): string {
  const TOKEN = JSON.stringify(solution.token); // safe JS string literal
  const common = `
    const TOKEN = ${TOKEN};
    const setValue = (el) => {
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, TOKEN); else el.value = TOKEN;
      if (el.tagName === 'TEXTAREA') el.innerHTML = TOKEN;
      el.style.display = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    const setAll = (sel) => Array.from(document.querySelectorAll(sel)).map(setValue).some(Boolean);
    const callByName = (name) => {
      if (!name) return false;
      try {
        const fn = name.split('.').reduce((o, k) => (o ? o[k] : undefined), window);
        if (typeof fn === 'function') { fn(TOKEN); return true; }
      } catch (e) {}
      return false;
    };
    const findCallbacks = (root, depth, seen, out) => {
      if (!root || typeof root !== 'object' || depth > 6 || seen.has(root)) return;
      seen.add(root);
      for (const k of Object.keys(root)) {
        let v; try { v = root[k]; } catch (e) { continue; }
        if (k === 'callback' && typeof v === 'function') out.push(v);
        else if (k === 'callback' && typeof v === 'string') { const fn = v.split('.').reduce((o, kk) => (o ? o[kk] : undefined), window); if (typeof fn === 'function') out.push(fn); }
        else if (v && typeof v === 'object') findCallbacks(v, depth + 1, seen, out);
      }
    };
    const fired = [];
  `;
  switch (solution.type) {
    case "hcaptcha":
      return `(() => { ${common}
        setAll('[name="h-captcha-response"], #h-captcha-response, [name="g-recaptcha-response"]');
        window.__hCaptchaToken = TOKEN;
        for (const el of document.querySelectorAll('.h-captcha, [data-hcaptcha-widget-id]')) {
          if (callByName(el.dataset && el.dataset.callback)) fired.push('data-callback');
        }
        try { if (window.hcaptcha && typeof window.hcaptcha.getResponse === 'function') window.hcaptcha.getResponse = () => TOKEN; } catch (e) {}
        return JSON.stringify({ injected: true, fired });
      })()`;
    case "recaptcha_v2":
    case "recaptcha_v3":
      return `(() => { ${common}
        setAll('[name="g-recaptcha-response"], #g-recaptcha-response, [id^="g-recaptcha-response"]');
        window.__recaptchaToken = TOKEN;
        for (const el of document.querySelectorAll('.g-recaptcha, [data-sitekey]')) {
          if (callByName(el.dataset && el.dataset.callback)) fired.push('data-callback');
        }
        try {
          const cbs = [];
          if (window.___grecaptcha_cfg && window.___grecaptcha_cfg.clients) findCallbacks(window.___grecaptcha_cfg.clients, 0, new Set(), cbs);
          for (const cb of cbs) { try { cb(TOKEN); fired.push('client-callback'); } catch (e) {} }
        } catch (e) {}
        try {
          const patch = (g) => { if (g) { g.execute = () => Promise.resolve(TOKEN); g.getResponse = () => TOKEN; } };
          patch(window.grecaptcha); patch(window.grecaptcha && window.grecaptcha.enterprise);
        } catch (e) {}
        return JSON.stringify({ injected: true, fired });
      })()`;
    case "turnstile":
      return `(() => { ${common}
        setAll('[name="cf-turnstile-response"], input[name^="cf-turnstile"]');
        window.__turnstileToken = TOKEN;
        for (const el of document.querySelectorAll('.cf-turnstile, [data-sitekey]')) {
          if (callByName(el.dataset && el.dataset.callback)) fired.push('data-callback');
        }
        try { if (window.turnstile) { window.turnstile.getResponse = () => TOKEN; } } catch (e) {}
        return JSON.stringify({ injected: true, fired });
      })()`;
    default:
      return `(() => ${TOKEN})()`;
  }
}
