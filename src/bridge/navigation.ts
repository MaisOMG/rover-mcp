// ── Rover MCP v2 — bridge/navigation: Navigate, waits, watch, page state.
// Split from playwright-bridge.ts (one scope) — see playwright-bridge.ts for the barrel.

import { type Page } from "playwright-core";
import { join } from "path";
import { READ_TIMEOUT_MS, cleanError, normalizeUrl, orderedFrames, ownedPages, pendingDialogs, shortUrl, sleep, withTimeout } from "./state.js";
import { afterAction, detectChallenge, dialogPendingError, getActivePage, waitThroughInterstitial } from "./lifecycle.js";
import { detectModal } from "./scan.js";
import { recentConsoleErrors } from "./content.js";
// ── Navigate ────────────────────────────────────────────────────────

export async function playwrightNavigate(url?: string, action?: string): Promise<string> {
  const page = await getActivePage();
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;

  switch (action) {
    case "back":
      await page.goBack({ timeout: 10000 }).catch(e => { throw new Error(`Back failed: ${cleanError(e)}`); });
      return `Navigated back${await afterAction(page, { beforeUrl, beforePages, settleMs: 300 })}`;
    case "forward":
      await page.goForward({ timeout: 10000 }).catch(e => { throw new Error(`Forward failed: ${cleanError(e)}`); });
      return `Navigated forward${await afterAction(page, { beforeUrl, beforePages, settleMs: 300 })}`;
    case "reload":
      await page.reload({ timeout: 15000, waitUntil: "load" }).catch(async e => {
        if (!/Timeout/i.test(String(e?.message))) throw new Error(`Reload failed: ${cleanError(e)}`);
      });
      return `Reloaded${await afterAction(page, { beforeUrl: "", beforePages, settleMs: 200 })}`;
    default: {
      if (!url) throw new Error("URL required for navigation");
      const target = normalizeUrl(url);
      let note = "";
      try {
        await page.goto(target, { timeout: 15000, waitUntil: "load" });
      } catch (e: any) {
        const msg = cleanError(e);
        if (/Timeout/i.test(msg)) {
          await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
          note = " (load timed out after 15 s — DOM ready, some resources still loading)";
        } else if (/ERR_ABORTED|interrupted by another navigation/.test(msg)) {
          // the first request was cancelled by a client-side redirect (very common on marketing sites): the page usually
          // lands somewhere a moment later — wait for it instead of failing
          await page.waitForLoadState("load", { timeout: 8000 }).catch(() => {});
          await sleep(500);
          const landed = page.url();
          if (!landed || /^about:blank/.test(landed)) throw new Error(`Navigation to ${target} was aborted by the site (redirect loop or blocked request) — try the canonical URL (with/without www) or rover_navigate again.`);
          note = ` (initial request aborted by a redirect — landed on ${shortUrl(landed, 80)})`;
        } else if (/ERR_CERT|SSL|certificate/i.test(msg)) {
          throw new Error(`Navigation to ${target} failed: TLS certificate error (${msg.replace(/^.*?(net::[A-Z_]+).*$/, "$1")}) — the host name is probably wrong for that certificate: try the canonical host (e.g. www.credit-agricole.fr instead of www.creditagricole.fr).`);
        } else {
          const d = pendingDialogs.get(page);
          if (d) throw new Error(`Navigation blocked by a ${d.type()} dialog "${d.message().slice(0, 60)}" — call rover_alert accept|dismiss, then retry.`);
          throw new Error(`Navigation to ${target} failed: ${msg}`);
        }
      }
      // SPAs (Booking, 99designs, TikTok…) fire "load" before they render: wait briefly for real content to appear
      note += await settleContent(page);
      // Cloudflare "Un instant… / Just a moment…" interstitials clear on their own in a real profile: wait them out
      note += await waitThroughInterstitial(page);
      ownedPages.add(page);
      return `Navigated to ${shortUrl(page.url(), 120)}${note}${await afterAction(page, { beforeUrl: page.url(), beforePages, settleMs: 0 })}`;
    }
  }
}

