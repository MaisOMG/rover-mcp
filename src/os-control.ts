// OS-level mouse & keyboard control (macOS)
// Uses Quartz (pyobjc) / cliclick / AppleScript for native input simulation.
// No site can block these — they are real mouse/keyboard events at OS level.
//
// SECURITY: every child process in this file is spawned with an argv array
// (execFile / spawn). Caller-provided text is NEVER interpolated into a shell
// string — it travels via argv or stdin. Keep it that way.

import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { mkdir, readFile, unlink } from "fs/promises";
import { join } from "path";
import { homedir } from "os";
import { config } from "./config.js";

const execFileAsync = promisify(execFile);

// ── Human timing helpers ───────────────────────────────────────────
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const rand = (min: number, max: number) => min + Math.random() * (max - min);

// Random delay between min and max ms (simulates human reaction time)
function humanDelay(min = 60, max = 180): Promise<void> {
  return sleep(rand(min, max));
}

// Cubic Bezier interpolation — smooth natural mouse path
function bezierPoints(
  x0: number, y0: number,
  x1: number, y1: number,
  steps = 20
): Array<{ x: number; y: number }> {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const cp1x = x0 + dx * 0.25 + (Math.random() - 0.5) * Math.abs(dx) * 0.3;
  const cp1y = y0 + dy * 0.25 + (Math.random() - 0.5) * Math.abs(dy) * 0.3;
  const cp2x = x0 + dx * 0.75 + (Math.random() - 0.5) * Math.abs(dx) * 0.3;
  const cp2y = y0 + dy * 0.75 + (Math.random() - 0.5) * Math.abs(dy) * 0.3;

  const points: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x = mt * mt * mt * x0 + 3 * mt * mt * t * cp1x + 3 * mt * t * t * cp2x + t * t * t * x1;
    const y = mt * mt * mt * y0 + 3 * mt * mt * t * cp1y + 3 * mt * t * t * cp2y + t * t * t * y1;
    // Tiny micro-jitter (hand tremor)
    points.push({
      x: Math.round(x + (Math.random() - 0.5) * 1.5),
      y: Math.round(y + (Math.random() - 0.5) * 1.5),
    });
  }
  return points;
}

// Human mouse path: 20–40 step Bezier to a slightly overshot point, then a
// short correction back onto the target (people rarely stop exactly on it).
function humanPath(x0: number, y0: number, x1: number, y1: number): Array<{ x: number; y: number }> {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const mainSteps = 20 + Math.floor(Math.random() * 21); // 20-40
  if (dist < 60) return bezierPoints(x0, y0, x1, y1, Math.max(8, Math.round(mainSteps / 2)));

  const ux = (x1 - x0) / dist;
  const uy = (y1 - y0) / dist;
  const over = rand(2, Math.min(10, dist * 0.08));
  const perp = (Math.random() - 0.5) * over;
  const ox = x1 + ux * over - uy * perp;
  const oy = y1 + uy * over + ux * perp;

  const main = bezierPoints(x0, y0, Math.round(ox), Math.round(oy), mainSteps);
  const correction = bezierPoints(Math.round(ox), Math.round(oy), x1, y1, 3 + Math.floor(Math.random() * 4));
  // Last point must be exactly the target
  correction[correction.length - 1] = { x: x1, y: y1 };
  return [...main, ...correction.slice(1)];
}

// Character typing delays (humans type at variable speed)
function charDelay(char: string): number {
  if (" .,!?;:".includes(char)) return 80 + Math.random() * 120;
  if (char === char.toUpperCase() && char !== char.toLowerCase()) return 60 + Math.random() * 80;
  return 40 + Math.random() * 80;
}

function assertFiniteInt(n: number, name: string): number {
  if (!Number.isFinite(n)) throw new Error(`${name} must be a finite number`);
  return Math.round(n);
}

// ── Process helpers (argv only — never shell strings) ─────────────

export interface RunResult { stdout: string; stderr: string; code: number }

function runArgv(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number; stdin?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    } catch (e: any) {
      resolve({ stdout: "", stderr: e?.message || String(e), code: -1 });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch {}
      resolve({ stdout, stderr: stderr + `\n[timeout after ${opts.timeoutMs}ms]`, code: -2 });
    }, opts.timeoutMs ?? 30_000);

    child.stdout?.on("data", (d) => { stdout += d.toString(); });
    child.stderr?.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr + e.message, code: -1 });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code ?? -1 });
    });
    if (child.stdin) {
      child.stdin.on("error", () => {});
      if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
      else child.stdin.end();
    }
  });
}

// ── Python (pyobjc) resolution ────────────────────────────────────
// /usr/bin/python3 (Xcode CLT) has no pyobjc; Homebrew's usually does.
const PYTHON_CANDIDATES = [
  process.env.ROVER_PYTHON,
  "/opt/homebrew/bin/python3",
  "/usr/local/bin/python3",
  "python3",
].filter((p): p is string => !!p);

const PYOBJC_PROBE = "import Quartz, Vision, ApplicationServices, AppKit; print('ok')";

let resolvedPython: string | null | undefined; // undefined = not probed, null = none works
let resolvingPython: Promise<string | null> | null = null;

