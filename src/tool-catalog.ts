// Short discovery descriptions; the original contracts remain available through
// rover_help tool=<name> and ROVER_TOOL_DETAIL=full. Never truncate prose blindly:
// operational restrictions must survive in the discovery surface.
import { z } from "zod";

export const COMPACT_DESCRIPTIONS: Record<string, string> = {
  captcha_solve: "Paid 2captcha solve/injection; needs CAPTCHA_API_KEY and user opt-in. Supports reCAPTCHA/hCaptcha/Turnstile. For Press&Hold or Cloudflare browser challenges, ask the user.",
  clipboard: "Read/write the system clipboard. Paste long text with write then rover_keyboard Meta+v.",
  flow: "Legacy flow recorder/replayer. Prefer rover_script for new routines. record_start/record_stop/save/replay/list/delete.",
  ml: "Local OS click-position memory for native apps; use rover_click for web. setup/learn/click/stats/reset/sync. Cloud sync is opt-in.",
  os_activate_app: "Bring a macOS app to the front before OS input. Browser CDP tools work in the background.",
  os_browser_bounds: "Browser window screen coordinates and dimensions, for OS clicks or region captures.",
  os_click: "Click with the real mouse; takes over the cursor. Native apps or last resort after browser tools fail. Use observed screenshot/OCR/AX coordinates; never guess.",
  os_frontmost_app: "Return the focused app, window title and bundle id. Check before OS keyboard input.",
  os_fullscreen: "Enter/exit macOS browser fullscreen for demos or recordings.",
  os_key: "OS shortcut in the frontmost app (Cmd/Ctrl/Alt/Shift). For web pages use rover_keyboard.",
  os_kill_switch: "OS input guard: start/check/stop. User mouse movement or Escape blocks OS input while active.",
  os_mouse_position: "Return the real mouse cursor's screen coordinates.",
  os_move: "Move the real cursor without clicking. For web hover use rover_hover.",
  os_screenshot: "Return a screenshot image. browser=true: active tab via CDP, background-safe; default: OS browser window. Prefer text tools unless visual evidence is needed.",
  os_type: "Type into the focused control with the real keyboard; text is not echoed. Native apps or proven CDP failure only. Focus the field first.",
  rover_alert: "Check/accept/dismiss the active tab's JS dialog; text answers a prompt. Pending dialogs freeze other page actions. Returns page state.",
  rover_auto: "Last resort for native apps without text/AX controls: paid Claude Vision → real mouse loop. Never for web pages. Requires ANTHROPIC_API_KEY, not OAuth. Pro.",
  rover_ax_click: "Click a native macOS control by accessibility label with the real mouse. Local; for web use rover_click.",
  rover_ax_find: "List native macOS accessibility controls with labels, roles and screen coordinates. Local, read-only; for web use rover_scan.",
  rover_batch: "Legacy rover_script alias: sequential {kind:…} actions, stops on failure. Prefer rover_script. Pro.",
  rover_click: "Click by id, unique query or CSS. Optional expect waits for text/selector/url after one click; timeout means inspect before retrying. Ambiguous matches fail. Returns target/state; visual input only if CDP is ignored.",
  rover_click_text: "Local screen OCR → real mouse click for native apps/system dialogs. No readback. For web use rover_click; icons use rover_ax_click. Pro.",
  rover_click_visual: "Web element → real mouse click; brings browser forward. Only for ignored CDP input or demos. Target by scan id/query, then verify with rover_page. Pro.",
  rover_console: "Get/clear captured console logs across tabs, tagged by tab. rover_page already includes the last 3 errors.",
  rover_cookie_accept: "Accept the active page's cookie banner across frames. If no match, inspect rover_scan and click by id.",
  rover_cookies: "Get/set/delete cookies. Default get scopes to active URL; httpOnly values masked unless reveal=true (never echo). all=true includes profile-wide cookies; delete without name requires all=true and wipes all logins.",
  rover_download: "Wait for or list page downloads; returns URL, filename and saved path. Start wait before/immediately after clicking a download.",
  rover_drag_drop: "Drag source element to target by CSS/text query; returns page state. For files use rover_upload.",
  rover_eval: "Run JS in the active main frame; return bounded JSON/text (maxChars, default 4000). Prefer scoped read/extract over full HTML. debug=true exposes JS errors. Do not replay side effects for truncated output.",
  rover_extract: "Extract table (TSV), list, links, headings or prices; selector scopes the container. Other/omitted query returns structured page text.",
  rover_fill_form: "Fill multiple fields by audited labels/semantic keys; supports dropdowns, rich editors, dates, checks, radios and files. Check every ✓/✗ readback. {{ALIAS}} secrets masked. submit=true only submits after all fields verify.",
  rover_find: "Preview text-query matches with ids, roles, frames and visibility. Read-only; use after ambiguous/not-found errors, then act by id.",
  rover_find_text: "Local macOS OCR: query's best match + screen text coordinates. Read-only; for web use rover_find/rover_scan.",
  rover_fingerprint_spoof: "Do NOT use on real accounts. Default explains why spoofing is off; force=true applies legacy patches for throwaway tests only. Prefer human timing. Pro.",
  rover_form_audit: "List visible fields across frames: ids, labels, types, required/value/validation state (passwords masked). Use before filling unknown forms.",
  rover_help: "On-demand manual: topic=start/forms/dropdowns/scripts/waits/tabs/login/stealth/errors/jev/tokens, or tool=<name> for its full contract and parameters.",
  rover_highlight: "Outline a web element by id/CSS for 3 seconds; debugging/demo only, no click.",
  rover_hover: "Hover by id/query/CSS to reveal menus or tooltips. Returns target; use scan mode=changes to see new controls.",
  rover_hybrid: "Try CDP domQuery click, then paid Claude Vision/real mouse loop on failure or missing query. Last resort; prefer browser tools. Requires ANTHROPIC_API_KEY, not OAuth. Pro.",
  rover_iframe: "List iframes or scan one by 0-based index. Returns numbered ids; passwords masked. Full rover_scan already includes frames.",
  rover_keyboard: "Press key/shortcut in the active tab via CDP; returns page state. Supports Enter/Escape/Tab/arrows, Control+a, Meta+v. Use rover_type for text.",
  rover_license: "Revalidate license and show tier plus gated Pro tools.",
  rover_metrics: "scope=browser: page performance (default). scope=tokens: session tool traffic and Codiv usage, no browser needed. Text sizes are characters, not billed tokens.",
  rover_mode: "Show/change input=cdp|os and human=on|off|auto. OS mode brings browser forward and takes over real mouse/keyboard; kill switch stops on user movement. CDP works in background.",
  rover_navigate: "Navigate active tab or back/forward/reload; returns URL/title and dialog/challenge flags. For a new tab use rover_tabs. snapshot=changes becomes full after navigation.",
  rover_network: "Capture requests/WebSocket frames across tabs. start before actions, then get/ws_get; stop/clear/ws_clear. Entries carry tab indices. Pro.",
  rover_page: "Cheap active-tab state: URL/title, readiness, tab, dialog/challenge and recent errors. Start here; scan only when element ids are needed.",
  rover_pdf: "Save active page as PDF; returns path. Default ~/.rover-mcp/page-<timestamp>.pdf. No chrome:/about: pages.",
  rover_playbook: "Known-site recipes: fiverr (gig/inbox/offers/orders), crypto (coingecko/etherscan). Read before multi-step tasks; omit topic for rules/routes.",
  rover_popup: "List/wait/switch_to_popup/switch_to_main/close popup windows. Waiting switches to the new popup; subsequent tools use that active page.",
  rover_press_hold: "Hold a verification control across frames. Try at most ONCE; if challenge persists, stop and ask the user. Normal buttons use rover_click.",
  rover_read: "Visible page text, default main content and 5000 chars. selector scopes one element; scope=all includes navigation/footer. Use rover_decide for bounded semantic checks.",
  rover_reconnect: "Reconnect CDP (launch browser if absent). Reports target changes. Check rover_page before resuming actions.",
  rover_scan: "Accessibility tree across frames with stable interactive [ids]; modal first, passwords masked. filter/scope/maxChars reduce output. After actions use mode=changes; default full, 12000 chars.",
  rover_script: "Run known browser steps in one call; stops on failure/challenge/dialog with resumeFrom. decide steps use OpenJev and capture answers into as.question for if branches. Uncertainty stops. save/list/show/delete/run by name. Syntax: rover_help topic=scripts|jev.",
  rover_scroll: "Scroll page/container, top/bottom or to element. Reports movement; supports virtualized lists. Click already scrolls its target into view.",
  rover_select: "Choose option text/value in native or custom dropdown by id/query/CSS. Opens/searches and verifies shown value; returns ✓/MISMATCH and page state.",
  rover_session: "Save/restore/list/delete/status login sessions (cookies + localStorage, local mode 0600). No cookie values echoed. Defaults to active site; restore then reload, localStorage requires matching origin.",
  rover_set_date: "Set native date/time/month input and verify; id/query/CSS or sole date field. freezeClock overrides page Date until reload. Custom calendars use clicks.",
  rover_smart_wait: "Wait for URL/load/text/selector conditions, mode=all|any, one timeout budget. Default networkidle may never settle on SPAs; prefer explicit text.",
  rover_storage: "Get/set/delete active-origin localStorage/sessionStorage. Get without key lists keys; with key reads value. For login persistence use rover_session.",
  rover_tabs: "List/switch/new/close browser tabs. * marks active; new/switch changes the target of subsequent tools. Use rover_popup for OAuth windows.",
  rover_trace: "Local bitmap → SVG with potrace and Pillow. Output must be in input directory or ~/.rover-mcp. colors creates layers; unrelated to browsing.",
  rover_type: "Fill editable field by id/query/CSS, across frames; verifies readback and page state. Supports {{ALIAS}} secrets (masked), pressEnter for tags. Use rover_fill_form for multiple fields.",
  rover_type_visual: "Real mouse/keyboard web typing, only when CDP input is ignored. Takes over focus; no readback, verify with rover_form_audit. Target id/query.",
  rover_upload: "Attach local file to input/dropzone by id/query/CSS or sole file input; handles chooser and verifies files.length. Prefer over opening Browse manually.",
  rover_wait: "Wait for one CSS/text target to appear/disappear across frames. Returns elapsed time or timeout with state. Never poll rover_page.",
  rover_watch: "Wait minutes for text/container changes in one call. Polls internally (3s default), timeout 120s/default, 600s max. Returns matching/new text and state.",
  totp: "Store TOTP secret or generate 6-digit 2FA code. safe=true waits for a fresh validity window; type promptly. Never returns the seed.",
  vault: "Manage local secrets as {{ALIAS}} placeholders: set/list/check/delete. Values substituted server-side, never echoed. Aliases uppercase; use totp for 2FA seeds.",
};

