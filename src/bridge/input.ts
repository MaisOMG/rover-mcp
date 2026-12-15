// ── Rover MCP v2 — bridge/input: Human-like mouse/keyboard, OS-level input, click/type/hover/scroll/press/drag.
// Split from playwright-bridge.ts (one scope) — see playwright-bridge.ts for the barrel.

import { type Browser, type Page, type Locator } from "playwright-core";
import { join } from "path";
import { MASK, READ_TIMEOUT_MS, getOsDriver, humanDefault, mousePos, orderedFrames, osInputActive, pendingDialogs, rand, setHitMarksActive, sleep, withTimeout } from "./state.js";
import { afterAction, detectChallenge, getActivePage } from "./lifecycle.js";
import { resolveRef } from "./scan.js";
import { clearHitMarks, describeCandidate, resolveTarget, resolveViaLabel } from "./targeting.js";
import { EXPECTATION, waitForExpectation, type Expectation } from "./expectation.js";
export async function screenPointOf(page: Page, locator: Locator): Promise<{ x: number; y: number }> {
  await locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
  await scrollToCenter(locator);
  await sleep(120);
  const box = await locator.boundingBox({ timeout: 3000 });
  if (!box) throw new Error("Element has no bounding box (hidden or detached) — run rover_scan again.");
  const cdp = await page.context().newCDPSession(page);
  let winLeft = 0, winTop = 0, winHeight = 0;
  try {
    const { windowId } = await cdp.send("Browser.getWindowForTarget");
    const { bounds } = await cdp.send("Browser.getWindowBounds", { windowId });
    winLeft = bounds.left ?? 0; winTop = bounds.top ?? 0; winHeight = bounds.height ?? 0;
  } finally {
    await cdp.detach().catch(() => {});
  }
  const viewportH = await withTimeout(page.evaluate(() => window.innerHeight), READ_TIMEOUT_MS, "viewport size");
  const chromeHeight = Math.max(0, winHeight - viewportH);
  const safe = await safeClickPosition(locator);
  const px = safe ? Math.max(2, Math.min(box.width - 2, safe.x + rand(-3, 3))) : box.width * rand(0.3, 0.7);
  const py = safe ? Math.max(2, Math.min(box.height - 2, safe.y + rand(-2, 2))) : box.height * rand(0.3, 0.7);
  return {
    x: Math.round(winLeft + box.x + px),
    y: Math.round(winTop + chromeHeight + box.y + py),
  };
}

/** Click with the REAL mouse (OS input mode): bring the window to front, glide, click. */
export async function osClick(page: Page, locator: Locator): Promise<void> {
  const osDriver = getOsDriver();
  if (!osDriver) throw new Error("OS input mode requested but no OS driver is available.");
  await osDriver.guard();
  await osDriver.activate().catch(() => {});
  await page.bringToFront().catch(() => {});
  await sleep(150);
  await clearCoveringPopover(page, locator);
  const p = await screenPointOf(page, locator);
  await osDriver.click(p.x, p.y);
}

/**
 * True when the field holds nothing. Clearing an already empty field sends a Backspace the page is free
 * to read as "remove the last tag": that is exactly what tag/chip inputs (Fiverr's search tags…) do, so
 * every new tag would eat the previous one. Nothing to clear → no keystroke.
 */
export async function fieldIsEmpty(locator: Locator): Promise<boolean> {
  try {
    return await withTimeout(locator.evaluate((el: any) =>
      String(el?.isContentEditable ? (el.innerText ?? "") : (el?.value ?? "")).length === 0), 1500, "empty check");
  } catch {
    return false;
  }
}

/** Type with the REAL keyboard into a field (OS input mode): OS click into it, clear, type. */
export async function osType(page: Page, locator: Locator, text: string, clear: boolean): Promise<void> {
  const osDriver = getOsDriver();
  if (!osDriver) throw new Error("OS input mode requested but no OS driver is available.");
  await osClick(page, locator);
  await sleep(rand(120, 260));
  if (clear && !(await fieldIsEmpty(locator))) {
    await osDriver.key("cmd+a");
    await sleep(rand(60, 140));
    await osDriver.key("backspace");
    await sleep(rand(80, 180));
  }
  await osDriver.type(text, true);
}


export const SAFE_POINT_FN = (el: Element): { x: number; y: number; nested: number } | null => {
  const NESTED = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="menuitem"], [role="tab"], [role="switch"], [role="menu"]';
  const nested = Array.from(el.querySelectorAll(NESTED)).filter(n => n !== el && (n as HTMLElement).getBoundingClientRect().width > 0);
  if (!nested.length) return null;
  const box = el.getBoundingClientRect();
  const inside = (n: Node | null): boolean => !!n && nested.some(c => c === n || c.contains(n));
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let best: { x: number; y: number; area: number } | null = null;
  while (walker.nextNode()) {
    const t = walker.currentNode as Text;
    if (!t.textContent || !t.textContent.trim()) continue;
    const parent = t.parentElement;
    if (!parent || inside(parent)) continue;
    const range = document.createRange();
    range.selectNodeContents(t);
    const r = range.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (r.right < box.left || r.left > box.right || r.bottom < box.top || r.top > box.bottom) continue;
    const area = Math.min(r.width, box.width) * r.height;
    if (!best || area > best.area) best = { x: Math.min(r.left + r.width / 2, box.right - 2) - box.left, y: r.top + r.height / 2 - box.top, area };
  }
  if (best) return { x: best.x, y: best.y, nested: nested.length };
  for (const fx of [0.08, 0.92, 0.5, 0.3, 0.7]) {
    for (const fy of [0.5, 0.15, 0.85]) {
      const px = box.left + box.width * fx, py = box.top + box.height * fy;
      const hit = document.elementFromPoint(px, py);
      if (hit && (hit === el || (el.contains(hit) && !inside(hit)))) return { x: box.width * fx, y: box.height * fy, nested: nested.length };
    }
  }
  return null;
};

