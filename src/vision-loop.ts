// Vision Loop — Anthropic Computer Use API
//
// Uses the Anthropic computer-use tool (computer_20251124 on Claude 4.6+/5,
// computer_20250124 on Haiku 4.5 / Sonnet 4.5) — the model returns pixel
// coordinates relative to the screenshot it was shown; we map them back to
// macOS screen points and execute at OS level.
//
// Flow:
//   1. Capture the frame (region / browser window / full screen) → resize so
//      the long side fits within 1024 px, aspect ratio preserved
//   2. Send to Claude with the computer tool (display size = real image size)
//   3. Claude returns tool_use actions (click, type, key, scroll, zoom, …)
//   4. Execute at OS level (all child processes argv-only; see os-control.ts)
//   5. Return a fresh screenshot as the tool_result → Claude continues
//   6. Stop on DONE:/FAILED:, max steps, max_tokens, refusal or error
//
// SAFETY: respects the same kill switch and ROVER_ALLOW_SCREENSHOT gate as
// os_screenshot / os_click. Credential values are never logged; typed text
// that matches a credential is recorded as "[secret]".

import Anthropic from "@anthropic-ai/sdk";
import { execFile } from "child_process";
import { promisify } from "util";
import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { join } from "path";
import { homedir } from "os";
import * as osCtrl from "./os-control.js";
import { config } from "./config.js";

const execFileAsync = promisify(execFile);

// ── Types ─────────────────────────────────────────────────────────

export interface VisionAction {
  action: "click" | "right_click" | "double_click" | "type" | "scroll" | "press" | "move" | "wait" | "done" | "fail" | "screenshot" | "key" | "left_click" | "left_click_drag" | "middle_click" | "triple_click" | "cursor_position" | "mouse_move" | "hold_key" | "left_mouse_down" | "left_mouse_up" | "zoom" | string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  reason: string;
  secret?: boolean;
}

export interface LoopOptions {
  task: string;
  maxSteps?: number;
  model?: string;
  screenshotRegion?: { x: number; y: number; w: number; h: number };
  verbose?: boolean;
  domContext?: string;
  credentials?: Record<string, string>;
  maxSeconds?: number;
}

export interface LoopResult {
  success: boolean;
  steps: number;
  actions: VisionAction[];
  finalReason: string;
  screenshots: string[];
  method?: "cdp" | "vision";
  usage?: { inputTokens: number; outputTokens: number };
}

// ── Model / tool version ──────────────────────────────────────────

export const DEFAULT_VISION_MODEL = "claude-opus-5";

export function resolveVisionModel(explicit?: string): string {
  return explicit || config.visionModel || process.env.ROVER_VISION_MODEL || DEFAULT_VISION_MODEL;
}

// Older models only support the 2025-01-24 tool generation (no zoom).
export function computerToolForModel(model: string): { type: string; beta: string; zoom: boolean } {
  if (/haiku-4-5|sonnet-4-5|opus-4-1|claude-(sonnet|opus)-4(-\d{8})?$/.test(model)) {
    return { type: "computer_20250124", beta: "computer-use-2025-01-24", zoom: false };
  }
  return { type: "computer_20251124", beta: "computer-use-2025-11-24", zoom: true };
}

// ── Auth preflight ────────────────────────────────────────────────

export function checkVisionAuth(): string | null {
  const key = process.env.ANTHROPIC_API_KEY || "";
  const authToken = process.env.ANTHROPIC_AUTH_TOKEN || "";
  if (key.startsWith("sk-ant-oat") || authToken.startsWith("sk-ant-oat")) {
    return "ANTHROPIC_API_KEY must be a real API key (sk-ant-api03-…); Claude Code OAuth tokens (sk-ant-oat…) are not accepted by the Messages API. Create one at console.anthropic.com and set it in the rover-mcp env.";
  }
  if (!key && !authToken) {
    return "ANTHROPIC_API_KEY is not set. rover_auto/rover_hybrid call the Anthropic Messages API directly — create an API key (sk-ant-api03-…) at console.anthropic.com and set ANTHROPIC_API_KEY in the rover-mcp env.";
  }
  return null;
}