/** Poll up to ~3 s until the page shows a reasonable amount of text (or controls); returns a note when it took a while. */
export async function settleContent(page: Page): Promise<string> {
  const start = Date.now();
  // Measure the MAIN content when the page has a main landmark: an SPA shell renders its header/nav first and the
  // inbox rows / gig table seconds later — counting the header's links would declare the page ready too early.
  const measure = () => withTimeout(page.evaluate(() => {
    const main = document.querySelector('main, [role="main"]') as HTMLElement | null;
    const SKIP = 'header, footer, [role="banner"], [role="contentinfo"]';
    const SEL = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="listitem"], [role="row"], [role="article"]';
    const root = main || document.body;
    if (!root) return { t: 0, c: 0 };
    const norm = (x: string) => x.replace(/\s+/g, " ").trim().length;
    let t = norm(root.innerText || "");
    let c = 0;
    if (main) c = root.querySelectorAll(SEL).length;
    else {
      // no main landmark: ignore the chrome (header/footer) that an SPA shell paints first (asides and free navs stay: inbox lists live there)
      for (const el of Array.from(root.querySelectorAll(SKIP))) t -= norm((el as HTMLElement).innerText || "");
      c = Array.from(root.querySelectorAll(SEL)).filter(el => !el.closest(SKIP)).length;
    }
    return { t: Math.max(0, t), c };
  }), 1500, "settle").catch(() => ({ t: 999, c: 99 }));
  let m = await measure();
  if (m.t >= 200 || m.c >= 8) return "";
  while (Date.now() - start < 5000) {
    await sleep(250);
    m = await measure();
    if (m.t >= 200 || m.c >= 8) return ` (content rendered ${Math.round((Date.now() - start) / 100) / 10} s after load)`;
  }
  return m.t < 40 ? " (page shows almost no text yet — it may still be rendering or be blocked: rover_wait for a known text, or rover_page to check for a challenge)" : "";
}


// ── Wait ────────────────────────────────────────────────────────────