// Runs in the page: hide open Popover-API elements (password-manager autofill menus such as Bitwarden's, site popovers)
// that overlap the target box. Returns how many were hidden.
export const HIDE_COVERING_POPOVERS_FN = (box: { x: number; y: number; w: number; h: number }): number => {
  let n = 0;
  for (const el of Array.from(document.querySelectorAll("[popover]"))) {
    let open = false;
    try { open = el.matches(":popover-open"); } catch {}
    if (!open) continue;
    const r = el.getBoundingClientRect();
    const overlaps = r.left < box.x + box.w && r.right > box.x && r.top < box.y + box.h && r.bottom > box.y;
    if (!overlaps) continue;
    try { (el as any).hidePopover(); n++; } catch { (el as HTMLElement).style.display = "none"; n++; }
  }
  return n;
};

/** Hide any open popover (autofill menus…) that covers the element; true when something was hidden. */
export async function clearCoveringPopover(page: Page, locator: Locator): Promise<boolean> {
  try {
    const box = await locator.boundingBox({ timeout: 1000 });
    if (!box) return false;
    const n = await withTimeout(page.evaluate(HIDE_COVERING_POPOVERS_FN, { x: box.x, y: box.y, w: box.width, h: box.height }), 1000, "popover check");
    if (n) await sleep(120);
    return n > 0;
  } catch {
    return false;
  }
}

/** Click position (relative to the element) that avoids nested buttons/links inside a composite control; null = centre is fine. */
export async function safeClickPosition(locator: Locator): Promise<{ x: number; y: number; nested: number } | null> {
  try {
    return await withTimeout(locator.evaluate(SAFE_POINT_FN), 1200, "click point");
  } catch {
    return null;
  }
}

/** Bring an element into the middle band of the viewport so fixed headers/banners/cookie bars cannot cover it. */
export async function scrollToCenter(loc: Locator): Promise<void> {
  try {
    await withTimeout(loc.evaluate((el: any) => {
      const r = el.getBoundingClientRect();
      const h = window.innerHeight, w = window.innerWidth;
      if (r.top < h * 0.12 || r.bottom > h * 0.85 || r.left < 0 || r.right > w) el.scrollIntoView({ block: "center", inline: "nearest" });
    }), 1500, "scroll into view");
    await sleep(60);
  } catch {}
}

/** Bound a promise — a stuck renderer yields an actionable error instead of a hang. */

// ── Human-like input ────────────────────────────────────────────────

/**
 * Human mouse model: one curved (quadratic Bezier) stroke with ease-in-out, step count and pauses scaled by distance,
 * tiny per-step jitter, and — on about a third of longer moves — a small overshoot past the target followed by a
 * correction, which is what real pointer traces look like (Fitts-law style submovements).
 */
export async function moveMouseHuman(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const dx = to.x - from.x, dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  const overshoot = dist > 140 && Math.random() < 0.35;
  const target = overshoot
    ? { x: to.x + (dx / dist) * rand(6, 18) + rand(-3, 3), y: to.y + (dy / dist) * rand(6, 18) + rand(-3, 3) }
    : to;
  const stroke = async (a: { x: number; y: number }, b: { x: number; y: number }, curvMax: number) => {
    const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const steps = Math.max(6, Math.min(28, Math.round(d / 14) + Math.floor(Math.random() * 6)));
    const curv = (Math.random() - 0.5) * Math.min(d * 0.35, curvMax);
    const cx = (a.x + b.x) / 2 + (-(b.y - a.y) / d) * curv;
    const cy = (a.y + b.y) / 2 + ((b.x - a.x) / d) * curv;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const e = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t; // ease in-out
      const jitter = i < steps ? rand(-0.8, 0.8) : 0;
      const x = (1 - e) * (1 - e) * a.x + 2 * (1 - e) * e * cx + e * e * b.x + jitter;
      const y = (1 - e) * (1 - e) * a.y + 2 * (1 - e) * e * cy + e * e * b.y + jitter;
      await page.mouse.move(x, y);
      await sleep(rand(7, 20));
    }
  };
  await stroke(from, target, 120);
  if (overshoot) {
    await sleep(rand(40, 110));
    await stroke(target, to, 8);
  }
  mousePos.set(page, to);
}

export async function humanClick(page: Page, locator: Locator, doubleClick?: boolean): Promise<void> {
  await locator.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
  await scrollToCenter(locator);
  await clearCoveringPopover(page, locator);
  const box = await locator.boundingBox({ timeout: 2000 });
  if (!box) throw new Error("Element has no bounding box (hidden or detached) — run rover_scan again.");
  const safe = await safeClickPosition(locator);
  const target = safe
    ? { x: box.x + Math.max(2, Math.min(box.width - 2, safe.x + rand(-3, 3))), y: box.y + Math.max(2, Math.min(box.height - 2, safe.y + rand(-2, 2))) }
    : { x: box.x + box.width * rand(0.25, 0.75), y: box.y + box.height * rand(0.25, 0.75) };
  let from = mousePos.get(page);
  if (!from) {
    const vp = page.viewportSize() || { width: 1200, height: 800 };
    from = { x: vp.width * rand(0.3, 0.7), y: vp.height * rand(0.3, 0.7) };
  }
  await sleep(rand(150, 600));
  await moveMouseHuman(page, from, target);
  await page.mouse.down();
  await sleep(rand(60, 140));
  await page.mouse.up();
  if (doubleClick) {
    await sleep(rand(60, 120));
    await page.mouse.down({ clickCount: 2 });
    await sleep(rand(40, 90));
    await page.mouse.up({ clickCount: 2 });
  }
}

