#!/usr/bin/env node
// Rover MCP smoke test.
//   node test/smoke.mjs          offline checks only (no browser touched)
//   node test/smoke.mjs --live   also drives the REAL browser against a local fixture page
//                                (only the tab it opens is touched; it is closed at the end)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist", "index.js");
const LIVE = process.argv.includes("--live");
const FIXTURE = process.env.ROVER_FIXTURE
  || new URL("./fixtures/testform.html", import.meta.url).pathname;
const CALL_TIMEOUT = 30_000;

const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? "", ms: Date.now() - t0 });
  } catch (e) {
    results.push({ name, ok: false, detail: String(e?.message ?? e).split("\n")[0].slice(0, 160), ms: Date.now() - t0 });
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, what) {
  assert(actual === expected, `${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

if (!existsSync(DIST)) { console.error("dist/index.js missing — run `npm run build`"); process.exit(1); }

const transport = new StdioClientTransport({ command: process.execPath, args: [DIST], stderr: "pipe" });
const client = new Client({ name: "rover-smoke", version: "1.0.0" });
await client.connect(transport);

async function call(tool, args = {}) {
  const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT });
  const text = (res.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (res.isError || /^Error:/.test(text)) throw new Error(text || "tool returned isError");
  return text;
}
// rover_eval returns the JSON-ish value as text; normalise common shapes
async function evalJs(code) {
  const t = await call("rover_eval", { code });
  const m = t.match(/^(?:Result:\s*)?([\s\S]*)$/);
  let v = (m ? m[1] : t).trim();
  try { v = JSON.parse(v); } catch { /* keep string */ }
  return v;
}

// ── Offline ───────────────────────────────────────────────────
let tools = [];
await check("listTools count >= 60", async () => {
  ({ tools } = await client.listTools());
  assert(tools.length >= 60, `got ${tools.length}`);
  return `${tools.length} tools`;
});
await check("every tool has a description", async () => {
  const bad = tools.filter((t) => !t.description || !t.description.trim()).map((t) => t.name);
  assert(bad.length === 0, `missing: ${bad.join(", ")}`);
});
await check("every tool has an inputSchema object", async () => {
  const bad = tools.filter((t) => !t.inputSchema || t.inputSchema.type !== "object").map((t) => t.name);
  assert(bad.length === 0, `bad: ${bad.join(", ")}`);
});
await check("rover_license responds", async () => {
  const t = await call("rover_license");
  assert(/Tier:/i.test(t), `unexpected: ${t.slice(0, 80)}`);
  return t.match(/Tier:\s*(\w+)/)?.[1] ?? "";
});
await check("rover_metrics tokens (no browser)", async () => {
  const t = JSON.parse(await call("rover_metrics", { scope: "tokens" }));
  assert(t.tools.rover_license.calls === 1, "license call not counted");
  assert(t.codiv.requests === 0, "unexpected Codiv request");
});

// ── Live ──────────────────────────────────────────────────────
let httpd, myTab = -1;
if (LIVE) {
  assert(existsSync(FIXTURE), `fixture not found: ${FIXTURE}`);
  const port = await new Promise((res) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
  httpd = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], { cwd: dirname(FIXTURE), stdio: "ignore" });
  const url = `http://127.0.0.1:${port}/${FIXTURE.split("/").pop()}`;
  // wait for server
  for (let i = 0; i < 50; i++) { try { await fetch(url); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

  const tabsBefore = (await call("rover_tabs", { action: "list" }).catch(() => "")).match(/\[(\d+)\]/g)?.length ?? 0;

  await check("rover_tabs new -> fixture", async () => {
    const t = await call("rover_tabs", { action: "new", url });
    let idx = -1, gotUrl = "";
    try { const j = JSON.parse(t); idx = j.index; gotUrl = j.url; }
    catch { idx = Number(t.match(/tab \[(\d+)\]/)?.[1] ?? -1); gotUrl = t.match(/(https?:\/\/\S+)/)?.[1] ?? ""; }
    assert(idx >= 0, `could not parse tab index from: ${t.slice(0, 120)}`);
    myTab = idx;
    assert(gotUrl.startsWith(url), `url ${gotUrl}`);
    return `tab ${myTab}`;
  });

  if (myTab >= 0) {
    await check("rover_metrics browser", async () => {
      const t = JSON.parse(await call("rover_metrics"));
      assert(t.url, "missing page URL");
    });
    await check("rover_scan >= 15 elements, textarea has id", async () => {
      const t = await call("rover_scan");
      const ids = t.match(/\[(\d+)\]/g) ?? [];
      assert(ids.length >= 15, `only ${ids.length} ids`);
      assert(/textarea|textbox.*bio|bio.*textbox/i.test(t), "no textarea/bio textbox entry in scan");
      return `${ids.length} elements`;
    });

    const fields = { email: "smoke@example.com", password: "S3cret!pass", first_name: "Ada", phone: "+33612345678",
      country: "France", birth: "1995-06-15", bio: "Hello from smoke", tos: true, plan: "pro" };
    await check("rover_fill_form fills all fields", async () => {
      const t = await call("rover_fill_form", { fields: JSON.stringify(fields) });
      assert(!/fail|not found/i.test(t), t.slice(0, 120));
      return t.split("\n")[0].slice(0, 60);
    });
    const readback = `(()=>{const f=document.getElementById('f'); if(!f) return JSON.stringify({missingForm:location.href}); return JSON.stringify({email:f.elements.email.value,password:f.elements.password.value,first_name:f.elements.first_name.value,phone:f.elements.phone.value,country:f.elements.country.value,birth:f.elements.birth.value,bio:f.elements.bio.value,tos:f.elements.tos.checked,plan:(document.querySelector('input[name=plan]:checked')||{}).value})})()`;
    await check("readback after fill_form (exact values)", async () => {
      let v = await evalJs(readback); if (typeof v === "string") v = JSON.parse(v);
      assert(!v.missingForm, `eval ran on wrong page: ${v.missingForm}`);
      eq(v.email, fields.email, "email"); eq(v.password, fields.password, "password");
      eq(v.first_name, fields.first_name, "first_name"); eq(v.phone, fields.phone, "phone");
      eq(v.country, "fr", "country"); eq(v.birth, fields.birth, "birth");
      eq(v.bio, fields.bio, "bio"); eq(v.tos, true, "tos"); eq(v.plan, "pro", "plan");
    });

    await check("rover_type query 'Bio' lands only in textarea", async () => {
      await evalJs(`(document.getElementById('f')||{reset(){}}).reset(), location.href`);
      await call("rover_type", { query: "Bio", text: "typed-bio" });
      let v = await evalJs(readback); if (typeof v === "string") v = JSON.parse(v);
      eq(v.bio, "typed-bio", "bio");
      const others = Object.entries(v).filter(([k, x]) => k !== "bio" && x === "typed-bio").map(([k]) => k);
      assert(others.length === 0, `also landed in ${others.join(",")}`);
    });

    await check("rover_click 'Load delayed content' + rover_wait", async () => {
      await call("rover_click", { query: "Load delayed content" });
      try { await call("rover_wait", { query: "Late content loaded", timeout: 8000 }); }
      catch (e) {
        const present = await evalJs(`!!document.getElementById('late')`);
        throw new Error(`rover_wait failed (${present === true || present === "true" ? "element IS present -> text wait broken" : "element absent -> click did not fire"}): ${String(e.message).slice(0, 80)}`);
      }
      eq(await evalJs(`document.getElementById('late')?.textContent`), "Late content loaded", "late div");
    });

    await check("rover_click 'Trigger confirm' -> rover_alert accept", async () => {
      const p = call("rover_click", { query: "Trigger confirm" }).catch((e) => e);
      await new Promise((r) => setTimeout(r, 800));
      await call("rover_alert", { action: "accept" });
      await p;
      const st = await evalJs(`document.getElementById('status').textContent`);
      eq(st, "confirm:true", "status");
    });

    await check("rover_hover 'Hover me'", async () => {
      await call("rover_hover", { query: "Hover me" });
      eq(await evalJs(`document.getElementById('hoverme').textContent`), "HOVERED", "hover text");
    });

    await check("rover_extract table", async () => {
      const t = await call("rover_extract", { query: "table" });
      assert(/Logo design/.test(t) && /\$300/.test(t), t.slice(0, 120));
    });

    await check("rover_iframe 0 contains 'Inner button'", async () => {
      const t = await call("rover_iframe", { iframeIndex: 0 });
      assert(/Inner button/.test(t), t.slice(0, 120));
    });

    await check("rover_storage get rover_test = 42", async () => {
      const t = await call("rover_storage", { action: "get", key: "rover_test" });
      assert(/\b42\b/.test(t), t.slice(0, 120));
    });

    await check("rover_cookies get: <= 5KB, only this origin", async () => {
      const t = await call("rover_cookies", { action: "get" });
      assert(Buffer.byteLength(t) <= 5120, `${Buffer.byteLength(t)} bytes`);
      assert(/rover_c/.test(t), "rover_c cookie missing");
      const domains = [...t.matchAll(/"domain"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
      const foreign = domains.filter((d) => !/^\.?(127\.0\.0\.1|localhost)$/.test(d));
      assert(foreign.length === 0, `foreign domains: ${[...new Set(foreign)].slice(0, 3).join(",")}`);
      return `${Buffer.byteLength(t)} bytes`;
    });

    await check("rover_tabs switch retargets", async () => {
      const list = await call("rover_tabs", { action: "list" });
      const n = (list.match(/\[(\d+)\]/g) ?? []).length;
      assert(n >= 2, "need another tab to switch to");
      const other = myTab === 0 ? 1 : 0;
      await call("rover_tabs", { action: "switch", tabIndex: other });
      const u1 = await evalJs(`location.href`);
      await call("rover_tabs", { action: "switch", tabIndex: myTab });
      const u2 = await evalJs(`location.href`);
      assert(String(u2).startsWith(url), `after switching back, eval ran on ${u2}`);
      assert(!String(u1).startsWith(url), `after switching away, eval still ran on ${u1}`);
    });

    await check("rover_navigate file:// fixture", async () => {
      const fu = pathToFileURL(resolve(FIXTURE)).href;
      await call("rover_navigate", { url: fu });
      const h = await evalJs(`location.href`);
      assert(String(h).startsWith("file://"), `location ${h}`);
    });

    await check("close own tab", async () => {
      const list = await call("rover_tabs", { action: "list" });
      // find our tab by URL (index may have shifted)
      const line = list.split("\n").find((l) => /testform\.html/.test(l));
      assert(line, "own tab not found in list");
      const idx = Number(line.match(/\[(\d+)\]/)[1]);
      await call("rover_tabs", { action: "close", tabIndex: idx });
      const after = await call("rover_tabs", { action: "list" });
      assert(!/testform\.html/.test(after), "own tab still open after close");
    });
  }
}

// ── Report ────────────────────────────────────────────────────
await client.close().catch(() => {});
httpd?.kill();
const w = Math.max(...results.map((r) => r.name.length));
console.log(`\n${"CHECK".padEnd(w)}  RESULT  TIME   DETAIL`);
for (const r of results) console.log(`${r.name.padEnd(w)}  ${r.ok ? "PASS  " : "FAIL  "}  ${String(r.ms + "ms").padEnd(6)} ${r.detail}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed${LIVE ? " (live)" : " (offline)"}`);
process.exit(failed ? 1 : 0);