async function resolvePython(): Promise<string | null> {
  if (resolvedPython !== undefined) return resolvedPython;
  if (resolvingPython) return resolvingPython;
  resolvingPython = (async () => {
    for (const cand of PYTHON_CANDIDATES) {
      const r = await runArgv(cand, ["-c", PYOBJC_PROBE], { timeoutMs: 5000 });
      if (r.code === 0 && r.stdout.includes("ok")) { resolvedPython = cand; return cand; }
    }
    // Keep a bare python3 for runPython callers that don't need pyobjc, but mark pyobjc missing
    resolvedPython = null;
    return null;
  })();
  const out = await resolvingPython;
  resolvingPython = null;
  return out;
}

// Run a Python script with arguments passed via argv (sys.argv[1:]) and/or stdin.
// Never interpolate caller text into `script` — pass it through `args` or `stdin`.
export async function runPython(
  script: string,
  args: string[] = [],
  opts: { timeoutMs?: number; stdin?: string } = {},
): Promise<RunResult> {
  const py = (await resolvePython()) ?? process.env.ROVER_PYTHON ?? "python3";
  return runArgv(py, ["-c", script, ...args], { timeoutMs: opts.timeoutMs ?? 30_000, stdin: opts.stdin });
}

// Like runPython but throws with stderr when the script fails.
async function py(script: string, args: string[] = [], opts: { timeoutMs?: number; stdin?: string } = {}): Promise<string> {
  const r = await runPython(script, args, opts);
  if (r.code !== 0) {
    const pre = await osPreflight();
    const hint = pre.python && pre.pyobjc ? "" : `\n${pre.hints.join("\n")}`;
    throw new Error(`python helper failed (exit ${r.code}): ${r.stderr.trim().split("\n").slice(-1)[0] || "no output"}${hint}`);
  }
  return r.stdout;
}

// ── AppleScript helper ─────────────────────────────────────────────
// `script` must be a constant (no caller text). Caller text goes in `args`
// and is read inside the script as `item N of argv` within `on run argv`.
async function osascript(script: string, args: string[] = [], timeoutMs = 15_000): Promise<string> {
  const r = await runArgv("/usr/bin/osascript", ["-e", script, ...args], { timeoutMs });
  if (r.code !== 0) throw new Error(r.stderr.trim() || `osascript exited ${r.code}`);
  return r.stdout;
}

function notify(message: string, subtitle = ""): void {
  const script = `on run argv
  display notification (item 1 of argv) with title "Rover MCP" subtitle (item 2 of argv)
end run`;
  osascript(script, [message, subtitle], 5000).catch(() => {});
}

// ── Preflight: python / pyobjc / permissions ──────────────────────
export interface OsPreflight {
  ok: boolean;
  python: boolean;
  pyobjc: boolean;
  accessibility: boolean | null;
  screenRecording: boolean | null;
  cliclick: boolean;
  pythonPath: string | null;
  hints: string[];
}

let preflightCache: { at: number; value: OsPreflight } | null = null;
let preflightInflight: Promise<OsPreflight> | null = null;
const PREFLIGHT_TTL_MS = 60_000;

let useCliclick = false;
let cliclickPath = "/opt/homebrew/bin/cliclick";

async function detectCliclick(): Promise<boolean> {
  for (const p of ["/opt/homebrew/bin/cliclick", "/usr/local/bin/cliclick"]) {
    const r = await runArgv(p, ["-V"], { timeoutMs: 3000 });
    if (r.code === 0) { cliclickPath = p; useCliclick = true; return true; }
  }
  useCliclick = false;
  return false;
}

export async function osPreflight(force = false): Promise<OsPreflight> {
  if (!force && preflightCache && Date.now() - preflightCache.at < PREFLIGHT_TTL_MS) return preflightCache.value;
  if (preflightInflight) return preflightInflight;
  preflightInflight = (async () => {
    const hints: string[] = [];
    const [cli, pyPath] = await Promise.all([detectCliclick(), resolvePython()]);

    let pythonFound = !!pyPath;
    let pyobjc = !!pyPath;
    if (!pyPath) {
      // Is there any python3 at all?
      const anyPy = await runArgv("python3", ["-c", "print('ok')"], { timeoutMs: 5000 });
      pythonFound = anyPy.code === 0;
      pyobjc = false;
      if (!pythonFound) {
        hints.push("python3 not found. Install Homebrew python: `brew install python` (then `python3 -m pip install pyobjc-framework-Quartz pyobjc-framework-Vision pyobjc-framework-ApplicationServices`).");
      } else {
        hints.push("pyobjc is missing for the python3 on PATH (Quartz/Vision/ApplicationServices/AppKit). Install: `python3 -m pip install pyobjc-framework-Quartz pyobjc-framework-Vision pyobjc-framework-ApplicationServices` — or set ROVER_PYTHON=/opt/homebrew/bin/python3.");
      }
    }

    let accessibility: boolean | null = null;
    let screenRecording: boolean | null = null;
    if (pyPath) {
      const r = await runArgv(pyPath, ["-c", `
import json
out = {}
try:
    import ApplicationServices as A
    out['ax'] = bool(A.AXIsProcessTrusted())
except Exception:
    out['ax'] = None
try:
    import Quartz
    out['sr'] = bool(Quartz.CGPreflightScreenCaptureAccess()) if hasattr(Quartz, 'CGPreflightScreenCaptureAccess') else None
except Exception:
    out['sr'] = None
print(json.dumps(out))
`], { timeoutMs: 5000 });
      try {
        const j = JSON.parse(r.stdout.trim());
        accessibility = j.ax ?? null;
        screenRecording = j.sr ?? null;
      } catch {}
    }
    if (accessibility === false) {
      hints.push("Accessibility permission is NOT granted to the process running this server. System Settings → Privacy & Security → Accessibility → add/enable Terminal (or the app that launched Claude Code), then retry.");
    }
    if (screenRecording === false) {
      hints.push("Screen Recording permission is NOT granted (os_screenshot will capture only the wallpaper). System Settings → Privacy & Security → Screen Recording → enable the app running this server, then restart it.");
    }
    if (!cli && !pyobjc) {
      hints.push("No OS input backend available: install cliclick (`brew install cliclick`) or pyobjc (see above).");
    }

    const value: OsPreflight = {
      ok: (cli || pyobjc) && accessibility !== false,
      python: pythonFound,
      pyobjc,
      accessibility,
      screenRecording,
      cliclick: cli,
      pythonPath: pyPath,
      hints,
    };
    preflightCache = { at: Date.now(), value };
    return value;
  })();
  try { return await preflightInflight; } finally { preflightInflight = null; }
}