/**
 * Human-paced typing: per-character delays with punctuation pauses. Long texts (> HUMAN_TYPE_MAX chars) are typed
 * for the first few words and then inserted in one go, like a paste — a real person never hand-types a 1200-char
 * description, and a 2-minute keystroke stream is a stronger automation signal than a paste.
 */
export const HUMAN_TYPE_MAX = 160;
export async function humanType(page: Page, text: string): Promise<void> {
  const typed = text.length > HUMAN_TYPE_MAX ? text.slice(0, 24) : text;
  for (const ch of typed) {
    await page.keyboard.type(ch);
    let d = rand(40, 140);
    if (/[\s.,!?;:]/.test(ch)) d += rand(80, 220);
    await sleep(d);
  }
  if (typed.length < text.length) {
    await sleep(rand(250, 600));
    await page.keyboard.insertText(text.slice(typed.length));
    await sleep(rand(150, 400));
  }
}

/**
 * Runs an input action but returns as soon as a dialog opens on the page
 * (confirm()/alert() block the renderer, which would otherwise hang the click).
 */
export async function raceDialog<T>(page: Page, action: Promise<T>, timeoutMs: number): Promise<{ value?: T; dialog: boolean }> {
  let settled = false;
  let error: any = null;
  let value: T | undefined;
  const guarded = action.then(v => { settled = true; value = v; }, e => { settled = true; error = e; });
  const start = Date.now();
  while (!settled && Date.now() - start < timeoutMs) {
    if (pendingDialogs.has(page)) return { dialog: true };
    await Promise.race([guarded, sleep(50)]);
  }
  if (!settled) {
    if (pendingDialogs.has(page)) return { dialog: true };
    await guarded;
  }
  if (error) throw error;
  return { value, dialog: pendingDialogs.has(page) };
}

export async function doClick(page: Page, locator: Locator, opts: { human?: boolean; doubleClick?: boolean; timeout?: number }): Promise<boolean> {
  const human = opts.human ?? humanDefault(page);
  if (osInputActive()) {
    const r0 = await raceDialog(page, osClick(page, locator), 15000);
    if (opts.doubleClick) { await sleep(rand(60, 120)); await raceDialog(page, osClick(page, locator), 15000); }
    return r0.dialog;
  }
  if (!human) await scrollToCenter(locator);
  const timeout = opts.timeout ?? 5000;
  const clickCount = opts.doubleClick ? 2 : 1;
  const action = human
    ? humanClick(page, locator, opts.doubleClick)
    : (async () => {
      try {
        await clearCoveringPopover(page, locator);
        const safe = await safeClickPosition(locator);
        await locator.click({ timeout, noWaitAfter: true, clickCount, position: safe ? { x: safe.x, y: safe.y } : undefined });
      } catch (e: any) {
        if (!/intercepts pointer events/.test(String(e?.message))) throw e;
        // A popover (password-manager autofill menu) may have opened while we were typing: hide it and retry once
        if (/popover=|-[a-z]+-[a-z]+-[a-z]+ /i.test(String(e?.message)) || await clearCoveringPopover(page, locator)) {
          await page.keyboard.press("Escape").catch(() => {});
          await sleep(150);
          await clearCoveringPopover(page, locator);
          try { await locator.click({ timeout: 2500, noWaitAfter: true, clickCount }); return; } catch {}
        }
        // The centre is covered (tiny invisible input, badge, tooltip…): try other spots of the element before giving up
        const box = await locator.boundingBox({ timeout: 1000 }).catch(() => null);
        if (!box) throw e;
        const spots = [[0.3, 0.5], [0.7, 0.5], [0.5, 0.25], [0.5, 0.75], [0.15, 0.5], [0.85, 0.5]];
        let done = false;
        for (const [fx, fy] of spots) {
          try {
            await locator.click({ timeout: 900, noWaitAfter: true, clickCount, position: { x: Math.max(1, box.width * fx), y: Math.max(1, box.height * fy) } });
            done = true;
            break;
          } catch {}
        }
        if (!done) throw e;
      }
    })();
  const r = await raceDialog(page, action, timeout + 6000);
  return r.dialog;
}

// ── Get Element Coordinates (for OS-level click) ────────────────────
// Returns viewport coordinates of an element — combine with browser window
// bounds to get absolute screen coordinates for os_click_human