// ── Screenshot helper ─────────────────────────────────────────────

// Fit the long side within this many pixels (aspect ratio preserved)
const MAX_LONG_EDGE = 1024;

interface Frame { x: number; y: number; w: number; h: number }          // screen points
interface Shot { base64: string; width: number; height: number; mediaType: "image/png" }

const TMP_DIR = join(homedir(), ".rover-mcp", "tmp");
async function tmpFile(name: string): Promise<string> {
  await mkdir(TMP_DIR, { recursive: true, mode: 0o700 }).catch(() => {});
  return join(TMP_DIR, name);
}

async function imageDims(path: string): Promise<{ w: number; h: number }> {
  const { stdout } = await execFileAsync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", path], { timeout: 10_000 });
  return {
    w: Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1] ?? 0),
    h: Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1] ?? 0),
  };
}

// Capture `frame` (points), resize so the long edge fits `maxEdge` (aspect ratio
// preserved; never upscaled unless `allowUpscale`), return PNG base64 + real dims.
async function captureFrame(frame: Frame, maxEdge = MAX_LONG_EDGE, allowUpscale = false): Promise<Shot> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const rawPath = await tmpFile(`rover-cu-${stamp}.png`);
  const outPath = await tmpFile(`rover-cu-${stamp}-fit.png`);
  await osCtrl.captureToFile(rawPath, frame);
  try {
    const raw = await imageDims(rawPath);
    if (allowUpscale || Math.max(raw.w, raw.h) > maxEdge) {
      // -Z keeps aspect ratio (fits within maxEdge on the longer side)
      await execFileAsync("/usr/bin/sips", ["-Z", String(maxEdge), rawPath, "--out", outPath], { timeout: 20_000 });
    } else {
      await writeFile(outPath, await readFile(rawPath));
    }
  } catch {
    await writeFile(outPath, await readFile(rawPath));
  }
  const dims = await imageDims(outPath);
  const data = await readFile(outPath);
  unlink(rawPath).catch(() => {});
  unlink(outPath).catch(() => {});
  return { base64: data.toString("base64"), width: dims.w, height: dims.h, mediaType: "image/png" };
}

// Map image-pixel coordinates (what the model sees) → screen points.
function makeMapper(frame: Frame, imgW: number, imgH: number) {
  const fx = frame.w / Math.max(1, imgW);
  const fy = frame.h / Math.max(1, imgH);
  return (x: number, y: number): [number, number] => [
    Math.round(frame.x + x * fx),
    Math.round(frame.y + y * fy),
  ];
}

// ── Quartz helpers for actions os-control does not expose ────────
// All parameters travel via argv (sys.argv) — nothing is interpolated.

const MULTI_CLICK_SCRIPT = `
import Quartz, time, sys
x, y, clicks, kind = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
if kind == 'right':
    btn, dn, up = Quartz.kCGMouseButtonRight, Quartz.kCGEventRightMouseDown, Quartz.kCGEventRightMouseUp
elif kind == 'middle':
    btn, dn, up = Quartz.kCGMouseButtonCenter, Quartz.kCGEventOtherMouseDown, Quartz.kCGEventOtherMouseUp
else:
    btn, dn, up = Quartz.kCGMouseButtonLeft, Quartz.kCGEventLeftMouseDown, Quartz.kCGEventLeftMouseUp
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (x, y), 0))
time.sleep(0.04)
for i in range(clicks):
    d = Quartz.CGEventCreateMouseEvent(None, dn, (x, y), btn)
    u = Quartz.CGEventCreateMouseEvent(None, up, (x, y), btn)
    if i > 0:
        Quartz.CGEventSetIntegerValueField(d, Quartz.kCGMouseEventClickState, i + 1)
        Quartz.CGEventSetIntegerValueField(u, Quartz.kCGMouseEventClickState, i + 1)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, d)
    time.sleep(0.05)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, u)
    time.sleep(0.07)
print('OK')
`;

const MOUSE_BUTTON_SCRIPT = `
import Quartz, sys
x, y, state = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
t = Quartz.kCGEventLeftMouseDown if state == 'down' else Quartz.kCGEventLeftMouseUp
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, t, (x, y), Quartz.kCGMouseButtonLeft))
print('OK')
`;