function accessibilityError(pre: OsPreflight): string {
  return [
    "OS control requires Accessibility permission.",
    "",
    "TO FIX (one-time setup):",
    "  1. Open System Settings → Privacy & Security → Accessibility",
    "  2. Click + and add Terminal (or the app running this server)",
    "  3. If already listed, toggle it OFF then ON",
    "  4. Retry the command",
    "",
    "ALTERNATIVE: Use rover_scan + rover_click (DOM-level, no permissions needed)",
    ...(pre.hints.length ? ["", ...pre.hints] : []),
  ].join("\n");
}

// Throws a helpful error (with preflight hints) when OS input cannot work.
async function ensureAccessibility(): Promise<OsPreflight> {
  const pre = await osPreflight();
  if (!pre.cliclick && !pre.pyobjc) {
    throw new Error(`OS control unavailable.\n${pre.hints.join("\n")}`);
  }
  if (pre.accessibility === false) {
    // Permission may have been granted since the last probe — re-check once.
    const fresh = await osPreflight(true);
    if (fresh.accessibility === false) throw new Error(accessibilityError(fresh));
    return fresh;
  }
  return pre;
}

// ── Screen geometry ───────────────────────────────────────────────
let screenScaleCache: { at: number; value: number } | null = null;

// NSScreen backingScaleFactor of the main display (2 on Retina).
// os_screenshot images are in device pixels; os_click takes points.
export async function screenScale(): Promise<number> {
  if (screenScaleCache && Date.now() - screenScaleCache.at < 300_000) return screenScaleCache.value;
  const s = await getScreenSize();
  screenScaleCache = { at: Date.now(), value: s.scaleFactor };
  return s.scaleFactor;
}

export async function getScreenSize(): Promise<{ width: number; height: number; scaleFactor: number }> {
  try {
    const out = await py(`
from AppKit import NSScreen
s = NSScreen.mainScreen()
f = s.frame()
print(int(f.size.width), int(f.size.height), float(s.backingScaleFactor()))
`, [], { timeoutMs: 8000 });
    const [w, h, sf] = out.trim().split(" ").map(Number);
    if (w > 0 && h > 0) return { width: w, height: h, scaleFactor: sf || 1 };
  } catch {}
  return { width: 1920, height: 1080, scaleFactor: 1 };
}

// ── Mouse control ─────────────────────────────────────────────────

const MOVE_SCRIPT = `
import Quartz, time, random, sys, json
points = json.loads(sys.stdin.read())
for i, (x, y) in enumerate(points):
    # Check Escape key every 8 points so the user can abort mid-move
    if i % 8 == 0 and i > 0:
        if Quartz.CGEventSourceKeyState(Quartz.kCGEventSourceStateHIDSystemState, 53):
            print('INTERRUPTED')
            sys.exit(0)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (x, y), 0))
    # Ease-in-out: slow at start/end, fast in the middle (8-20ms per step)
    t = i / max(len(points) - 1, 1)
    ease = 0.008 + 0.012 * (1.0 - abs(2 * t - 1))
    time.sleep(max(0.002, ease + random.uniform(-0.002, 0.002)))
print('OK')
`;

export async function mouseMove(x: number, y: number, human = false): Promise<string> {
  x = assertFiniteInt(x, "x"); y = assertFiniteInt(y, "y");
  const pre = await ensureAccessibility();
  markMouseMoveByUs();

  if (human && pre.pyobjc) {
    let curX = x - 100, curY = y - 100;
    try {
      const pos = await getMousePosition();
      curX = pos.x; curY = pos.y;
    } catch {}
    const points = humanPath(curX, curY, x, y).map((p) => [p.x, p.y]);
    markMouseMoveByUs();
    const r = await runPython(MOVE_SCRIPT, [], { stdin: JSON.stringify(points), timeoutMs: 20_000 });
    markMouseMoveByUs();
    if (r.stdout.includes("INTERRUPTED")) {
      triggerKillSwitch();
      throw new Error(USER_INTERRUPT_MSG);
    }
    if (r.code !== 0) throw new Error(`Mouse move failed: ${r.stderr.trim().split("\n").slice(-1)[0]}`);
    return `Mouse moved (human) to (${x}, ${y})`;
  }

  if (useCliclick) {
    await execFileAsync(cliclickPath, [`m:${x},${y}`], { timeout: 10_000 });
  } else {
    await py(`
import Quartz, sys
x, y = int(sys.argv[1]), int(sys.argv[2])
Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (x, y), 0))
`, [String(x), String(y)], { timeoutMs: 8000 });
  }
  return `Mouse moved to (${x}, ${y})${human && !pre.pyobjc ? " (straight — pyobjc missing, no Bezier path)" : ""}`;
}