export async function getElementCoords(options: { id?: number; query?: string }): Promise<{ x: number; y: number; width: number; height: number; screenX: number; screenY: number }> {
  const page = await getActivePage();

  let locator: Locator | undefined;
  if (options.id !== undefined) {
    const resolved = await resolveRef(options.id);
    locator = resolved.locator;
  } else if (options.query) {
    locator = (await resolveTarget(options.query, "any")).locator;
  }

  if (!locator) throw new Error("Element not found — provide id (from rover_scan) or query");

  try {
    // The active page must be frontmost for OS-level clicks to land on it
    await page.bringToFront();
    await new Promise(r => setTimeout(r, 150));

    // Scroll element into view first — critical for correct coordinates
    await locator.scrollIntoViewIfNeeded({ timeout: 3000 });
    await new Promise(r => setTimeout(r, 200)); // let scroll settle

    const box = await locator.boundingBox({ timeout: 3000 });
    if (!box) throw new Error("Element not visible or has no bounding box");

    // Use CDP Browser.getWindowBounds for EXACT window position + size
    // window.outerHeight - innerHeight is broken on macOS/Chromium (returns ~2px instead of ~75px)
    const cdpSession = await page.context().newCDPSession(page);
    let winLeft = 0, winTop = 0, winHeight = 0;
    try {
      const { windowId } = await cdpSession.send("Browser.getWindowForTarget");
      const { bounds } = await cdpSession.send("Browser.getWindowBounds", { windowId });
      winLeft = bounds.left ?? 0;
      winTop = bounds.top ?? 0;
      winHeight = bounds.height ?? 0;
    } finally {
      await cdpSession.detach().catch(() => {});
    }

    // Viewport size from JS (reliable — CSS pixels = logical points on macOS)
    const viewportH = await withTimeout(page.evaluate(() => window.innerHeight), READ_TIMEOUT_MS, "viewport size");
    // Chrome height = total window height - viewport height (tabs + address bar + bookmarks bar)
    const chromeHeight = Math.max(0, winHeight - viewportH);

    const viewportCenterX = box.x + box.width / 2;
    const viewportCenterY = box.y + box.height / 2;

    // All values in logical points (macOS) — correct for Quartz CGEventPost
    const screenX = Math.round(winLeft + viewportCenterX);
    const screenY = Math.round(winTop + chromeHeight + viewportCenterY);

    return {
      x: Math.round(viewportCenterX),
      y: Math.round(viewportCenterY),
      width: Math.round(box.width),
      height: Math.round(box.height),
      screenX,
      screenY,
    };
  } finally {
    await clearHitMarks(page);
  }
}

// ── Click ───────────────────────────────────────────────────────────

export async function firstVisibleBySelector(page: Page, selector: string): Promise<{ locator: Locator; frameIndex: number } | null> {
  const frames = orderedFrames(page);
  let hiddenToggle: { locator: Locator; frameIndex: number } | null = null;
  for (let fi = 0; fi < frames.length; fi++) {
    try {
      const loc = frames[fi].locator(selector);
      const count = await loc.count();
      for (let i = 0; i < Math.min(count, 20); i++) {
        if (await loc.nth(i).isVisible()) return { locator: loc.nth(i), frameIndex: fi };
      }
      // custom-styled checkbox/radio: the <input> is hidden and its <label> is the visible control
      if (count && !hiddenToggle) {
        const labelSel: string | null = await loc.first().evaluate((el: any) => {
          if (el.tagName !== "INPUT" || !["checkbox", "radio"].includes((el.type || "").toLowerCase())) return null;
          if (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) return `label[for="${CSS.escape(el.id)}"]`;
          const wrap = el.closest("label");
          if (wrap) { wrap.setAttribute("data-rover-hit", "lbl"); return '[data-rover-hit="lbl"]'; }
          return null;
        }).catch(() => null);
        if (labelSel) {
          const lab = frames[fi].locator(labelSel).first();
          if (await lab.isVisible().catch(() => false)) { setHitMarksActive(true); hiddenToggle = { locator: lab, frameIndex: fi }; }
        }
      }
    } catch (e: any) {
      if (/not a valid selector|Unexpected token|Malformed/i.test(String(e?.message))) {
        throw new Error(`"${selector}" is not a valid CSS selector. Pass a text query instead, or rover_scan and use the id.`);
      }
    }
  }
  return hiddenToggle;
}

export async function playwrightClick(options: { id?: number; query?: string; selector?: string; doubleClick?: boolean; human?: boolean; expect?: Expectation }): Promise<string> {
  const expected = options.expect === undefined ? undefined : EXPECTATION.parse(options.expect);
  const page = await getActivePage();
  if (expected?.selector) {
    // Validate CSS before the side effect, not after a click that cannot be undone.
    await page.evaluate(selector => { document.querySelector(selector); }, expected.selector);
  }
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;

  let locator: Locator;
  let label: string;
  try {
    if (options.id !== undefined) {
      const r = await resolveRef(options.id);
      locator = r.locator;
      label = r.label;
    } else if (options.query) {
      const c = await resolveTarget(options.query, "click");
      locator = c.locator;
      label = describeCandidate(c);
    } else if (options.selector) {
      const hit = await firstVisibleBySelector(page, options.selector);
      if (!hit) throw new Error(`No visible element matches selector "${options.selector}". Try rover_find "<text>" or rover_scan and pass the id.`);
      locator = hit.locator;
      label = `selector ${options.selector}`;
    } else {
      throw new Error("Provide id (from rover_scan/rover_find), query (text), or selector (CSS)");
    }

    let dialog: boolean;
    try {
      dialog = await doClick(page, locator, { human: options.human, doubleClick: options.doubleClick });
    } catch (e: any) {
      // React re-rendered the node between resolution and click: resolve once more and retry
      if (!/not attached|detached|Element is not attached|stale/i.test(String(e?.message))) throw e;
      await sleep(250);
      if (options.id !== undefined) locator = (await resolveRef(options.id)).locator;
      else if (options.query) locator = (await resolveTarget(options.query, "click")).locator;
      else if (options.selector) { const hit = await firstVisibleBySelector(page, options.selector); if (!hit) throw e; locator = hit.locator; }
      dialog = await doClick(page, locator, { human: options.human, doubleClick: options.doubleClick });
      label += " (re-resolved after a re-render)";
    }
    if (expected) await waitForExpectation(page, expected);
    const suffix = await afterAction(page, { beforeUrl, beforePages, settleMs: dialog || expected ? 0 : 1500 });
    return `Clicked ${label}${suffix}`;
  } finally {
    await clearHitMarks(page);
  }
}

