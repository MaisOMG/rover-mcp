#!/usr/bin/env node
// Real "manual task" scenarios on public automation-practice sites (built for testing — no real accounts touched):
// full forms, dropdowns (native + react-select), date pickers, uploads, alerts/prompts, iframes, hovers, dynamic loading,
// new windows, a full e-commerce checkout, an appointment booking. Every scenario verifies the site's own confirmation.
//   node test/practice.mjs                 all scenarios
//   node test/practice.mjs --only=login,checkout   substring filter on the scenario name
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist", "index.js");
const FIXTURE_DIR = join(ROOT, "test", "fixtures");
const ONLY = (process.argv.find(a => a.startsWith("--only=")) || "").slice(7).split(",").filter(Boolean);

const transport = new StdioClientTransport({ command: process.execPath, args: [DIST], stderr: "pipe", env: { ...process.env, ROVER_HUMAN: process.env.ROVER_HUMAN ?? "0" } });
const client = new Client({ name: "rover-practice", version: "1.0.0" });
await client.connect(transport);
async function call(tool, args = {}, timeout = 60_000) {
  const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout });
  const text = (res.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
  if (res.isError || /^Error:/.test(text)) throw new Error(text.split("\n").slice(0, 2).join(" ").slice(0, 240));
  return text;
}
const results = [];
async function scenario(name, fn) {
  if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
  const t0 = Date.now();
  let calls = 0;
  const c = async (tool, args, timeout) => { calls++; return call(tool, args, timeout); };
  try {
    const detail = await fn(c);
    results.push({ name, ok: true, ms: Date.now() - t0, calls, detail: detail ?? "" });
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, calls, detail: String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 220) });
  }
  console.log(`${results.at(-1).ok ? "PASS" : "FAIL"}  ${name.padEnd(58)} ${String(results.at(-1).ms).padStart(6)}ms ${String(calls).padStart(2)} calls  ${results.at(-1).detail.slice(0, 120)}`);
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const has = (t, re) => (re instanceof RegExp ? re : new RegExp(re.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")).test(t);

// own tab
const opened = await call("rover_tabs", { action: "new", url: "about:blank" });
const myTab = Number(opened.match(/tab \[(\d+)\]/)?.[1] ?? -1);
const closeExtraTabs = async () => {
  const list = await call("rover_tabs", { action: "list" }).catch(() => "");
  const rows = list.split("\n").filter(l => /\[\d+\]/.test(l)).map(l => Number(l.match(/\[(\d+)\]/)[1]));
  for (const idx of rows.filter(i => i > myTab).reverse()) await call("rover_tabs", { action: "close", tabIndex: idx }).catch(() => {});
  await call("rover_tabs", { action: "switch", tabIndex: myTab }).catch(() => {});
};

try {
  const TI = "https://the-internet.herokuapp.com";

  await scenario("the-internet: login form (fill_form submit) → secure area → logout", async (c) => {
    await c("rover_navigate", { url: `${TI}/login` });
    const f = await c("rover_fill_form", { fields: { Username: "tomsmith", Password: "SuperSecretPassword!" }, submit: true });
    assert(/Submitted/.test(f) && !/✗/.test(f), f);
    const t = await c("rover_read", { maxLength: 800 });
    assert(has(t, "You logged into a secure area"), t.slice(0, 200));
    await c("rover_click", { query: "Logout" });
    const t2 = await c("rover_read", { maxLength: 400 });
    assert(has(t2, "logged out"), t2.slice(0, 160));
  });

  await scenario("the-internet: native select without label (rover_select selector)", async (c) => {
    await c("rover_navigate", { url: `${TI}/dropdown` });
    const s = await c("rover_select", { selector: "#dropdown", value: "Option 2" });
    assert(/✓/.test(s), s);
    const v = await c("rover_eval", { code: "document.querySelector('#dropdown').value" });
    assert(/2/.test(v), v);
  });

  await scenario("the-internet: checkboxes via rover_scan ids", async (c) => {
    await c("rover_navigate", { url: `${TI}/checkboxes` });
    const s = await c("rover_scan", { filter: "inputs" });
    const ids = [...s.matchAll(/\[(\d+)\] checkbox/g)].map(m => Number(m[1]));
    assert(ids.length === 2, `expected 2 checkboxes, got ${ids.length}`);
    await c("rover_click", { id: ids[0] });
    const v = await c("rover_eval", { code: "JSON.stringify([...document.querySelectorAll('input[type=checkbox]')].map(c => c.checked))" });
    assert(/\[true,true\]/.test(v), v);
  });

  await scenario("the-internet: file upload (hidden-label input) → File Uploaded!", async (c) => {
    await c("rover_navigate", { url: `${TI}/upload` });
    const u = await c("rover_upload", { selector: "#file-upload", filePath: join(FIXTURE_DIR, "testform.html") });
    assert(/✓ 1 file/.test(u), u);
    await c("rover_click", { query: "Upload" });
    const t = await c("rover_read", { maxLength: 400 });
    assert(has(t, "File Uploaded!"), t.slice(0, 160));
  });

  await scenario("the-internet: JS alert + prompt (dialog flags, rover_alert with text)", async (c) => {
    await c("rover_navigate", { url: `${TI}/javascript_alerts` });
    const a = await c("rover_click", { query: "Click for JS Alert" });
    assert(/DIALOG pending/.test(a), a);
    await c("rover_alert", { action: "accept" });
    let r = await c("rover_eval", { code: "document.querySelector('#result').textContent" });
    assert(has(r, "successfully clicked an alert"), r);
    const p = await c("rover_click", { query: "Click for JS Prompt" });
    assert(/DIALOG pending/.test(p), p);
    await c("rover_alert", { action: "accept", text: "hello rover" });
    r = await c("rover_eval", { code: "document.querySelector('#result').textContent" });
    assert(has(r, "You entered: hello rover"), r);
  });

  await scenario("the-internet: dynamic loading → rover_wait for late text", async (c) => {
    await c("rover_navigate", { url: `${TI}/dynamic_loading/1` });
    await c("rover_click", { query: "Start" });
    const w = await c("rover_wait", { query: "Hello World!", timeout: 15000 });
    assert(/visible/.test(w), w);
  });

  await scenario("the-internet: hover reveals caption", async (c) => {
    await c("rover_navigate", { url: `${TI}/hovers` });
    await c("rover_hover", { selector: ".figure:nth-of-type(1) img" });
    const v = await c("rover_eval", { code: "getComputedStyle(document.querySelector('.figure:nth-of-type(1) .figcaption')).display" });
    assert(/block/.test(v), `caption not shown: ${v}`);
  });

  await scenario("the-internet: new window (target=_blank) → NEW TAB → close → back", async (c) => {
    await c("rover_navigate", { url: `${TI}/windows` });
    const k = await c("rover_click", { query: "Click Here" });
    assert(/NEW TAB/.test(k), k);
    const t = await c("rover_read", { maxLength: 200 });
    assert(has(t, "New Window"), t);
    await c("rover_tabs", { action: "close" });
    const p = await c("rover_page");
    assert(/\/windows/.test(p), p.split("\n")[0]);
  });

  await scenario("the-internet: table extraction", async (c) => {
    await c("rover_navigate", { url: `${TI}/tables` });
    const t = await c("rover_extract", { query: "table" });
    assert(has(t, "Last Name") && has(t, "Smith"), t.slice(0, 200));
  });

  await scenario("the-internet: infinite scroll loads more paragraphs (rover_scroll + watch)", async (c) => {
    await c("rover_navigate", { url: `${TI}/infinite_scroll` });
    const before = Number(await c("rover_eval", { code: "document.querySelectorAll('.jscroll-added').length" }));
    await c("rover_scroll", { direction: "down", amount: 3000 });
    await c("rover_scroll", { direction: "down", amount: 3000 });
    const w = await c("rover_watch", { changes: true, intervalMs: 500, timeoutMs: 8000 }).catch(e => String(e.message));
    const after = Number(await c("rover_eval", { code: "document.querySelectorAll('.jscroll-added').length" }));
    assert(after > before, `no new paragraphs (${before} → ${after}); watch said: ${w.slice(0, 100)}`);
    return `${before} → ${after} paragraphs`;
  });

  await scenario("the-internet: nested frames are inlined by rover_scan / read", async (c) => {
    await c("rover_navigate", { url: `${TI}/nested_frames` });
    const s = await c("rover_scan", { maxChars: 6000 });
    assert(/iframe|--- frame/.test(s), `no frame markers in scan: ${s.slice(0, 200)}`);
    const texts = ["LEFT", "MIDDLE", "RIGHT", "BOTTOM"].filter(t => new RegExp(`\\b${t}\\b`).test(s));
    assert(texts.length >= 3, `frame texts missing from scan: found ${texts.join(",")}`);
    const i = await c("rover_iframe");
    assert(/BOTTOM|MIDDLE/.test(i), `rover_iframe listing: ${i.slice(0, 200)}`);
    return `${texts.length}/4 frame texts`;
  });

  await scenario("the-internet: key presses (rover_keyboard)", async (c) => {
    await c("rover_navigate", { url: `${TI}/key_presses` });
    await c("rover_click", { selector: "#target" });
    await c("rover_keyboard", { key: "Tab" });
    const r = await c("rover_eval", { code: "document.querySelector('#result').textContent" });
    assert(has(r, "You entered: TAB"), r);
  });

  await scenario("the-internet: add/remove elements (duplicate 'Delete' buttons by id)", async (c) => {
    await c("rover_navigate", { url: `${TI}/add_remove_elements/` });
    await c("rover_click", { query: "Add Element" });
    await c("rover_click", { query: "Add Element" });
    const f = await c("rover_find", { query: "Delete", role: "button" });
    const ids = [...f.matchAll(/^\[(\d+)\] button "Delete"/gm)].map(m => Number(m[1]));
    assert(ids.length === 2, `expected 2 Delete buttons, got ${ids.length}: ${f.slice(0, 200)}`);
    await c("rover_click", { id: ids[1] });
    const n = await c("rover_eval", { code: "document.querySelectorAll('.added-manually').length" });
    assert(/^1$/.test(n.trim()), `after delete: ${n}`);
  });

  await scenario("saucedemo: login → add to cart → checkout form → order confirmed (rover_script)", async (c) => {
    const steps = [
      { do: "navigate", url: "https://www.saucedemo.com/" },
      { do: "fill", fields: { Username: "standard_user", Password: "secret_sauce" } },
      { do: "click", query: "Login" },
      { do: "wait", text: "Products", timeout: 15000 },
      { do: "click", selector: "#add-to-cart-sauce-labs-backpack" },
      { do: "click", selector: ".shopping_cart_link" },
      { do: "wait", text: "Your Cart", timeout: 10000 },
      { do: "click", query: "Checkout" },
      { do: "fill", fields: { "First Name": "Ada", "Last Name": "Lovelace", "Zip/Postal Code": "75001" } },
      { do: "click", query: "Continue" },
      { do: "wait", text: "Payment Information", timeout: 10000 },
      { do: "click", query: "Finish" },
      { do: "wait", text: "Thank you for your order", timeout: 10000 },
    ];
    const t = await c("rover_script", { steps, delayMin: 100, delayMax: 250 }, 180_000);
    assert(/✓ completed: 13\/13/.test(t), t.split("\n").slice(0, 16).join(" | "));
    return t.split("\n")[0];
  });

  await scenario("selenium.dev web-form: every input type via fill_form → Received!", async (c) => {
    await c("rover_navigate", { url: "https://www.selenium.dev/selenium/web/web-form.html" });
    const f = await c("rover_fill_form", { fields: { "Text input": "rover", "Password": "s3cret", "Textarea": "multi\nline", "Dropdown (select)": "Two", "Dropdown (datalist)": "Seattle", "Default checkbox": "true", "Default radio": "true", "Date picker": "2025-03-15", "Example range": "7" } });
    const bad = f.split("\n").filter(l => /✗/.test(l));
    assert(bad.length <= 1, `failed lines:\n${bad.join("\n")}`);
    await c("rover_click", { query: "Submit" });
    const t = await c("rover_read", { maxLength: 300 });
    assert(has(t, "Received!") || has(t, "Form submitted"), t.slice(0, 160));
    return bad.length ? `1 tolerated: ${bad[0].slice(0, 80)}` : "all fields ok";
  });

  await scenario("formy: full form (radio/checkbox/select/datepicker/autocomplete) → success banner", async (c) => {
    await c("rover_navigate", { url: "https://formy-project.herokuapp.com/form" });
    const f = await c("rover_fill_form", { fields: { "First name": "Ada", "Last name": "Lovelace", "Job title": "Engineer", "Date": "03/15/2025" } });
    assert(!/NOT FOUND/.test(f), f);
    await c("rover_click", { selector: "#radio-button-2" });
    await c("rover_click", { selector: "#checkbox-1" });
    const s = await c("rover_select", { selector: "#select-menu", value: "2-4" });
    assert(/✓/.test(s), s);
    await c("rover_click", { query: "Submit" });
    const w = await c("rover_wait", { query: "The form was successfully submitted", timeout: 10000 }).catch(e => String(e.message));
    const t = await c("rover_read", { maxLength: 400, scope: "all" });
    assert(/visible/.test(w) || has(t, "successfully submitted"), `${w.slice(0, 100)} | ${t.slice(0, 200)}`);
  });

  await scenario("demoqa practice form: react-select state/city + datepicker + radio + checkbox + upload → Thanks modal", async (c) => {
    await c("rover_navigate", { url: "https://demoqa.com/automation-practice-form" });
    await c("rover_eval", { code: "document.querySelectorAll('footer, #fixedban, iframe[id^=google_ads], ins').forEach(e => e.remove()); 'ads removed'" });
    const f = await c("rover_fill_form", { fields: { "First Name": "Ada", "Last Name": "Lovelace", "name@example.com": "ada@example.org", "Mobile Number": "0612345678", "Current Address": "1 rue de Paris" } });
    assert(!/✗/.test(f), f);
    await c("rover_click", { query: "Female" });
    await c("rover_click", { query: "Reading" });
    const u = await c("rover_upload", { selector: "#uploadPicture", filePath: join(FIXTURE_DIR, "testform.html") });
    assert(/✓ 1 file/.test(u), u);
    const st = await c("rover_select", { query: "Select State", value: "NCR" });
    assert(/✓/.test(st), st);
    const ci = await c("rover_select", { query: "Select City", value: "Delhi" });
    assert(/✓/.test(ci), ci);
    await c("rover_click", { selector: "#submit" });
    const w = await c("rover_wait", { query: "Thanks for submitting the form", timeout: 8000 });
    assert(/visible/.test(w), w);
    const p = await c("rover_page");
    assert(/MODAL OPEN/.test(p), p.split("\n").slice(0, 3).join(" | "));
    const t = await c("rover_read", { maxLength: 800 });
    assert(has(t, "Ada Lovelace") && has(t, "NCR Delhi"), t.slice(0, 300));
  });

  await scenario("demoqa select menu: react-select single + old select + multi", async (c) => {
    await c("rover_navigate", { url: "https://demoqa.com/select-menu" });
    await c("rover_eval", { code: "document.querySelectorAll('footer, #fixedban, iframe[id^=google_ads], ins').forEach(e => e.remove()); 'ads removed'" });
    const a = await c("rover_select", { query: "Select Option", value: "Group 2, option 1" });
    assert(/✓/.test(a), a);
    const b = await c("rover_select", { query: "Select Title", value: "Mrs." });
    assert(/✓/.test(b), b);
    const o = await c("rover_select", { selector: "#oldSelectMenu", value: "Purple" });
    assert(/✓/.test(o), o);
    const v = await c("rover_eval", { code: "(() => { const s = document.querySelector('#oldSelectMenu'); return s.options[s.selectedIndex].text; })()" });
    assert(/purple/i.test(v), `old select shows: ${v}`);
  });

  await scenario("katalon CURA: login → book appointment (select/checkbox/radio/date/textarea) → confirmation", async (c) => {
    const steps = [
      { do: "navigate", url: "https://katalon-demo-cura.herokuapp.com/" },
      { do: "click", query: "Make Appointment" },
      { do: "if", text: "Username", then: [
        { do: "fill", fields: { Username: "John Doe", Password: "ThisIsNotAPassword" } },
        { do: "click", query: "Login" },
      ] },
      { do: "wait", text: "Book Appointment", timeout: 15000 },
      { do: "select", query: "Facility", value: "Hongkong CURA Healthcare Center" },
      { do: "click", query: "Apply for hospital readmission" },
      { do: "click", query: "Medicaid" },
      { do: "type", query: "Visit Date", text: "15/03/2026" },
      { do: "press", key: "Escape" },
      { do: "type", query: "Comment", text: "Booked by Rover" },
      { do: "click", query: "Book Appointment" },
      { do: "wait", text: "Appointment Confirmation", timeout: 15000 },
      { do: "read", as: "summary" },
    ];
    const t = await c("rover_script", { steps, delayMin: 100, delayMax: 250 }, 180_000);
    assert(/✓ completed: 13\/13/.test(t), t.split("\n").slice(0, 18).join(" | "));
    assert(/Hongkong/.test(t) && /Medicaid/.test(t) && /Booked by Rover/.test(t), "summary does not echo the booking");
  });

  await scenario("automationexercise: contact form with upload + confirm() dialog → success", async (c) => {
    await c("rover_navigate", { url: "https://automationexercise.com/contact_us" });
    await c("rover_cookie_accept").catch(() => {});
    const f = await c("rover_fill_form", { fields: { Name: "Ada", Email: "ada@example.org", Subject: "Hello", "Your Message Here": "Testing Rover" } });
    assert(!/NOT FOUND/.test(f), f);
    const u = await c("rover_upload", { selector: "input[name=upload_file]", filePath: join(FIXTURE_DIR, "testform.html") });
    assert(/✓ 1 file/.test(u), u);
    const k = await c("rover_click", { selector: "input[name=submit]" });
    if (/DIALOG pending/.test(k)) await c("rover_alert", { action: "accept" });
    const w = await c("rover_wait", { query: "Success! Your details have been submitted successfully", timeout: 10000 });
    assert(/visible/.test(w), w);
  });

  await scenario("jQuery UI datepicker demo inside an iframe (rover_iframe + type + pick a day)", async (c) => {
    await c("rover_navigate", { url: "https://jqueryui.com/datepicker/" });
    await c("rover_wait", { query: "iframe", timeout: 10000 });
    const s = await c("rover_scan", { filter: "inputs", maxChars: 20000 });
    const m = s.match(/\[(\d+)\] textbox[^\n]*Date[^\n]*/i) || s.match(/\[(\d+)\] textbox/);
    assert(m, `no textbox found in iframe scan:\n${s.slice(0, 300)}`);
    const k = await c("rover_click", { id: Number(m[1]) });
    assert(/Clicked/.test(k), k);
    const d = await c("rover_scan", { mode: "changes", maxChars: 4000 });
    assert(/link "1\d"|link "2\d"|gridcell|"15"/.test(d), `datepicker did not open: ${d.slice(0, 200)}`);
    await c("rover_click", { query: "15" });
    const v = await c("rover_eval", { code: "(() => { const f = [...document.querySelectorAll('iframe')].map(i => { try { return i.contentDocument && i.contentDocument.querySelector('#datepicker'); } catch { return null; } }).find(Boolean); return f ? f.value : 'no input'; })()" });
    assert(/\/15\//.test(v) || /15/.test(v), `picked value: ${v}`);
  });
} finally {
  await closeExtraTabs().catch(() => {});
  await call("rover_tabs", { action: "close", tabIndex: myTab }).catch(() => {});
  await client.close().catch(() => {});
}

const passed = results.filter(r => r.ok).length;
console.log(`\n${passed}/${results.length} scenarios passed — ${results.reduce((s, r) => s + r.calls, 0)} rover calls, ${Math.round(results.reduce((s, r) => s + r.ms, 0) / 1000)} s`);
process.exit(passed === results.length ? 0 : 1);