const CLICK_SCRIPT = `
import Quartz, time, sys, json
cfg = json.loads(sys.stdin.read())
x, y = cfg['x'], cfg['y']
right = cfg['button'] == 'right'
button = Quartz.kCGMouseButtonRight if right else Quartz.kCGMouseButtonLeft
down_type = Quartz.kCGEventRightMouseDown if right else Quartz.kCGEventLeftMouseDown
up_type = Quartz.kCGEventRightMouseUp if right else Quartz.kCGEventLeftMouseUp

Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (x, y), button))
time.sleep(cfg.get('settleMs', 50) / 1000.0)

for i in range(cfg.get('clicks', 1)):
    down = Quartz.CGEventCreateMouseEvent(None, down_type, (x, y), button)
    up = Quartz.CGEventCreateMouseEvent(None, up_type, (x, y), button)
    if i > 0:
        Quartz.CGEventSetIntegerValueField(down, Quartz.kCGMouseEventClickState, i + 1)
        Quartz.CGEventSetIntegerValueField(up, Quartz.kCGMouseEventClickState, i + 1)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, down)
    time.sleep(cfg.get('pressMs', 40) / 1000.0)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, up)
    time.sleep(cfg.get('gapMs', 60) / 1000.0)
print('OK')
`;

export async function mouseClick(
  x: number, y: number,
  button: "left" | "right" = "left",
  doubleClick = false,
  opts: { pressMs?: number; settleMs?: number } = {},
): Promise<string> {
  x = assertFiniteInt(x, "x"); y = assertFiniteInt(y, "y");
  const pre = await ensureAccessibility();
  markMouseMoveByUs();
  // Timed press needs Quartz; plain clicks can use cliclick.
  const wantTiming = opts.pressMs !== undefined || opts.settleMs !== undefined;
  if (useCliclick && !(wantTiming && pre.pyobjc)) {
    const cmd = doubleClick ? "dc" : (button === "right" ? "rc" : "c");
    await execFileAsync(cliclickPath, [`${cmd}:${x},${y}`], { timeout: 10_000 });
  } else {
    await py(CLICK_SCRIPT, [], {
      stdin: JSON.stringify({
        x, y, button,
        clicks: doubleClick ? 2 : 1,
        pressMs: Math.round(opts.pressMs ?? 40),
        settleMs: Math.round(opts.settleMs ?? 50),
        gapMs: doubleClick ? 70 : 0,
      }),
      timeoutMs: 10_000,
    });
  }
  return `${doubleClick ? "Double-" : ""}${button}-clicked at (${x}, ${y})`;
}

// Human-like click. When a box (w/h) is given, the click lands on a random
// point inside the central 50% of the box rather than the exact centre.
export async function mouseClickHuman(
  x: number, y: number,
  button: "left" | "right" = "left",
  w?: number, h?: number,
): Promise<string> {
  x = assertFiniteInt(x, "x"); y = assertFiniteInt(y, "y");
  if (w && h && w > 2 && h > 2) {
    // (x, y) is the box centre — pick a point within the central 50% (±25% of each side)
    x = Math.round(x + (Math.random() - 0.5) * w * 0.5);
    y = Math.round(y + (Math.random() - 0.5) * h * 0.5);
  }
  notify(`Rover is clicking at (${x}, ${y})`, "Move mouse or press Escape to cancel");
  // Pre-click "think" pause
  await humanDelay(150, 600);
  await mouseMove(x, y, true); // throws USER_INTERRUPT_MSG if Escape is pressed mid-move
  await humanDelay(40, 120);
  await mouseClick(x, y, button, false, { pressMs: rand(60, 140), settleMs: rand(20, 60) });
  await humanDelay(60, 150);
  return `Human click at (${x}, ${y})`;
}

// Alias with explicit box parameters
export const humanClick = mouseClickHuman;

// ── Keyboard control ──────────────────────────────────────────────

const KEYSTROKE_ARGV_SCRIPT = `on run argv
  tell application "System Events" to keystroke (item 1 of argv)
end run`;

async function typeChunk(text: string): Promise<void> {
  if (!text) return;
  if (useCliclick) {
    await execFileAsync(cliclickPath, [`t:${text}`], { timeout: 60_000 });
  } else {
    await osascript(KEYSTROKE_ARGV_SCRIPT, [text], 60_000);
  }
}

export async function keyboardType(text: string, human = false): Promise<string> {
  await ensureAccessibility();
  if (human) {
    // Character by character with human-like delays (argv per char — no shell)
    for (const char of text) {
      if (char === "\n") { await keyboardPress("enter"); }
      else if (char === "\t") { await keyboardPress("tab"); }
      else {
        try { await typeChunk(char); } catch (e: any) {
          throw new Error(`Typing failed at a character: ${e.message}`);
        }
      }
      await sleep(charDelay(char));
      // Occasional short "thinking" pause
      if (Math.random() < 0.04) await sleep(rand(200, 600));
    }
    return `Typed (human): ${text.length} chars`;
  }

  // Non-human: one process per line (newline → Return key)
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    await typeChunk(lines[i]);
    if (i < lines.length - 1) await keyboardPress("enter");
  }
  // Never echo the typed text — it may be a password or token.
  return `Typed: ${text.length} chars`;
}