// ── Type ────────────────────────────────────────────────────────────

/**
 * Date-picker inputs (bootstrap-datepicker, flatpickr, jQuery UI…) mirror their INTERNAL date back into the input on blur:
 * a value set with fill() looks right, then vanishes when focus leaves. For picker-like text inputs: blur, re-read, and if the
 * value was wiped, type it with real key events + Enter, then blur and re-read again. Returns the value that actually stuck.
 */
export async function commitPickerValue(page: Page, locator: Locator, text: string): Promise<{ value: string; picker: boolean; retyped: boolean }> {
  let picker = false;
  try {
    picker = await withTimeout(locator.evaluate((el: any) => {
      if (el.tagName !== "INPUT") return false;
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type !== "text" && type !== "") return false;
      const hay = [el.className, el.id, el.name, el.getAttribute("placeholder"), el.getAttribute("aria-label"), el.getAttribute("autocomplete"), el.getAttribute("data-provide"), el.getAttribute("data-toggle")].map(s => String(s || "")).join(" ").toLowerCase();
      return /date|picker|calendar|dd\/mm|mm\/dd|yyyy|jj\/mm|aaaa|bday/.test(hay) || !!el.closest('[class*="datepicker" i], [class*="date-picker" i], [data-provide="datepicker"]');
    }), 1000, "picker check");
  } catch {}
  if (!picker) return { value: text, picker: false, retyped: false };
  const read = async () => withTimeout(locator.evaluate((el: any) => String(el.value ?? "")), 1000, "picker readback").catch(() => "");
  await page.keyboard.press("Tab").catch(() => {});
  await sleep(200);
  let v = await read();
  if (v === text) return { value: v, picker: true, retyped: false };
  // wiped or reformatted: retype with real keystrokes, confirm with Enter, blur
  await locator.click({ timeout: 2000, noWaitAfter: true }).catch(() => {});
  await page.keyboard.press("ControlOrMeta+a").catch(() => {});
  await page.keyboard.press("Backspace").catch(() => {});
  await locator.pressSequentially(text, { delay: 25 }).catch(() => {});
  await page.keyboard.press("Enter").catch(() => {});
  await sleep(150);
  await page.keyboard.press("Escape").catch(() => {});
  await page.keyboard.press("Tab").catch(() => {});
  await sleep(200);
  v = await read();
  return { value: v, picker: true, retyped: true };
}

export async function readBack(locator: Locator, isPassword: boolean): Promise<{ value: string; shown: string }> {
  let value = "";
  try {
    value = await withTimeout(locator.evaluate((el: any) => {
      if (el && typeof el.value === "string") return el.value as string;
      return (el?.isContentEditable ? (el.innerText || el.textContent || "") : "") as string;
    }), 2000, "readback");
  } catch {}
  const shown = isPassword ? MASK : (value.length > 40 ? `${value.slice(0, 37)}…` : value);
  return { value, shown };
}