const DRAG_SCRIPT = `
import Quartz, time, sys
x0, y0, x1, y1 = [int(v) for v in sys.argv[1:5]]
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (x0, y0), 0))
time.sleep(0.05)
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseDown, (x0, y0), Quartz.kCGMouseButtonLeft))
time.sleep(0.1)
steps = 12
for i in range(1, steps + 1):
    t = i / steps
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseDragged, (x0 + (x1 - x0) * t, y0 + (y1 - y0) * t), Quartz.kCGMouseButtonLeft))
    time.sleep(0.02)
time.sleep(0.1)
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseUp, (x1, y1), Quartz.kCGMouseButtonLeft))
print('OK')
`;

const SCROLL_SCRIPT = `
import Quartz, sys
x, y, dy, dx = [int(v) for v in sys.argv[1:5]]
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (x, y), 0))
ev = Quartz.CGEventCreateScrollWheelEvent(None, Quartz.kCGScrollEventUnitPixel, 2, dy, dx)
Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
print('OK')
`;

const MODIFIER_CLICK_SCRIPT = `
import Quartz, time, sys
x, y, code = int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
flags = {56: Quartz.kCGEventFlagMaskShift, 55: Quartz.kCGEventFlagMaskCommand, 58: Quartz.kCGEventFlagMaskAlternate, 59: Quartz.kCGEventFlagMaskControl}.get(code, 0)
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateKeyboardEvent(None, code, True))
time.sleep(0.05)
d = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseDown, (x, y), Quartz.kCGMouseButtonLeft)
u = Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseUp, (x, y), Quartz.kCGMouseButtonLeft)
Quartz.CGEventSetFlags(d, flags); Quartz.CGEventSetFlags(u, flags)
Quartz.CGEventPost(Quartz.kCGHIDEventTap, d)
time.sleep(0.07)
Quartz.CGEventPost(Quartz.kCGHIDEventTap, u)
time.sleep(0.05)
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateKeyboardEvent(None, code, False))
print('OK')
`;

const HOLD_KEY_SCRIPT = `
import Quartz, time, sys
code, secs = int(sys.argv[1]), float(sys.argv[2])
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateKeyboardEvent(None, code, True))
time.sleep(max(0.0, min(secs, 10.0)))
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateKeyboardEvent(None, code, False))
print('OK')
`;

async function quartz(script: string, args: (string | number)[]): Promise<void> {
  const r = await osCtrl.runPython(script, args.map(String), { timeoutMs: 15_000 });
  if (r.code !== 0) throw new Error(`Quartz action failed: ${r.stderr.trim().split("\n").slice(-1)[0] || `exit ${r.code}`}`);
}

// Key names the computer-use tool emits (xdotool style) → os-control names.
// macOS: ctrl+<shortcut> from the model is almost always meant as cmd+<shortcut>.
const KEY_NAME_MAP: Record<string, string> = {
  return: "enter", kp_enter: "enter", backspace: "backspace", space: "space",
  page_up: "pageup", page_down: "pagedown", prior: "pageup", next: "pagedown",
  up: "arrowup", down: "arrowdown", left: "arrowleft", right: "arrowright",
  escape: "escape", esc: "escape", delete: "forwarddelete", tab: "tab",
  home: "home", end: "end", super: "cmd", meta: "cmd", command: "cmd", cmd: "cmd",
  control: "ctrl", ctrl: "ctrl", alt: "alt", option: "alt", shift: "shift",
};
const CMD_SHORTCUTS = new Set(["a", "c", "v", "x", "z", "y", "l", "t", "w", "f", "r", "n", "s", "p", "q", "k", "d", "[", "]", "+", "-", "=", "0"]);

export function translateKeyCombo(combo: string): string {
  const parts = combo.split("+").map((p) => p.trim()).filter(Boolean).map((p) => KEY_NAME_MAP[p.toLowerCase()] ?? p.toLowerCase());
  if (parts.length >= 2) {
    const main = parts[parts.length - 1];
    const mods = parts.slice(0, -1);
    if (mods.includes("ctrl") && !mods.includes("cmd") && CMD_SHORTCUTS.has(main)) {
      return [...mods.map((m) => (m === "ctrl" ? "cmd" : m)), main].join("+");
    }
  }
  return parts.join("+");
}