const KEY_CODES: Record<string, number> = {
  enter: 36, return: 36, tab: 48, escape: 53, esc: 53, space: 49,
  delete: 51, backspace: 51, forwarddelete: 117,
  arrowup: 126, arrowdown: 125, arrowleft: 123, arrowright: 124,
  up: 126, down: 125, left: 123, right: 124,
  home: 115, end: 119, pageup: 116, pagedown: 121,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97,
  f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};

export async function keyboardPress(key: string): Promise<string> {
  await ensureAccessibility();
  const parts = key.toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return "Unknown key";
  const modifiers: string[] = [];
  const mainKey = parts[parts.length - 1];

  for (const p of parts.slice(0, -1)) {
    if (p === "ctrl" || p === "control") modifiers.push("control down");
    else if (p === "shift") modifiers.push("shift down");
    else if (p === "alt" || p === "option") modifiers.push("option down");
    else if (p === "cmd" || p === "meta" || p === "command" || p === "super") modifiers.push("command down");
  }
  const modifierStr = modifiers.length ? ` using {${modifiers.join(", ")}}` : "";

  if (KEY_CODES[mainKey] !== undefined) {
    // Constant script: key code is a number from our table, modifiers from a fixed set
    await osascript(`tell application "System Events" to key code ${KEY_CODES[mainKey]}${modifierStr}`);
  } else if ([...mainKey].length === 1) {
    // Single character via argv — never interpolated
    await osascript(`on run argv
  tell application "System Events" to keystroke (item 1 of argv)${modifierStr}
end run`, [mainKey]);
  } else {
    return `Unknown key: ${mainKey}`;
  }
  return `Pressed: ${key}`;
}

// ── Screenshot permission dialog ──────────────────────────────────
export function screenshotAllowedByConfig(): boolean {
  return config.allowScreenshot || process.env.ROVER_ALLOW_SCREENSHOT === "true";
}

export async function requestScreenshotPermission(fullScreen: boolean): Promise<void> {
  if (screenshotAllowedByConfig()) return;
  const target = fullScreen ? "your entire screen" : "your browser window";
  const script = `on run argv
  display dialog ("Rover MCP wants to capture " & (item 1 of argv) & ".\\n\\nTo skip this prompt, set ROVER_ALLOW_SCREENSHOT=true in your MCP config.") buttons {"Deny", "Allow"} default button "Allow" with title "Screenshot Permission" with icon note
end run`;
  const stdout = await osascript(script, [target], 120_000).catch(() => "button returned:Deny");
  if (!stdout.includes("Allow")) {
    throw new Error("Screenshot denied by user. Set ROVER_ALLOW_SCREENSHOT=true in config to skip this prompt.");
  }
}

// ── Screenshot (macOS screencapture) ──────────────────────────────
const TMP_DIR = join(homedir(), ".rover-mcp", "tmp");
async function tmpPath(name: string): Promise<string> {
  await mkdir(TMP_DIR, { recursive: true, mode: 0o700 }).catch(() => {});
  return join(TMP_DIR, name);
}

export interface ScreenshotResult {
  path: string;
  base64: string;
  mimeType: "image/jpeg" | "image/png";
  imageWidth: number;
  imageHeight: number;
  // Captured area in screen POINTS (the coordinate space of os_click)
  region: { x: number; y: number; w: number; h: number };
  // image pixels per screen point along each axis (Retina capture + resize)
  scaleX: number;
  scaleY: number;
  // Human-readable note for the agent
  note: string;
}

async function imageSize(path: string): Promise<{ w: number; h: number }> {
  const { stdout } = await execFileAsync("/usr/bin/sips", ["-g", "pixelWidth", "-g", "pixelHeight", path], { timeout: 10_000 });
  const w = Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1] ?? 0);
  const h = Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1] ?? 0);
  return { w, h };
}

// Capture a region (points) to a PNG file. Exported for vision-loop.
export async function captureToFile(
  outPath: string,
  region?: { x: number; y: number; w: number; h: number },
): Promise<void> {
  const args = ["-x"];
  if (region) {
    const { x, y, w, h } = region;
    for (const [k, v] of Object.entries({ x, y, w, h })) assertFiniteInt(v, k);
    args.push(`-R${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`);
  }
  args.push(outPath);
  await execFileAsync("/usr/sbin/screencapture", args, { timeout: 20_000 });
}