export function looksLikeSelector(q: string): boolean {
  if (/\s/.test(q.trim()) && !/[>+~\[\]#.:]/.test(q)) return false; // plain words with spaces → text
  if (/^[#.\[]/.test(q)) return true;
  if (/^[a-zA-Z][\w-]*([#.\[:>\s].*)?$/.test(q) && /[#.\[:>]/.test(q)) return true;
  if (/^[a-zA-Z][\w-]*$/.test(q)) return /^(body|html|h[1-6]|input|button|textarea|select|form|table|nav|main|header|footer|dialog|iframe|a|p|div|span|ul|li|img|video|canvas|section|article)$/i.test(q);
  return false;
}

export async function playwrightWait(query: string, timeout = 10000, options?: { state?: "visible" | "attached" | "hidden" | "detached"; disappear?: boolean }): Promise<string> {
  const page = await getActivePage();
  const q = (query || "").trim();
  if (!q) throw new Error("query required — a CSS selector or visible text");
  const disappear = !!options?.disappear || options?.state === "hidden" || options?.state === "detached";
  const state = options?.state ?? (disappear ? "hidden" : "visible");
  const start = Date.now();

  const isSel = looksLikeSelector(q);
  const check = async (): Promise<boolean> => {
    const frames = orderedFrames(page);
    for (const frame of frames) {
      try {
        // text waits also match a control's placeholder / accessible label ("Type a message…" is a placeholder)
        const locs = isSel ? [frame.locator(q)] : [frame.getByText(q, { exact: false }), frame.getByPlaceholder(q, { exact: false }), frame.getByLabel(q, { exact: false })];
        let anyAttached = false;
        for (const loc of locs) {
          const count = await loc.count();
          if (count > 0) anyAttached = true;
          if (state === "attached" || state === "detached") continue;
          for (let i = 0; i < Math.min(count, 15); i++) {
            if (await loc.nth(i).isVisible()) return state === "visible";
          }
        }
        if (state === "attached") { if (anyAttached) return true; continue; }
        if (state === "detached") { if (anyAttached) return false; continue; }
        if (state === "hidden") continue;
      } catch (e: any) {
        if (isSel && /not a valid selector|Unexpected token|Malformed/i.test(String(e?.message))) {
          // Fall back to text matching
          const loc = frame.getByText(q, { exact: false });
          const count = await loc.count();
          for (let i = 0; i < Math.min(count, 15); i++) if (await loc.nth(i).isVisible()) return state === "visible";
        }
      }
    }
    return state === "hidden" || state === "detached";
  };

  while (true) {
    const d = pendingDialogs.get(page);
    if (d) throw dialogPendingError(d);
    if (await check()) {
      const ms = Date.now() - start;
      return disappear ? `"${q}" is gone (${ms} ms)` : `"${q}" ${state} (${ms} ms)`;
    }
    if (Date.now() - start >= timeout) break;
    await sleep(Math.min(150, Math.max(0, timeout - (Date.now() - start))));
  }
  const kind = looksLikeSelector(q) ? "selector" : "text";
  throw new Error(disappear
    ? `"${q}" (${kind}) still present after ${timeout} ms`
    : `"${q}" (${kind}) did not become ${state} within ${timeout} ms — run rover_scan or rover_read to see what is on the page`);
}

// ── Page Info ───────────────────────────────────────────────────────

export async function playwrightPageInfo(): Promise<{ url: string; title: string }> {
  const page = await getActivePage({ allowDialog: true });
  let title = "";
  if (!pendingDialogs.has(page)) {
    try { title = await withTimeout(page.title(), 2000, "title"); } catch {}
  }
  return { url: page.url(), title };
}

// ── rover_page: compact page state + challenge detection ───────────

export const CHALLENGE_HINTS: Record<string, string> = {
  cloudflare: "Cloudflare interstitial — usually clears on its own in 3-8 s (rover_wait then rover_page); if a Turnstile box stays, ask the human to click it.",
  perimeterx: "PerimeterX/HUMAN 'Press & Hold' — behavioral check; best handled by the human in the browser window. rover_press_hold may be tried ONCE.",
  recaptcha: "reCAPTCHA v2 challenge — hand over to the human (or captcha_solve if a key is configured); do not click around it.",
  hcaptcha: "hCaptcha challenge — hand over to the human (or captcha_solve if a key is configured).",
  datadome: "DataDome captcha — behavioural check; hand over to the human, do not retry in a loop.",
  blocked: "Access-denied / bot-check wall — the site refused this session: stop, tell the user (a manual visit in the Rover window usually clears it); do not hammer the URL.",
};

export const PAGE_STATE_FN = () => ({
  readyState: document.readyState,
  title: document.title || "",
  visibleText: (document.body?.innerText || "").replace(/\s+/g, " ").trim().length,
  forms: document.forms.length,
  pressHold: /press\s*(&|and)\s*hold/i.test(document.body?.innerText || ""),
});

export async function playwrightPageState(): Promise<string> {
  const page = await getActivePage({ allowDialog: true });
  const ctx = page.context();
  const pages = ctx.pages();
  const idx = pages.indexOf(page);
  const lines: string[] = [];
  const dialog = pendingDialogs.get(page);

  let state: { readyState: string; title: string; visibleText: number; forms: number; pressHold: boolean } | null = null;
  if (!dialog) {
    try { state = await withTimeout(page.evaluate(PAGE_STATE_FN), 1500, "page state"); } catch {}
  }
  const title = state?.title ?? "";
  lines.push(`→ ${shortUrl(page.url(), 110)}${title ? ` | "${title.slice(0, 60)}"` : ""}`);
  lines.push(`tab [${idx}] of ${pages.length} · readyState=${state?.readyState ?? (dialog ? "blocked by dialog" : "?")}${state ? ` · ${state.visibleText} chars text · ${state.forms} form(s)` : ""}`);

  if (dialog) {
    lines.push(`DIALOG pending: ${dialog.type()} "${dialog.message().slice(0, 80)}" — call rover_alert accept|dismiss (type for prompts).`);
  } else {
    const modal = await detectModal(page);
    if (modal) lines.push(`MODAL OPEN: "${modal}" — rover_scan lists its controls first; the page behind it is inert until it closes (Cancel / Escape).`);
  }

  let challenge = dialog ? "" : await detectChallenge(page);
  if (!challenge && state?.pressHold) challenge = "perimeterx";
  if (challenge) {
    lines.push(`CHALLENGE: ${challenge} — ${CHALLENGE_HINTS[challenge] || "hand over to the human."}`);
  } else {
    lines.push("challenge: none detected");
  }

  const errs = recentConsoleErrors(3);
  if (errs.length) lines.push(`console errors (last ${errs.length}): ${errs.map(e => JSON.stringify(e.slice(0, 90))).join("; ")}`);

  const out = lines.join("\n");
  return out.length > 600 ? out.slice(0, 597) + "…" : out;
}


// ── Smart Wait (better than browser-use's sleep-based approach) ─────
// Waits for multiple conditions with intelligent fallback

export async function playwrightSmartWait(options: {
  text?: string;
  selector?: string;
  url?: string;
  loadState?: "load" | "domcontentloaded" | "networkidle";
  timeout?: number;
}): Promise<string> {
  const page = await getActivePage();
  const timeout = options.timeout || 10000;

  // Wait for URL change
  if (options.url) {
    const pattern = options.url.includes("*") || /^https?:\/\//.test(options.url) ? options.url : `**/*${options.url}*`;
    await page.waitForURL(pattern, { timeout }).catch(e => { throw new Error(`URL did not match "${options.url}" within ${timeout} ms (current: ${shortUrl(page.url(), 80)})`); });
    return `URL matched: ${shortUrl(page.url(), 100)}`;
  }

  // Wait for load state
  if (options.loadState) {
    await page.waitForLoadState(options.loadState, { timeout }).catch(() => { throw new Error(`Load state "${options.loadState}" not reached within ${timeout} ms (SPAs with long-polling never go networkidle — use text/selector instead)`); });
    return `Load state: ${options.loadState}`;
  }

  // Wait for text to appear
  if (options.text) {
    return playwrightWait(options.text, timeout);
  }

  // Wait for selector
  if (options.selector) {
    return playwrightWait(options.selector, timeout);
  }

  // Default: wait for networkidle
  await page.waitForLoadState("networkidle", { timeout }).catch(() => { throw new Error(`Network not idle within ${timeout} ms — pass text or selector to wait for something concrete`); });
  return "Network idle";
}

// ── Watch: poll until something changes (new message, status flip, text appears) ──

export const WATCH_TEXT_FN = (selector: string | null): string => {
  let root: Element | null = document.body;
  if (selector) { try { root = document.querySelector(selector); } catch { root = null; } }
  if (!root) return "";
  return (root as HTMLElement).innerText || "";
};

/**
 * Poll the page (or one container) every `intervalMs` until visible text appears, or until the text content changes
 * (`changes` mode), up to `timeoutMs`. Returns the elapsed time and the lines that were added — for "wait for the
 * buyer's reply", "wait for the order status to flip" without burning tool calls.
 */
export async function playwrightWatch(opts: { text?: string; selector?: string; changes?: boolean; intervalMs?: number; timeoutMs?: number }): Promise<string> {
  const page = await getActivePage();
  const interval = Math.max(500, Math.min(opts.intervalMs ?? 3000, 60_000));
  const timeout = Math.max(interval, Math.min(opts.timeoutMs ?? 120_000, 600_000));
  const start = Date.now();
  const read = async () => withTimeout(page.evaluate(WATCH_TEXT_FN, opts.selector || null), READ_TIMEOUT_MS, "rover_watch").catch(() => "");
  const baseline = await read();
  if (opts.selector && !baseline) throw new Error(`No element matches selector "${opts.selector}" — omit it to watch the whole page, or rover_scan to find the container.`);
  const wantText = (opts.text || "").trim();
  const norm = (s: string) => s.replace(/\s+/g, " ").toLowerCase();
  if (wantText && norm(baseline).includes(norm(wantText))) return `"${wantText}" is already on the page (0 ms).`;
  let polls = 0;
  while (Date.now() - start < timeout) {
    const d = pendingDialogs.get(page);
    if (d) throw dialogPendingError(d);
    await sleep(Math.min(interval, Math.max(0, timeout - (Date.now() - start))));
    polls++;
    const now = await read();
    const elapsed = Date.now() - start;
    if (wantText && norm(now).includes(norm(wantText))) {
      const line = now.split("\n").find(l => norm(l).includes(norm(wantText))) || wantText;
      return `"${wantText}" appeared after ${Math.round(elapsed / 1000)} s (${polls} polls): ${line.trim().slice(0, 160)}${await afterAction(page, { beforeUrl: page.url(), settleMs: 0 })}`;
    }
    if ((opts.changes || !wantText) && now !== baseline) {
      const before = new Set(baseline.split("\n").map(l => l.trim()).filter(Boolean));
      const added = now.split("\n").map(l => l.trim()).filter(l => l && !before.has(l));
      const removedN = [...before].filter(l => !now.includes(l)).length;
      const shown = added.slice(0, 15).map(l => `  + ${l.slice(0, 160)}`).join("\n");
      return `Page changed after ${Math.round(elapsed / 1000)} s (${polls} polls): ${added.length} new line(s)${removedN ? `, ${removedN} removed` : ""}${shown ? `\n${shown}` : ""}${added.length > 15 ? `\n  … +${added.length - 15} more` : ""}${await afterAction(page, { beforeUrl: page.url(), settleMs: 0 })}`;
    }
  }
  throw new Error(`${wantText ? `"${wantText}" did not appear` : "Nothing changed"} within ${Math.round(timeout / 1000)} s (${polls} polls) — rover_page / rover_read to see the current state.`);
}