// Single macOS virtual key codes for hold_key
const HOLD_CODES: Record<string, number> = { shift: 56, cmd: 55, alt: 58, ctrl: 59, space: 49, arrowup: 126, arrowdown: 125, arrowleft: 123, arrowright: 124, enter: 36, tab: 48, escape: 53 };

// ── Execute a computer-use action at OS level ─────────────────────

interface ExecContext {
  frame: Frame;
  toScreen: (x: number, y: number) => [number, number];
  imgW: number;
  imgH: number;
  zoomEnabled: boolean;
}

type ActionResult = { shot?: Shot; text: string };

async function executeComputerAction(action: string, params: any, ctx: ExecContext): Promise<ActionResult> {
  const coord = (c: any): [number, number] | null => {
    if (!Array.isArray(c) || c.length < 2) return null;
    const x = Number(c[0]), y = Number(c[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (x < 0 || y < 0 || x > ctx.imgW || y > ctx.imgH) {
      throw new Error(`Coordinates (${x}, ${y}) are outside display bounds (${ctx.imgW}x${ctx.imgH}).`);
    }
    return ctx.toScreen(x, y);
  };

  switch (action) {
    case "screenshot":
      return { shot: await captureFrame(ctx.frame), text: "screenshot" };

    case "left_click":
    case "click": {
      const c = coord(params.coordinate);
      if (!c) return { text: "No coordinate provided" };
      const mod = params.text ? translateKeyCombo(String(params.text)) : "";
      const modCode = mod ? HOLD_CODES[mod] : undefined;
      await osCtrl.mouseMove(c[0], c[1], true);
      if (modCode !== undefined) {
        // Modifier-click (shift/cmd/alt + click): hold the modifier around the click
        await quartz(MODIFIER_CLICK_SCRIPT, [c[0], c[1], modCode]);
        return { text: `${mod}+clicked at screen (${c[0]}, ${c[1]})` };
      }
      await osCtrl.mouseClick(c[0], c[1], "left", false, { pressMs: 60 + Math.random() * 80 });
      return { text: `Clicked at screen (${c[0]}, ${c[1]})` };
    }

    case "right_click": {
      const c = coord(params.coordinate);
      if (!c) return { text: "No coordinate provided" };
      await osCtrl.mouseMove(c[0], c[1], true);
      await osCtrl.mouseClick(c[0], c[1], "right", false, { pressMs: 60 + Math.random() * 80 });
      return { text: `Right-clicked at (${c[0]}, ${c[1]})` };
    }

    case "double_click": {
      const c = coord(params.coordinate);
      if (!c) return { text: "No coordinate provided" };
      await osCtrl.mouseMove(c[0], c[1], true);
      await quartz(MULTI_CLICK_SCRIPT, [c[0], c[1], 2, "left"]);
      return { text: `Double-clicked at (${c[0]}, ${c[1]})` };
    }

    case "triple_click": {
      const c = coord(params.coordinate);
      if (!c) return { text: "No coordinate provided" };
      await osCtrl.mouseMove(c[0], c[1], true);
      await quartz(MULTI_CLICK_SCRIPT, [c[0], c[1], 3, "left"]);
      return { text: `Triple-clicked at (${c[0]}, ${c[1]})` };
    }

    case "middle_click": {
      const c = coord(params.coordinate);
      if (!c) return { text: "No coordinate provided" };
      await quartz(MULTI_CLICK_SCRIPT, [c[0], c[1], 1, "middle"]);
      return { text: `Middle-clicked at (${c[0]}, ${c[1]})` };
    }

    case "left_mouse_down":
    case "left_mouse_up": {
      const c: [number, number] = coord(params.coordinate) ?? (await osCtrl.getMousePosition().then((p) => [p.x, p.y] as [number, number]));
      await quartz(MOUSE_BUTTON_SCRIPT, [c[0], c[1], action === "left_mouse_down" ? "down" : "up"]);
      return { text: `${action} at (${c[0]}, ${c[1]})` };
    }

    case "type":
      if (typeof params.text === "string" && params.text.length) {
        await osCtrl.keyboardType(params.text, false);
        return { text: `Typed ${params.text.length} chars` };
      }
      return { text: "No text provided" };

    case "key": {
      if (!params.text) return { text: "No key provided" };
      const combo = translateKeyCombo(String(params.text));
      const out = await osCtrl.keyboardPress(combo);
      return { text: out };
    }

    case "hold_key": {
      if (!params.text) return { text: "No key provided" };
      const name = translateKeyCombo(String(params.text));
      const code = HOLD_CODES[name];
      if (code === undefined) return { text: `hold_key: unsupported key ${name}` };
      await quartz(HOLD_KEY_SCRIPT, [code, Number(params.duration ?? 1)]);
      return { text: `Held ${name} for ${params.duration ?? 1}s` };
    }

    case "mouse_move":
    case "move": {
      const c = coord(params.coordinate);
      if (!c) return { text: "No coordinate provided" };
      await osCtrl.mouseMove(c[0], c[1], true);
      return { text: `Moved to (${c[0]}, ${c[1]})` };
    }

    case "left_click_drag": {
      const s = coord(params.start_coordinate);
      const e = coord(params.coordinate);
      if (!s || !e) return { text: "No coordinates provided" };
      await osCtrl.mouseMove(s[0], s[1], true);
      await quartz(DRAG_SCRIPT, [s[0], s[1], e[0], e[1]]);
      return { text: `Dragged from (${s[0]},${s[1]}) to (${e[0]},${e[1]})` };
    }

    case "cursor_position": {
      const pos = await osCtrl.getMousePosition();
      // Report in image coordinates (what the model reasons in)
      const ix = Math.round((pos.x - ctx.frame.x) * ctx.imgW / ctx.frame.w);
      const iy = Math.round((pos.y - ctx.frame.y) * ctx.imgH / ctx.frame.h);
      return { text: `Cursor at (${ix}, ${iy})` };
    }

    case "scroll": {
      const dir: string = params.scroll_direction || params.direction || "down";
      const ticks = Number(params.scroll_amount ?? params.amount ?? 3);
      const px = Math.max(1, Math.min(50, ticks)) * 100;
      const c = coord(params.coordinate) ?? ctx.toScreen(ctx.imgW / 2, ctx.imgH / 2);
      const dy = dir === "down" ? -px : dir === "up" ? px : 0;
      const dx = dir === "right" ? -px : dir === "left" ? px : 0;
      await quartz(SCROLL_SCRIPT, [c[0], c[1], dy, dx]);
      return { text: `Scrolled ${dir} ${ticks} ticks at (${c[0]},${c[1]})` };
    }

    case "wait": {
      const secs = Math.max(0, Math.min(30, Number(params.duration ?? 1)));
      await new Promise((r) => setTimeout(r, secs * 1000));
      return { shot: await captureFrame(ctx.frame), text: `Waited ${secs}s` };
    }

    case "zoom": {
      if (!ctx.zoomEnabled) return { text: "zoom not enabled for this model" };
      const r = params.region;
      if (!Array.isArray(r) || r.length !== 4) return { text: "zoom requires region [x1, y1, x2, y2]" };
      const [x1, y1, x2, y2] = r.map(Number);
      const [sx1, sy1] = ctx.toScreen(Math.min(x1, x2), Math.min(y1, y2));
      const [sx2, sy2] = ctx.toScreen(Math.max(x1, x2), Math.max(y1, y2));
      const sub: Frame = { x: sx1, y: sy1, w: Math.max(8, sx2 - sx1), h: Math.max(8, sy2 - sy1) };
      const shot = await captureFrame(sub, MAX_LONG_EDGE, true);
      return { shot, text: `Zoomed region ${r.join(",")}` };
    }

    default:
      return { text: `Unknown action: ${action}` };
  }
}

// ── Helpers ───────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are operating a macOS desktop (the user's Brave/Chrome browser window) through the computer tool.
Rules:
- This is macOS: use cmd (not ctrl) for shortcuts — cmd+a select all, cmd+c/cmd+v copy/paste, cmd+l focus the address bar, cmd+t new tab.
- The screenshot is a scaled image; click precisely on the centre of the element you want.
- After typing into a field, verify the value in the next screenshot before moving on.
- Only use credentials that were explicitly given to you; never guess or invent passwords, codes or personal data.
- Do not dismiss or solve CAPTCHAs by guessing; if you hit one, stop and report it.
- When the task is complete, reply with a final message starting with "DONE:" followed by a one-line summary.
- If the task cannot be completed, reply with a final message starting with "FAILED:" and the reason.`;

function maskSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 3) out = out.split(s).join("********");
  }
  return out;
}

// Keep only the last N image blocks in the message history; older ones become a short stub.
function pruneImages(messages: any[], keep: number): void {
  const images: Array<{ arr: any[]; idx: number }> = [];
  for (const m of messages) {
    if (m.role !== "user" || !Array.isArray(m.content)) continue;
    for (const block of m.content) {
      if (block.type === "tool_result" && Array.isArray(block.content)) {
        block.content.forEach((c: any, i: number) => { if (c.type === "image") images.push({ arr: block.content, idx: i }); });
      } else if (block.type === "image") {
        images.push({ arr: m.content, idx: m.content.indexOf(block) });
      }
    }
  }
  const toStub = images.slice(0, Math.max(0, images.length - keep));
  for (const { arr, idx } of toStub) {
    arr[idx] = { type: "text", text: "[earlier screenshot removed to save context]" };
  }
}

function summarizeOutcome(text: string): { success: boolean; reason: string } {
  const t = text.trim();
  if (/^\s*DONE\b/i.test(t) || /\bDONE:/.test(t)) return { success: true, reason: t || "Task completed" };
  if (/^\s*FAILED\b/i.test(t) || /\bFAILED:/.test(t)) return { success: false, reason: t };
  if (/\b(cannot|can't|unable|could not|couldn't|not able|failed|blocked|captcha)\b/i.test(t)) return { success: false, reason: t };
  return { success: !!t, reason: t || "Model ended the turn without a DONE:/FAILED: summary" };
}

// ── Main vision loop using Computer Use API ──────────────────────

export async function runVisionLoop(options: LoopOptions): Promise<LoopResult> {
  const {
    task,
    maxSteps = 20,
    screenshotRegion,
    verbose = false,
    domContext,
    credentials,
    maxSeconds = 600,
  } = options;
  const model = resolveVisionModel(options.model);
  const tool = computerToolForModel(model);

  const actions: VisionAction[] = [];
  const screenshots: string[] = [];
  const secretValues = credentials ? Object.values(credentials).filter((v) => typeof v === "string" && v.length >= 3) : [];
  const log = (msg: string) => verbose && console.error(`[computer-use] ${maskSecrets(msg, secretValues)}`);
  const usage = { inputTokens: 0, outputTokens: 0 };
  const fail = (reason: string): LoopResult => ({ success: false, steps: 0, actions, finalReason: reason, screenshots, method: "vision", usage });

  // 1. Auth preflight — before any API call
  const authErr = checkVisionAuth();
  if (authErr) return fail(authErr);

  // 2. Same gates as the os_* tools
  if (osCtrl.isKillSwitchActive()) return fail("Kill switch is active — the user took control. Call os_kill_switch with action: \"stop\" to reset.");
  try {
    await osCtrl.requestScreenshotPermission(!screenshotRegion);
  } catch (e: any) {
    return fail(e.message);
  }
  const pre = await osCtrl.osPreflight();
  if (!pre.pyobjc) return fail(`Vision loop needs python3 + pyobjc for OS control.\n${pre.hints.join("\n")}`);
  if (pre.screenRecording === false) return fail(pre.hints.filter((h) => /Screen Recording/.test(h)).join("\n") || "Screen Recording permission missing");
  if (pre.accessibility === false) return fail(pre.hints.filter((h) => /Accessibility/.test(h)).join("\n") || "Accessibility permission missing");
  await osCtrl.ensureKillSwitch().catch(() => {});

  // 3. Fix the capture frame for the whole run (constant image size ⇒ constant display_*_px)
  let frame: Frame;
  if (screenshotRegion) {
    frame = screenshotRegion;
  } else {
    const b = await osCtrl.getBrowserWindowBounds();
    frame = b.appName !== "unknown"
      ? { x: b.x, y: b.y, w: b.width, h: b.height }
      : await osCtrl.getScreenSize().then((s) => ({ x: 0, y: 0, w: s.width, h: s.height }));
  }

  let initialShot: Shot;
  try {
    initialShot = await captureFrame(frame);
  } catch (e: any) {
    return fail(`Screenshot failed: ${e.message}`);
  }
  const displayWidth = initialShot.width;
  const displayHeight = initialShot.height;
  const ctx: ExecContext = {
    frame,
    toScreen: makeMapper(frame, displayWidth, displayHeight),
    imgW: displayWidth,
    imgH: displayHeight,
    zoomEnabled: tool.zoom,
  };

  log(`Starting Computer Use: model=${model} tool=${tool.type} image=${displayWidth}x${displayHeight} frame=${JSON.stringify(frame)}`);

  // 4. Build the first user message
  let userPrompt = task;
  if (credentials && Object.keys(credentials).length > 0) {
    userPrompt += `\n\nCredentials (use only where the task requires them):\n${Object.entries(credentials).map(([k, v]) => `  ${k}: ${v}`).join("\n")}`;
  }
  if (domContext) {
    const ctxText = domContext.length > 12_000 ? domContext.slice(0, 12_000) + "\n…[truncated]" : domContext;
    userPrompt += `\n\nPage context (accessibility snapshot):\n${ctxText}`;
  }

  const toolDef: any = {
    type: tool.type,
    name: "computer",
    display_width_px: displayWidth,
    display_height_px: displayHeight,
    display_number: 1,
  };
  if (tool.zoom) toolDef.enable_zoom = true;

  const messages: any[] = [
    {
      role: "user",
      content: [
        { type: "text", text: userPrompt },
        { type: "image", source: { type: "base64", media_type: initialShot.mediaType, data: initialShot.base64 } },
      ],
    },
  ];

  const client = new Anthropic();
  const startedAt = Date.now();
  let step = 0;
  let finalReason = "Max steps reached";
  let success = false;

  while (step < maxSteps) {
    if (osCtrl.isKillSwitchActive()) {
      finalReason = "USER TOOK CONTROL — Escape pressed or mouse moved. Stopped. Call os_kill_switch with action: \"stop\" to reset.";
      success = false;
      break;
    }
    if (Date.now() - startedAt > maxSeconds * 1000) {
      finalReason = `Time budget of ${maxSeconds}s exhausted`;
      success = false;
      break;
    }
    step++;
    log(`Step ${step}/${maxSteps}`);

    try {
      pruneImages(messages, 3);

      const response: any = await (client as any).beta.messages.create({
        model,
        max_tokens: 4096,
        system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
        tools: [toolDef],
        messages,
        betas: [tool.beta],
      });

      usage.inputTokens += response.usage?.input_tokens ?? 0;
      usage.outputTokens += response.usage?.output_tokens ?? 0;
      log(`Response: stop_reason=${response.stop_reason}, blocks=${response.content.length}`);

      const assistantContent = response.content;
      messages.push({ role: "assistant", content: assistantContent });

      const textBlocks = assistantContent.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ").trim();
      const toolUseBlocks = assistantContent.filter((b: any) => b.type === "tool_use");

      if (response.stop_reason === "refusal") {
        finalReason = `Model refused: ${response.stop_details?.explanation || textBlocks || "no explanation"}`;
        success = false;
        break;
      }
      if (response.stop_reason === "max_tokens") {
        finalReason = `Response truncated (max_tokens) — last text: ${textBlocks.slice(0, 300)}`;
        success = false;
        break;
      }
      if (toolUseBlocks.length === 0) {
        const outcome = summarizeOutcome(textBlocks);
        finalReason = outcome.reason;
        success = outcome.success;
        log(`End: ${finalReason}`);
        break;
      }

      const toolResults: any[] = [];
      for (const toolUse of toolUseBlocks) {
        const input = toolUse.input || {};
        const toolId: string = toolUse.id;
        const action: string = input.action || "screenshot";
        const isSecret = typeof input.text === "string" && secretValues.some((s) => input.text.includes(s));
        log(`Action: ${action}${input.coordinate ? ` @${JSON.stringify(input.coordinate)}` : ""}${action === "type" ? ` (${String(input.text ?? "").length} chars)` : input.text ? ` ${isSecret ? "[secret]" : input.text}` : ""}`);

        actions.push({
          action,
          x: input.coordinate?.[0],
          y: input.coordinate?.[1],
          text: action === "type" ? (isSecret ? "[secret]" : input.text) : undefined,
          key: action === "key" || action === "hold_key" ? input.text : undefined,
          reason: textBlocks ? textBlocks.slice(0, 200) : action,
          secret: isSecret || undefined,
        });

        let result: ActionResult;
        let isError = false;
        try {
          result = await executeComputerAction(action, input, ctx);
        } catch (e: any) {
          if (String(e.message).startsWith("USER INTERRUPTED") || osCtrl.isKillSwitchActive()) throw e;
          result = { text: `Error: ${e.message}` };
          isError = true;
        }

        let shot = result.shot;
        if (!shot) {
          await new Promise((r) => setTimeout(r, 250));
          try { shot = await captureFrame(ctx.frame); } catch {}
        }

        const content: any[] = [];
        if (shot) {
          const tmpPath = await tmpFile(`rover-cu-step-${startedAt}-${step}.png`);
          await writeFile(tmpPath, Buffer.from(shot.base64, "base64"), { mode: 0o600 });
          screenshots.push(tmpPath);
          content.push({ type: "image", source: { type: "base64", media_type: shot.mediaType, data: shot.base64 } });
        }
        content.push({ type: "text", text: maskSecrets(result.text, secretValues) });

        toolResults.push({ type: "tool_result", tool_use_id: toolId, content, ...(isError ? { is_error: true } : {}) });
        await new Promise((r) => setTimeout(r, 50));
      }

      messages.push({ role: "user", content: toolResults });
    } catch (err: any) {
      const msg = describeApiError(err);
      log(`Error: ${msg}`);
      finalReason = msg;
      success = false;
      break;
    }
  }

  return { success, steps: step, actions, finalReason, screenshots, method: "vision", usage };
}

function describeApiError(err: any): string {
  if (err instanceof Anthropic.AuthenticationError || err?.status === 401) {
    return "Authentication failed (401): ANTHROPIC_API_KEY is not a valid Messages API key. Use a key from console.anthropic.com (sk-ant-api03-…), not a Claude Code OAuth token.";
  }
  if (err instanceof Anthropic.PermissionDeniedError || err?.status === 403) return `Permission denied (403): ${err.message}`;
  if (err instanceof Anthropic.NotFoundError || err?.status === 404) return `Model not found (404): "${err.message}". Set ROVER_VISION_MODEL to a model that supports computer use (e.g. ${DEFAULT_VISION_MODEL}).`;
  if (err instanceof Anthropic.RateLimitError || err?.status === 429) return `Rate limited (429): ${err.message}`;
  if (err instanceof Anthropic.BadRequestError || err?.status === 400) return `Bad request (400): ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return `Network error reaching the Anthropic API: ${err.message}`;
  return `Error: ${err?.message || String(err)}`;
}

// ── Smart hybrid: try DOM first, fallback to Computer Use ─────────

export async function hybridRun(options: {
  task: string;
  domResult?: string;
  maxSteps?: number;
  verbose?: boolean;
  credentials?: Record<string, string>;
  domContext?: string;
  screenshotRegion?: LoopOptions["screenshotRegion"];
}): Promise<LoopResult> {
  const { task, domResult, maxSteps = 20, verbose = false, credentials, domContext, screenshotRegion } = options;

  if (domResult && !domResult.startsWith("Error:") && !domResult.startsWith("Element not found")) {
    return {
      success: true,
      steps: 1,
      actions: [{ action: "done", reason: `CDP action succeeded: ${domResult}` }],
      finalReason: "CDP action succeeded",
      screenshots: [],
      method: "cdp",
    };
  }

  return runVisionLoop({ task, maxSteps, verbose, credentials, domContext, screenshotRegion });
}