export async function takeScreenshot(
  region?: { x: number; y: number; w: number; h: number },
  fullScreen = false,
  opts: { maxWidth?: number; format?: "jpeg" | "png" } = {},
): Promise<ScreenshotResult> {
  await requestScreenshotPermission(fullScreen);
  const pre = await osPreflight();
  if (pre.screenRecording === false) {
    throw new Error(`Screen Recording permission missing — screenshot would be blank.\n${pre.hints.filter((h) => /Screen Recording/.test(h)).join("\n")}`);
  }

  const stamp = Date.now();
  const rawPath = await tmpPath(`rover-shot-${stamp}.png`);
  let captured: { x: number; y: number; w: number; h: number };

  if (region) {
    captured = region;
    await captureToFile(rawPath, region);
  } else if (fullScreen) {
    const s = await getScreenSize();
    captured = { x: 0, y: 0, w: s.width, h: s.height };
    await captureToFile(rawPath);
  } else {
    // Default: only the browser window — avoids exposing terminals / keys on screen
    try {
      const b = await getBrowserWindowBounds();
      if (b.appName === "unknown") throw new Error("no browser window");
      captured = { x: b.x, y: b.y, w: b.width, h: b.height };
      await captureToFile(rawPath, captured);
    } catch {
      const s = await getScreenSize();
      captured = { x: 0, y: 0, w: s.width, h: s.height };
      await captureToFile(rawPath);
    }
  }

  const format = opts.format ?? "jpeg";
  const maxWidth = opts.maxWidth ?? 1280;
  const outPath = rawPath.replace(/\.png$/, format === "jpeg" ? "-sm.jpg" : "-sm.png");
  // Downscale only — sips -Z would also UPscale small captures
  const raw = await imageSize(rawPath).catch(() => ({ w: 0, h: 0 }));
  const sipsArgs: string[] = [];
  if (Math.max(raw.w, raw.h) > maxWidth) sipsArgs.push("-Z", String(maxWidth));
  if (format === "jpeg") sipsArgs.push("-s", "format", "jpeg", "-s", "formatOptions", "70");
  sipsArgs.push(rawPath, "--out", outPath);
  let finalPath = outPath;
  try {
    await execFileAsync("/usr/bin/sips", sipsArgs, { timeout: 20_000 });
  } catch {
    finalPath = rawPath; // keep the raw capture
  }

  const { w: imageWidth, h: imageHeight } = await imageSize(finalPath).catch(() => ({ w: 0, h: 0 }));
  const data = await readFile(finalPath);
  if (finalPath !== rawPath) unlink(rawPath).catch(() => {});

  const scaleX = imageWidth && captured.w ? imageWidth / captured.w : 1;
  const scaleY = imageHeight && captured.h ? imageHeight / captured.h : scaleX;
  const note =
    `Image ${imageWidth}x${imageHeight}px covers screen region x=${captured.x} y=${captured.y} w=${captured.w} h=${captured.h} (points). ` +
    `scale: ${scaleX.toFixed(3)} — os_click x = ${captured.x} + image_x / ${scaleX.toFixed(3)}, y = ${captured.y} + image_y / ${scaleY.toFixed(3)}.`;

  return {
    path: finalPath,
    base64: data.toString("base64"),
    mimeType: format === "jpeg" && finalPath !== rawPath ? "image/jpeg" : "image/png",
    imageWidth, imageHeight,
    region: captured,
    scaleX, scaleY,
    note,
  };
}

// ── Get mouse position ────────────────────────────────────────────
export async function getMousePosition(): Promise<{ x: number; y: number }> {
  if (useCliclick) {
    const { stdout } = await execFileAsync(cliclickPath, ["p"], { timeout: 5000 });
    const match = stdout.match(/(-?\d+),(-?\d+)/);
    if (match) return { x: parseInt(match[1]), y: parseInt(match[2]) };
  }
  const out = await py(`
import Quartz
loc = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
print(f'{int(loc.x)},{int(loc.y)}')
`, [], { timeoutMs: 8000 });
  const [x, y] = out.trim().split(",").map(Number);
  return { x, y };
}

// ── Kill switch — mouse-interrupt + Escape key ───────────────────
// One long-lived python helper prints "<esc> <x> <y>" lines every ~250 ms.
// Node reads the stream — no per-tick process spawns.

let killSwitchActive = false;
let killSwitchProc: ReturnType<typeof spawn> | null = null;
let killSwitchFallbackTimer: ReturnType<typeof setInterval> | null = null;
let lastKnownMousePos: { x: number; y: number } | null = null;
let lastMLMoveTime = 0;

export const USER_INTERRUPT_MSG = "USER INTERRUPTED — Escape pressed or mouse moved during an OS action. Stop all OS actions and ask the user what to do. Call os_kill_switch with action: \"stop\" to reset.";
const KILL_SWITCH_MSG = "USER TOOK CONTROL — The user moved their mouse or pressed Escape. Stop all OS actions immediately. Tell the user: 'You took back control. What would you like me to do?' Call os_kill_switch with action: \"stop\" to reset.";

// Call this before any os_move/os_click — gives a 2s window where mouse movement is "ours"
export function markMouseMoveByUs(): void { lastMLMoveTime = Date.now(); }

const KILL_SWITCH_SCRIPT = `
import Quartz, time, sys, os
while True:
    if os.getppid() == 1:
        sys.exit(0)
    esc = Quartz.CGEventSourceKeyState(Quartz.kCGEventSourceStateHIDSystemState, 53)
    loc = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
    sys.stdout.write(f"{1 if esc else 0} {int(loc.x)} {int(loc.y)}\\n")
    sys.stdout.flush()
    time.sleep(0.25)
`;

function handleKillSample(esc: boolean, pos: { x: number; y: number } | null): void {
  if (esc) {
    killSwitchActive = true;
    stopKillSwitch();
    notify("You pressed Escape. OS control stopped.", "Control returned to you");
    return;
  }
  if (pos && lastKnownMousePos) {
    const sinceOurs = Date.now() - lastMLMoveTime;
    if (sinceOurs >= 2000) {
      const dx = Math.abs(pos.x - lastKnownMousePos.x);
      const dy = Math.abs(pos.y - lastKnownMousePos.y);
      if (dx > 30 || dy > 30) {
        killSwitchActive = true;
        stopKillSwitch();
        notify("Mouse movement detected. OS control stopped.", "Control returned to you");
        return;
      }
    }
  }
  if (pos) lastKnownMousePos = pos;
}