export async function playwrightType(text: string, options: { id?: number; query?: string; selector?: string; clear?: boolean; pressEnter?: boolean; human?: boolean; secret?: boolean }): Promise<string> {
  const page = await getActivePage();
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;
  const human = options.human ?? humanDefault(page);
  const clear = options.clear !== false;

  let locator: Locator;
  let label: string;
  let isPassword = !!options.secret; // secret = value came from a {{VAULT}} alias → never echo it
  try {
    if (options.id !== undefined) {
      const r = await resolveRef(options.id);
      locator = r.locator;
      label = r.label;
    } else if (options.query) {
      try {
        const c = await resolveTarget(options.query, "type");
        locator = c.locator;
        label = describeCandidate(c);
        isPassword = !!c.isPassword;
      } catch (e: any) {
        if (/^Ambiguous/.test(String(e?.message))) throw e;
        const via = await resolveViaLabel(options.query, "type");
        if (!via) throw e;
        locator = via.locator;
        label = via.label;
      }
    } else if (options.selector) {
      const hit = await firstVisibleBySelector(page, options.selector);
      if (!hit) throw new Error(`No visible element matches selector "${options.selector}". Try rover_find "<label>" or rover_scan and pass the id.`);
      locator = hit.locator;
      label = `selector ${options.selector}`;
    } else {
      throw new Error("Provide id (from rover_scan/rover_find), query (label/placeholder/name), or selector (CSS)");
    }

    if (!isPassword) {
      try {
        isPassword = await withTimeout(locator.evaluate((el: any) =>
          (el?.type === "password") || /password/i.test(el?.getAttribute?.("autocomplete") || "")), 1500, "field check");
      } catch {}
    }
    if (options.secret) isPassword = true;

    if (osInputActive()) {
      await osType(page, locator, text, clear);
    } else if (human) {
      await humanClick(page, locator);
      await sleep(rand(80, 200));
      if (clear && !(await fieldIsEmpty(locator))) {
        await page.keyboard.press("ControlOrMeta+a");
        await sleep(rand(40, 120));
        await page.keyboard.press("Backspace");
        await sleep(rand(60, 160));
      }
      await humanType(page, text);
    } else {
      // fill() replaces the content; when appending, click + type instead
      await scrollToCenter(locator);
      if (clear) {
        try {
          await locator.fill(text, { timeout: 5000 });
        } catch (e: any) {
          // Non-fillable (custom editors): focus + select-all + type (long texts are inserted at once, like a paste)
          await locator.click({ timeout: 3000, noWaitAfter: true });
          await page.keyboard.press("ControlOrMeta+a");
          if (text.length > 200) await page.keyboard.insertText(text); else await page.keyboard.type(text);
        }
      } else {
        await locator.click({ timeout: 3000, noWaitAfter: true });
        await page.keyboard.press("End").catch(() => {});
        if (text.length > 200) await page.keyboard.insertText(text); else await page.keyboard.type(text);
      }
    }

    let rb = await readBack(locator, isPassword);
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    let expectedOk = clear ? (rb.value === text || norm(rb.value) === norm(text)) : rb.value.endsWith(text);
    let pickerNote = "";
    if (expectedOk && clear && !options.pressEnter && !isPassword) {
      // date pickers wipe fill()-ed values on blur: make sure the value survives losing focus
      const c = await commitPickerValue(page, locator, text);
      if (c.picker) {
        if (c.value !== text && norm(c.value) !== norm(text)) {
          expectedOk = false;
          rb = { value: c.value, shown: c.value.length > 40 ? c.value.slice(0, 37) + "…" : c.value };
        } else if (c.retyped) pickerNote = " (date picker: typed with key events + Enter)";
        else pickerNote = " (kept after blur)";
      }
    }
    let verdict = expectedOk
      ? `✓ value verified${pickerNote}`
      : rb.value === "" && text !== ""
        ? `MISMATCH (field shows "" — the widget wiped the value on blur (date picker?) or the app rejected it; try rover_set_date, the widget's own format, or clicking the day in its calendar)`
        : `MISMATCH (field shows "${rb.shown}")`;

    let enterNote = "";
    if (options.pressEnter) {
      await page.keyboard.press("Enter");
      await sleep(human ? rand(150, 350) : 120);
      // Tag/chip inputs and search boxes clear themselves on Enter: report what happened instead of a scary MISMATCH
      const after = await readBack(locator, isPassword).catch(() => ({ value: rb.value, shown: rb.shown }));
      if (expectedOk && after.value === "" && text !== "") {
        const asChip = await withTimeout(locator.evaluate((el: any, t: string) => {
          const needle = t.replace(/\s+/g, " ").trim().toLowerCase();
          let n = el.parentElement;
          for (let i = 0; i < 4 && n; i++, n = n.parentElement) {
            const txt = (n.innerText || "").replace(/\s+/g, " ").toLowerCase();
            if (txt.includes(needle)) return true;
          }
          return false;
        }, text), 1500, "chip check").catch(() => false);
        enterNote = asChip ? " + Enter → field cleared, text now shown as a tag/chip ✓" : " + Enter (field cleared — submitted or consumed by the page)";
      } else if (expectedOk) {
        enterNote = " + Enter";
      }
    }
    const suffix = await afterAction(page, { beforeUrl, beforePages, settleMs: options.pressEnter ? 1500 : 300 });
    const typed = isPassword ? MASK : `"${text.length > 40 ? text.slice(0, 37) + "…" : text}"`;
    return `Typed ${typed} into ${label} ${verdict}${enterNote}${suffix}`;
  } finally {
    await clearHitMarks(page);
  }
}


// ── Scroll ──────────────────────────────────────────────────────────

/** Wheel in a few uneven notches (a real hand never sends one 500 px delta). */
export async function humanWheel(page: Page, deltaY: number): Promise<void> {
  const notches = Math.max(2, Math.min(8, Math.round(Math.abs(deltaY) / 120)));
  let left = deltaY;
  for (let i = 0; i < notches; i++) {
    const part = i === notches - 1 ? left : Math.round(deltaY / notches * rand(0.6, 1.4));
    left -= part;
    await page.mouse.wheel(0, part);
    await sleep(rand(40, 140));
  }
}

/**
 * Scroll the page — or, with `container`, INSIDE a scrollable element (inbox lists, chat threads, side panels):
 * the mouse moves over the container and wheels there, so lazy/virtualized lists load more rows.
 */
