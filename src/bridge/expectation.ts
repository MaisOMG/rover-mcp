import { z } from "zod";
import type { Page } from "playwright-core";
import { pendingDialogs, sleep, withTimeout } from "./state.js";

export const EXPECTATION = z.object({
  text: z.string().min(1).max(500).optional(),
  selector: z.string().min(1).max(500).optional(),
  url: z.string().min(1).max(500).optional(),
  timeoutMs: z.number().int().min(100).max(30000).optional(),
}).strict().refine(v => !!(v.text || v.selector || v.url), "Provide text, selector or url");
export type Expectation = z.infer<typeof EXPECTATION>;
export class PostconditionError extends Error {}

/** Same tab, all supplied conditions; no retries of the action, no external inference. */
export async function waitForExpectation(page: Page, expected: Expectation): Promise<void> {
  const deadline = Date.now() + (expected.timeoutMs ?? 10000);
  while (Date.now() < deadline) {
    if (page.isClosed() || pendingDialogs.has(page)) break;
    try {
      const matched = await withTimeout(page.evaluate(e => {
        if (e.url && !location.href.includes(e.url)) return false;
        if (e.text && !(document.body?.innerText || "").includes(e.text)) return false;
        if (e.selector) {
          const visible = Array.from(document.querySelectorAll(e.selector)).some(el => {
            const r = el.getBoundingClientRect(), style = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
          });
          if (!visible) return false;
        }
        return true;
      }, expected), Math.max(1, Math.min(1000, deadline - Date.now())), "click expectation");
      if (matched) return;
    } catch { /* A navigation may replace the execution context; bounded retry of observation only. */ }
    await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
  }
  throw new PostconditionError("Click executed; expected page state was not confirmed. Inspect the page before retrying: the action may already have succeeded. No click was repeated.");
}