export function startKillSwitch(): void {
  if (killSwitchProc || killSwitchFallbackTimer) return;
  killSwitchActive = false;
  lastKnownMousePos = null;
  notify("Move your mouse or press Escape to take back control.", "OS control active");

  void (async () => {
    const pyPath = await resolvePython();
    if (killSwitchProc || killSwitchFallbackTimer) return; // started concurrently
    if (pyPath) {
      const child = spawn(pyPath, ["-c", KILL_SWITCH_SCRIPT], { stdio: ["ignore", "pipe", "ignore"] });
      killSwitchProc = child;
      let buf = "";
      child.stdout?.on("data", (d) => {
        buf += d.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const [esc, x, y] = line.trim().split(" ").map(Number);
          if (Number.isNaN(esc)) continue;
          handleKillSample(esc === 1, Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null);
        }
      });
      child.on("exit", () => { if (killSwitchProc === child) killSwitchProc = null; });
      child.on("error", () => { if (killSwitchProc === child) killSwitchProc = null; });
    } else {
      // No pyobjc: poll mouse position via cliclick at a gentle rate (no Escape detection)
      killSwitchFallbackTimer = setInterval(async () => {
        const pos = await getMousePosition().catch(() => null);
        handleKillSample(false, pos);
      }, 800);
    }
  })();
}

export function stopKillSwitch(): void {
  if (killSwitchProc) { try { killSwitchProc.kill(); } catch {} killSwitchProc = null; }
  if (killSwitchFallbackTimer) { clearInterval(killSwitchFallbackTimer); killSwitchFallbackTimer = null; }
  lastKnownMousePos = null;
}

export function isKillSwitchActive(): boolean { return killSwitchActive; }
export function resetKillSwitch(): void { killSwitchActive = false; }
export function triggerKillSwitch(): void { killSwitchActive = true; stopKillSwitch(); }
export function isKillSwitchRunning(): boolean { return killSwitchProc !== null || killSwitchFallbackTimer !== null; }

export async function ensureKillSwitch(): Promise<void> {
  if (killSwitchActive) throw new Error(KILL_SWITCH_MSG);
  if (!isKillSwitchRunning()) startKillSwitch();
}

// Throws if the user has taken control. Use at the top of every OS-level tool.
export function guardKillSwitch(): void {
  if (killSwitchActive) throw new Error(KILL_SWITCH_MSG);
}

// ── Browser window bounds ─────────────────────────────────────────
export interface WindowBounds {
  x: number; y: number;
  width: number; height: number;
  appName: string;
  isFullscreen: boolean;
}

const BROWSER_NAMES = ["Brave Browser", "Google Chrome", "Safari", "Firefox", "Microsoft Edge", "Arc", "Chromium"];

// Preferred: Quartz window list (no AppleScript dictionary quirks, works for every app).
// The list is front-to-back, so the first window per owner is that app's frontmost.
const WINDOW_BOUNDS_SCRIPT = `
import Quartz, json, sys
names = sys.argv[1:]
wl = Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly | Quartz.kCGWindowListExcludeDesktopElements, Quartz.kCGNullWindowID) or []
best = None
for w in wl:
    if w.get('kCGWindowLayer', 0) != 0:
        continue
    owner = w.get('kCGWindowOwnerName', '')
    if owner not in names:
        continue
    b = w.get('kCGWindowBounds') or {}
    if b.get('Width', 0) < 200 or b.get('Height', 0) < 150:
        continue
    rank = names.index(owner)
    if best is None or rank < best[0]:
        best = (rank, owner, b)
if best:
    _, owner, b = best
    d = Quartz.CGDisplayBounds(Quartz.CGMainDisplayID())
    fs = int(b['X']) == int(d.origin.x) and int(b['Y']) == int(d.origin.y) and int(b['Width']) == int(d.size.width) and int(b['Height']) == int(d.size.height)
    print(json.dumps({'app': owner, 'x': int(b['X']), 'y': int(b['Y']), 'w': int(b['Width']), 'h': int(b['Height']), 'fs': fs}))
else:
    print('{}')
`;

// Fallback: System Events position/size (needs Accessibility; no "fullscreen" property exists)
const SYSTEM_EVENTS_BOUNDS_SCRIPT = `on run argv
  tell application "System Events"
    if not (exists process (item 1 of argv)) then return ""
    tell process (item 1 of argv)
      if (count of windows) is 0 then return ""
      set p to position of front window
      set s to size of front window
      return ((item 1 of p) as text) & "," & ((item 2 of p) as text) & "," & ((item 1 of s) as text) & "," & ((item 2 of s) as text)
    end tell
  end tell
end run`;

export async function getBrowserWindowBounds(): Promise<WindowBounds> {
  const pre = await osPreflight();
  if (pre.pyobjc) {
    try {
      const out = await py(WINDOW_BOUNDS_SCRIPT, BROWSER_NAMES, { timeoutMs: 8000 });
      const j = JSON.parse(out.trim() || "{}");
      if (j && j.w > 0 && j.h > 0) {
        return { x: j.x, y: j.y, width: j.w, height: j.h, appName: j.app, isFullscreen: !!j.fs };
      }
    } catch {}
  }
  for (const browser of BROWSER_NAMES) {
    try {
      const out = await osascript(SYSTEM_EVENTS_BOUNDS_SCRIPT, [browser], 8000);
      const parts = out.trim().split(",").map(Number);
      if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
        const screen = await getScreenSize();
        const isFullscreen = parts[0] === 0 && parts[1] === 0 && parts[2] === screen.width && parts[3] === screen.height;
        return { x: parts[0], y: parts[1], width: parts[2], height: parts[3], appName: browser, isFullscreen };
      }
    } catch {}
  }
  const screen = await getScreenSize();
  return { x: 0, y: 0, width: screen.width, height: screen.height, appName: "unknown", isFullscreen: false };
}