export async function playwrightScroll(direction: string, amount?: number, selector?: string, container?: string): Promise<string> {
  const page = await getActivePage();
  const pixels = amount || 500;
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;
  const human = humanDefault(page);
  let result: string;

  const resolveAny = async (q: string): Promise<{ loc: Locator; label: string }> => {
    try {
      const loc = page.locator(q).first();
      if ((await loc.count()) > 0 && await loc.isVisible().catch(() => false)) return { loc, label: `"${q}"` };
    } catch {}
    const c = await resolveTarget(q, "any");
    return { loc: c.locator, label: describeCandidate(c) };
  };

  if (container) {
    const { loc, label } = await resolveAny(container);
    // the container itself must be on screen before the wheel can reach it
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await scrollToCenter(loc);
    const box = await loc.boundingBox({ timeout: 3000 });
    if (!box) throw new Error(`Container ${label} is not visible — rover_scroll it into view first.`);
    const before = await loc.evaluate((el: any) => el.scrollTop).catch(() => 0);
    if (direction === "top" || direction === "bottom") {
      await loc.evaluate((el: any, d: string) => { el.scrollTop = d === "top" ? 0 : el.scrollHeight; }, direction);
    } else {
      await page.mouse.move(box.x + box.width * rand(0.4, 0.6), box.y + box.height * rand(0.4, 0.6));
      await sleep(rand(60, 160));
      const delta = direction === "up" ? -pixels : pixels;
      if (human) await humanWheel(page, delta); else await page.mouse.wheel(0, delta);
    }
    await sleep(250);
    const after = await loc.evaluate((el: any) => ({ top: el.scrollTop, max: Math.max(0, el.scrollHeight - el.clientHeight) })).catch(() => ({ top: 0, max: 0 }));
    result = `Scrolled ${direction} inside ${label}: ${Math.round(before)} → ${Math.round(after.top)} px${after.max ? ` of ${Math.round(after.max)}` : ""}${after.top >= after.max - 2 && direction === "down" ? " (bottom reached)" : ""}${Math.round(after.top) === Math.round(before) && direction !== "top" ? " — nothing moved: the container may not be scrollable; try the page or another selector" : ""}`;
    await clearHitMarks(page);
  } else if (selector) {
    const { loc, label } = await resolveAny(selector);
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 });
    await clearHitMarks(page);
    result = `Scrolled ${label} into view`;
  } else {
    const yBefore = await withTimeout(page.evaluate(() => window.scrollY), READ_TIMEOUT_MS, "rover_scroll").catch(() => 0);
    switch (direction) {
      case "top":
        await withTimeout(page.evaluate(() => window.scrollTo(0, 0)), READ_TIMEOUT_MS, "rover_scroll");
        result = "Scrolled to top of page";
        break;
      case "bottom":
        await withTimeout(page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)), READ_TIMEOUT_MS, "rover_scroll");
        result = "Scrolled to bottom of page";
        break;
      case "up":
        if (human) await humanWheel(page, -pixels); else await page.mouse.wheel(0, -pixels);
        result = `Scrolled up ${pixels}px`;
        break;
      default: // "down"
        if (human) await humanWheel(page, pixels); else await page.mouse.wheel(0, pixels);
        result = `Scrolled down ${pixels}px`;
    }
    await sleep(150);
    const yAfter = await withTimeout(page.evaluate(() => window.scrollY), READ_TIMEOUT_MS, "rover_scroll").catch(() => yBefore);
    if ((direction === "up" || direction === "down") && Math.round(yAfter) === Math.round(yBefore)) {
      result += " — page position unchanged (the wheel hit a non-scrolling area or the page is at its limit; use container=<selector> to scroll inside a list)";
    } else if (direction === "up" || direction === "down") {
      result += ` (page at ${Math.round(yAfter)} px)`;
    }
  }
  return result + await afterAction(page, { beforeUrl, beforePages, settleMs: 200 });
}


// ── Hover ───────────────────────────────────────────────────────────

export async function playwrightHover(options: { id?: number; query?: string; selector?: string }): Promise<string> {
  const page = await getActivePage();
  try {
    if (options.id !== undefined) {
      const r = await resolveRef(options.id);
      await r.locator.hover({ timeout: 5000 });
      return `Hovered ${r.label}`;
    }
    if (options.query) {
      const c = await resolveTarget(options.query, "any");
      await c.locator.hover({ timeout: 5000 });
      return `Hovered ${describeCandidate(c)}`;
    }
    if (options.selector) {
      const hit = await firstVisibleBySelector(page, options.selector);
      if (!hit) throw new Error(`No visible element matches selector "${options.selector}". Try rover_find "<text>" or rover_scan and pass the id.`);
      await hit.locator.hover({ timeout: 5000 });
      return `Hovered selector ${options.selector}`;
    }
    throw new Error("Provide id (from rover_scan/rover_find), query (text), or selector (CSS)");
  } finally {
    await clearHitMarks(page);
  }
}


// ── Drag & Drop ─────────────────────────────────────────────────────

export async function playwrightDragDrop(options: { fromSelector?: string; toSelector?: string; fromQuery?: string; toQuery?: string }): Promise<string> {
  const page = await getActivePage();
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;
  try {
    const pick = async (selector: string | undefined, query: string | undefined, what: string): Promise<{ locator: Locator; label: string }> => {
      if (query) {
        const c = await resolveTarget(query, "any");
        return { locator: c.locator, label: describeCandidate(c) };
      }
      if (selector) {
        const hit = await firstVisibleBySelector(page, selector);
        if (!hit) throw new Error(`No visible ${what} matches selector "${selector}". Try ${what === "source" ? "fromQuery" : "toQuery"} with visible text, or rover_find.`);
        return { locator: hit.locator, label: selector };
      }
      throw new Error(`Provide ${what === "source" ? "fromSelector or fromQuery" : "toSelector or toQuery"}`);
    };
    const from = await pick(options.fromSelector, options.fromQuery, "source");
    const to = await pick(options.toSelector, options.toQuery, "target");
    await from.locator.dragTo(to.locator, { timeout: 5000 });
    return `Dragged ${from.label} → ${to.label}${await afterAction(page, { beforeUrl, beforePages, settleMs: 300 })}`;
  } finally {
    await clearHitMarks(page);
  }
}


// ── Press & Hold ────────────────────────────────────────────────────