const TARGET_TOOLS = new Set(["rover_click", "rover_type", "rover_select", "rover_hover", "rover_upload", "rover_set_date", "rover_click_visual", "rover_type_visual", "rover_highlight"]);
const PARAMS: Record<string, Record<string, string>> = {
  rover_scan: {
    filter: "Element filter (default all). clickable includes buttons, links, tabs, options and custom controls.",
    mode: "full (default) or changes since last scan of this tab. Ids remain stable.",
    scope: "all (default) or main (skip header/navigation/footer).",
    maxChars: "Output character cap, default 12000. Truncation is marked; raise cap or filter to recover omitted lines.",
  },
  rover_type: { text: "Text or {{VAULT_ALIAS}} placeholders. Passwords and resolved secrets are masked.", clear: "Replace existing value (default true).", pressEnter: "Press Enter after typing; supports tag/chip inputs." },
  rover_fill_form: { fields: 'Object or JSON string: {"Label":"value"}. Labels/name/semantic keys; checks: "true"/"false", radios: option, files: absolute path, secrets: {{ALIAS}}.', submit: "Submit only if every field verifies (default false).", react: "Use React-compatible native setters." },
};

const contracts = new Map<string, { description: string; shape: Record<string, z.ZodType> }>();

export function describeTool(name: string, description: string, shape: Record<string, z.ZodType>, full: boolean) {
  if (name === "rover_script") description += " OpenJev: decide {questions, selector?, as?, source?, waitFor?, timeoutMs?} captures as.question for if branches. click/type/select support semantic:true. Uncertainty always stops; see rover_help topic=jev. Click expect:{text?,selector?,url?,timeoutMs?} waits for all supplied conditions after one click. Postcondition failure always stops, even if optional. Scan supports scope and maxChars (alias maxLength). Read/scan/eval outputs are returned separately within maxOutputChars (default 6000), final outputs first; errors and action flags stay visible.";
  contracts.set(name, { description, shape });
  if (full) return { description, shape };
  const compact = { ...shape };
  for (const [key, schema] of Object.entries(shape)) {
    let brief = PARAMS[name]?.[key];
    if (key === "snapshot") brief = "Append page snapshot: none (default), changes, or full. Saves a separate scan call.";
    if (key === "snapshotChars") brief = "Appended snapshot cap: 4000 chars for changes, 8000 for full.";
    if (TARGET_TOOLS.has(name) && key === "id") brief = "Element id from latest scan/find/form audit.";
    if (brief) compact[key] = schema.describe(brief);
  }
  return { description: COMPACT_DESCRIPTIONS[name] ?? description, shape: compact };
}

export function getToolHelp(name: string): string {
  const entry = contracts.get(name);
  if (!entry) return `Unknown tool "${name}". Use listTools for available names.`;
  const schema = z.toJSONSchema(z.object(entry.shape), { target: "draft-7" });
  return `${name}\n${entry.description}\n${JSON.stringify(schema)}`;
}