// ── Fullscreen control ────────────────────────────────────────────
const IS_RUNNING_SCRIPT = `on run argv
  tell application "System Events" to return (exists process (item 1 of argv))
end run`;

export async function setBrowserFullscreen(enable: boolean): Promise<string> {
  for (const browser of BROWSER_NAMES) {
    try {
      const running = await osascript(IS_RUNNING_SCRIPT, [browser], 8000);
      if (running.trim() !== "true") continue;
      const script = enable
        ? `on run argv
  tell application (item 1 of argv) to activate
  delay 0.3
  tell application "System Events" to keystroke "f" using {control down, command down}
end run`
        : `on run argv
  tell application (item 1 of argv) to activate
  delay 0.3
  tell application "System Events" to key code 53
end run`;
      await osascript(script, [browser], 10_000).catch(() => {});
      await sleep(800); // wait for animation
      return `${enable ? "Entered" : "Exited"} fullscreen in ${browser}`;
    } catch {}
  }
  return "No browser found to fullscreen";
}

// ── Coordinate conversion ─────────────────────────────────────────
export async function browserNormToScreen(xNorm: number, yNorm: number): Promise<{ x: number; y: number }> {
  const bounds = await getBrowserWindowBounds();
  return {
    x: Math.round(bounds.x + xNorm * bounds.width),
    y: Math.round(bounds.y + yNorm * bounds.height),
  };
}

export async function screenToBrowserNorm(x: number, y: number): Promise<{ xNorm: number; yNorm: number; inBrowser: boolean }> {
  const bounds = await getBrowserWindowBounds();
  const xNorm = (x - bounds.x) / bounds.width;
  const yNorm = (y - bounds.y) / bounds.height;
  return {
    xNorm: Math.max(0, Math.min(1, xNorm)),
    yNorm: Math.max(0, Math.min(1, yNorm)),
    inBrowser: bounds.appName !== "unknown" && xNorm >= 0 && xNorm <= 1 && yNorm >= 0 && yNorm <= 1,
  };
}

// ── Clipboard ─────────────────────────────────────────────────────
export async function clipboardRead(): Promise<string> {
  const platform = process.platform;
  if (platform === "darwin") {
    const { stdout } = await execFileAsync("/usr/bin/pbpaste", [], { timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  } else if (platform === "linux") {
    const r1 = await runArgv("xclip", ["-selection", "clipboard", "-o"], { timeoutMs: 10_000 });
    if (r1.code === 0) return r1.stdout;
    const r2 = await runArgv("xsel", ["--clipboard", "--output"], { timeoutMs: 10_000 });
    return r2.code === 0 ? r2.stdout : "";
  } else {
    const r = await runArgv("powershell", ["-NoProfile", "-Command", "Get-Clipboard"], { timeoutMs: 10_000 });
    return r.stdout.trim();
  }
}

export async function clipboardWrite(text: string): Promise<void> {
  const platform = process.platform;
  if (platform === "darwin") {
    const r = await runArgv("/usr/bin/pbcopy", [], { stdin: text, timeoutMs: 10_000 });
    if (r.code !== 0) throw new Error(`pbcopy failed: ${r.stderr.trim()}`);
  } else if (platform === "linux") {
    const r1 = await runArgv("xclip", ["-selection", "clipboard"], { stdin: text, timeoutMs: 10_000 });
    if (r1.code === 0) return;
    const r2 = await runArgv("xsel", ["--clipboard", "--input"], { stdin: text, timeoutMs: 10_000 });
    if (r2.code !== 0) throw new Error("clipboard write failed: install xclip or xsel");
  } else {
    const r = await runArgv("powershell", ["-NoProfile", "-Command", "Set-Clipboard -Value ([Console]::In.ReadToEnd())"], { stdin: text, timeoutMs: 10_000 });
    if (r.code !== 0) throw new Error(`Set-Clipboard failed: ${r.stderr.trim()}`);
  }
}

// ── Get frontmost app / window info ───────────────────────────────
const FRONTMOST_SCRIPT = `tell application "System Events"
  set fp to first application process whose frontmost is true
  set frontApp to name of fp
  set bid to ""
  try
    set bid to bundle identifier of fp
  end try
  set frontTitle to ""
  try
    set frontTitle to name of front window of fp
  end try
  return frontApp & "|" & frontTitle & "|" & bid
end tell`;

export async function getFrontmostApp(): Promise<{ name: string; title: string; bundleId: string }> {
  const stdout = await osascript(FRONTMOST_SCRIPT);
  const [name, title, bundleId] = stdout.trim().split("|");
  return { name, title: title || "", bundleId: bundleId || "" };
}

export async function activateApp(name: string): Promise<string> {
  await osascript(`on run argv
  tell application (item 1 of argv) to activate
end run`, [name]);
  return `Activated: ${name}`;
}