// Order matters: the actual button (often inside the PX iframe) first, the #px-captcha container last.
export const PRESS_HOLD_SELECTORS = [
  '[aria-label*="press" i][aria-label*="hold" i]',
  'button:has-text("Press & Hold")', 'button:has-text("Press and Hold")', '[role="button"]:has-text("Press & Hold")',
  '[aria-label*="Press" i]',
  '[role="button"]:has-text("Press")', 'button:has-text("Hold")',
  'text=/press\\s*(&|and)\\s*hold/i',
  '#px-captcha', '[id^="px-captcha"]',
];

/** Find the press-and-hold control in the main frame or any iframe (incl. the PerimeterX #px-captcha frame). */
export async function findPressHoldTarget(page: Page, selector?: string, query?: string): Promise<{ locator: Locator; label: string }> {
  if (query) {
    const c = await resolveTarget(query, "any");
    return { locator: c.locator, label: describeCandidate(c) };
  }
  if (selector) {
    const hit = await firstVisibleBySelector(page, selector);
    if (!hit) throw new Error(`No visible element matches "${selector}" — try query with the button text, or rover_find "Press".`);
    return { locator: hit.locator, label: `selector ${selector}${hit.frameIndex ? ` (frame ${hit.frameIndex})` : ""}` };
  }
  const frames = orderedFrames(page);
  for (const sel of PRESS_HOLD_SELECTORS) {
    for (let fi = 0; fi < frames.length; fi++) {
      try {
        const loc = frames[fi].locator(sel);
        const n = await loc.count();
        for (let i = 0; i < Math.min(n, 5); i++) {
          const cand = loc.nth(i);
          if (await cand.isVisible()) {
            const box = await cand.boundingBox({ timeout: 1000 }).catch(() => null);
            if (box && box.width >= 20 && box.height >= 10) return { locator: cand, label: `${sel}${fi ? ` (frame ${fi})` : ""}` };
          }
        }
      } catch {}
    }
  }
  throw new Error("No press-and-hold control found in the page or its iframes. If the challenge is visible, pass query (button text) or selector; otherwise run rover_page to check for a challenge.");
}

export async function playwrightPressHold(durationMs: number, options: { selector?: string; query?: string } = {}): Promise<string> {
  const page = await getActivePage();
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;

  try {
    const { locator, label } = await findPressHoldTarget(page, options.selector, options.query);
    await locator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    const box = await locator.boundingBox({ timeout: 3000 });
    if (!box) throw new Error("Press-and-hold control has no bounding box (hidden or detached) — run rover_page / rover_scan again.");

    // Random point inside the central 50% of the button, curved approach from the last known mouse position
    const target = { x: box.x + box.width * rand(0.25, 0.75), y: box.y + box.height * rand(0.25, 0.75) };
    let from = mousePos.get(page);
    if (!from) {
      const vp = page.viewportSize() || { width: 1200, height: 800 };
      from = { x: vp.width * rand(0.3, 0.7), y: vp.height * rand(0.3, 0.7) };
    }
    await sleep(rand(250, 700));
    await moveMouseHuman(page, from, target);
    await sleep(rand(80, 200));

    const hold = Math.round(durationMs * rand(0.9, 1.25));
    const t0 = Date.now();
    await page.mouse.down();
    // Small ±1 px jitters while holding — a perfectly still press is itself a signal
    let cur = { ...target };
    while (Date.now() - t0 < hold) {
      const remaining = hold - (Date.now() - t0);
      await sleep(Math.min(remaining, rand(150, 400)));
      if (Date.now() - t0 >= hold) break;
      cur = { x: target.x + rand(-1, 1), y: target.y + rand(-1, 1) };
      await page.mouse.move(cur.x, cur.y).catch(() => {});
    }
    await page.mouse.up();
    mousePos.set(page, cur);
    await sleep(rand(120, 300));

    const suffix = await afterAction(page, { beforeUrl, beforePages, settleMs: 2500 });
    const still = await detectChallenge(page);
    const outcome = still ? ` — challenge (${still}) still present: do NOT retry in a loop; surface it to the human.` : "";
    return `Held ${label} at (${Math.round(target.x)}, ${Math.round(target.y)}) for ${hold} ms${outcome}${suffix}`;
  } finally {
    await clearHitMarks(page);
  }
}


// ── Press Key ───────────────────────────────────────────────────────

export function normalizeKey(key: string): string {
  // Accept 'Ctrl+a', 'Cmd+v', 'Option+x' etc. (Playwright wants Control/Meta/Alt)
  return key.split("+").map(part => {
    const p = part.trim();
    const low = p.toLowerCase();
    if (low === "ctrl" || low === "control") return "Control";
    if (low === "cmd" || low === "command" || low === "meta" || low === "super") return "Meta";
    if (low === "opt" || low === "option" || low === "alt") return "Alt";
    if (low === "shift") return "Shift";
    if (low === "esc") return "Escape";
    if (low === "return") return "Enter";
    if (low === "del") return "Delete";
    if (low === "space") return " ";
    return p;
  }).join("+");
}

export async function playwrightPress(key: string): Promise<string> {
  const page = await getActivePage();
  const beforeUrl = page.url();
  const beforePages = page.context().pages().length;
  const k = normalizeKey(key);
  const r = await raceDialog(page, page.keyboard.press(k), 5000);
  const settleMs = r.dialog ? 0 : (/Enter|Escape|Tab/.test(k) ? 1000 : 150);
  return `Pressed: ${k}${await afterAction(page, { beforeUrl, beforePages, settleMs })}`;
}
