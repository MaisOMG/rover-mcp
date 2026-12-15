// Actual browser + MCP + Codiv end-to-end test, using ONLY this repo's fixture.
// Run with --live and supply CODIV_API_KEY via environment or a line on stdin.
// Without --live, uses a local stub API. Always creates a separate browser profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const live = process.argv.includes("--live");
let key = live ? process.env.CODIV_API_KEY : "browser-test-key";
if (live && !key) {
  const input = createInterface({ input: process.stdin, terminal: false });
  key = (await once(input, "line"))[0].trim();
  input.close();
}
assert(key, "CODIV_API_KEY is required for --live");
const executable = process.env.ROVER_TEST_BROWSER || "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
assert(existsSync(executable), "Set ROVER_TEST_BROWSER to a Chromium executable");
const profile = await mkdtemp(join(tmpdir(), "rover-jev-browser-"));
const chrome = spawn(executable, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-extensions", "about:blank"], { stdio: "ignore" });
let client, api;
let mockRequests = 0;
const passed = [];
const started = Date.now();
async function check(name, fn) { await fn(); passed.push(name); console.log(`PASS ${name}`); }

try {
  let baseUrl = "https://api.codiv.ai";
  if (!live) {
    api = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const q = JSON.parse(body);
      mockRequests++;
      const answers = {};
      for (const [id, question] of Object.entries(q.questions)) {
        if (question.type === "noul") answers[id] = { type: "noul", noul: q.images || q.state.includes("were saved successfully") || q.state.includes("Job completed") ? 0.999 : 0.001 };
        else if (question.type === "choice") {
          const choice = Object.entries(question.criteria).find(([, label]) => label.includes("Save changes"))?.[0] ?? "none";
          answers[id] = { type: "choice", choice, confidence: 1, probabilities: Object.fromEntries(Object.keys(question.criteria).map(k => [k, k === choice ? 1 : 0])) };
        }
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ model: "fixture-openjev", answers, usage: { input_tokens: 100, output_tokens: 0 } }));
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    baseUrl = `http://127.0.0.1:${api.address().port}`;
  }
  let port;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { port = Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]); break; } catch {}
    if (chrome.exitCode !== null) throw new Error("Isolated browser exited before CDP became ready");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert(port, "Isolated browser CDP did not start");
  const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], stderr: "pipe", env: {
    ...process.env, CODIV_API_KEY: key, ROVER_JEV_BASE_URL: baseUrl, ROVER_CDP_PORT: String(port), ROVER_HUMAN: "0", ROVER_INPUT: "cdp", ROVER_LICENSE_KEY: "", CLAWBOT_ENDPOINT: "", ROVER_ML_SYNC: "false", CLAWBOT_ML_SYNC: "false",
  } });
  client = new Client({ name: "rover-jev-browser-test", version: "1.0" });
  await client.connect(transport);
  const advertised = new Set((await client.listTools()).tools.map(tool => tool.name));
  async function invoke(name, args = {}) {
    return client.callTool(advertised.has(name) ? { name, arguments: args } : { name: "rover_call", arguments: { tool: name, args } }, undefined, { timeout: 60000 });
  }
  async function call(name, args = {}) {
    const r = await invoke(name, args);
    const text = r.content.filter(c => c.type === "text").map(c => c.text).join("\n");
    assert(!r.isError && !text.startsWith("Error:"), text);
    assert(!text.includes(key), "Credential leaked in tool output");
    return text;
  }
  await call("rover_navigate", { url: pathToFileURL(resolve("test/fixtures/rover-regressions.html")).href });
  await check("readonly custom menu: named click then select does not toggle it shut", async () => {
    await call("rover_click", { query: "Select A Service Type" });
    const selected = await call("rover_select", { query: "Select A Service Type", value: "Scripting" });
    assert(selected.includes("✓"), selected);
    assert.deepEqual(JSON.parse(await call("rover_eval", { code: "({toggles,typed,selected:document.querySelector('#selected').textContent})" })), { toggles: 1, typed: 0, selected: "Scripting" });
    await call("rover_select", { query: "Scripting", value: "Automations" });
    assert.equal(await call("rover_eval", { code: "toggles" }), "2");
  });
  await check("one click waits for delayed SPA URL and content together", async () => {
    const result = await call("rover_click", { query: "Save & Continue", expect: { text: "Pricing ready", url: "wizard=1", selector: "#status", timeoutMs: 5000 } });
    assert(result.includes("wizard=1"), result);
    assert.equal(await call("rover_eval", { code: "saves" }), "1");
  });
  await check("invalid expectation selector is rejected before clicking", async () => {
    const result = await invoke("rover_click", { selector: "#increment", expect: { selector: "[" } });
    assert(JSON.stringify(result).includes("Error"), JSON.stringify(result));
    assert.equal(await call("rover_eval", { code: "increments" }), "0");
  });
  await check("missing option never types into a readonly dummy control", async () => {
    const result = await invoke("rover_select", { query: "Automations", value: "Missing option" });
    assert(JSON.stringify(result).includes("no option"), JSON.stringify(result));
    assert.equal(await call("rover_eval", { code: "typed" }), "0");
    assert.equal(await call("rover_eval", { code: "document.querySelector('#selected').textContent" }), "Automations");
  });
  await check("postcondition timeout stops script even if optional; click is not replayed", async () => {
    const result = await call("rover_script", { delayMin: 0, delayMax: 0, stopOnError: false, steps: [
      { do: "click", selector: "#increment", expect: { text: "Never appears", timeoutMs: 200 }, optional: true },
      { do: "click", selector: "#increment" },
    ] });
    assert(result.includes("stopped") && result.includes("Click executed"), result);
    assert.equal(await call("rover_eval", { code: "increments" }), "1");
  });
  await check("eval output is capped with an explicit marker and opt-in larger limit", async () => {
    const capped = await call("rover_eval", { code: '"x".repeat(20000)' });
    assert(capped.length <= 4000 && capped.includes("Truncated: 20000"), capped.slice(-200));
    const larger = await call("rover_eval", { code: '"x".repeat(6000)', maxChars: 8000 });
    assert.equal(larger.length, 6000);
  });
  await check("script returns useful scan IDs instead of a 220-character receipt", async () => {
    const output = await call("rover_script", { delayMin: 0, delayMax: 0, steps: [
      { do: "click", selector: "#increment" },
      { do: "scan", filter: "clickable", scope: "main", maxChars: 2000 },
    ] });
    assert(output.includes("Output 2:") && /\[\d+\] button "Last useful target"/.test(output), output);
    assert.equal((output.match(/\n→ /g) || []).length, 0, "action receipts should not repeat page state");
  });
  const saved = { saved: { type: "noul", instructions: "Does the page explicitly confirm that settings were saved successfully?" } };
  await call("rover_navigate", { url: pathToFileURL(resolve("test/fixtures/jev.html")).href });
  let scanChars, decisionChars, scopedReadChars;
  await check("baseline browser scan", async () => { scanChars = (await call("rover_scan")).length; assert(scanChars > 4000); });
  await check("negative semantic check before saving", async () => {
    const r = JSON.parse(await call("rover_decide", { questions: saved, selector: "#status" }));
    assert.equal(r.status, "answered", JSON.stringify(r));
    assert.equal(r.answers.saved.value, false);
  });
  await check("semantic element grounding without returning whole scan", async () => {
    const r = JSON.parse(await call("rover_find", { query: "save my account settings", role: "button", semantic: true }));
    assert.equal(r.status, "matched", JSON.stringify(r));
    assert.equal(r.candidate.name, "Save changes");
  });
  await check("single-call form action, semantic click, verification and branch", async () => {
    const r = await call("rover_script", { delayMin: 0, delayMax: 0, steps: [
      { do: "type", query: "Email address", text: "synthetic@example.test" },
      { do: "click", query: "save my account settings", semantic: true },
      { do: "decide", questions: saved, selector: "#status", as: "result" },
      { do: "if", var: "result.saved", equals: "true", then: [{ do: "note", text: "verified locally" }], else: [{ do: "assert", text: "IMPOSSIBLE_MUST_FAIL" }] },
    ] });
    assert(r.includes("✓ completed"), r);
    assert(r.includes("verified locally"), r);
  });
  await check("compact page decision", async () => {
    scopedReadChars = (await call("rover_read", { selector: "#status" })).length;
    const raw = await call("rover_decide", { questions: saved, selector: "#status" });
    const r = JSON.parse(raw);
    assert.equal(r.status, "answered", raw);
    assert.equal(r.answers.saved.value, true);
    decisionChars = raw.length;
    assert(decisionChars < scanChars / 5);
  });
  await check("visual decision from a cropped browser screenshot", async () => {
    const r = JSON.parse(await call("rover_decide", { source: "image", selector: "#status", questions: { green: { type: "noul", instructions: "Is the background green?" } } }));
    assert.equal(r.status, "answered", JSON.stringify(r));
    assert.equal(r.answers.green.value, true);
  });
  await check("semantic wait completes inside one tool call", async () => {
    await call("rover_eval", { code: 'document.querySelector("#status").textContent="Working, please wait"; setTimeout(() => {document.querySelector("#status").textContent="Job completed successfully"}, 3000); "started"' });
    const r = JSON.parse(await call("rover_decide", { selector: "#status", waitFor: "done", timeoutMs: 15000, questions: { done: { type: "noul", instructions: "Does the status explicitly confirm that the job completed successfully?" } } }));
    assert.equal(r.status, "answered", JSON.stringify(r));
    assert.equal(r.answers.done.value, true);
    assert(r.wait.requests <= 5);
  });
  const usage = JSON.parse(await call("rover_metrics", { scope: "tokens" }));
  console.log(JSON.stringify({ mode: live ? "live Codiv" : "local provider stub", passed: passed.length, scanChars, scopedReadChars, decisionChars, fixtureOutputReductionPercent: Number((100 * (1 - decisionChars / scanChars)).toFixed(1)), codiv: usage.codiv, mockRequests, elapsedMs: Date.now() - started, note: "Scan comparison only: a scoped read may be cheaper. Fixture output sizes are not end-to-end model billing or production accuracy." }, null, 2));
} finally {
  await client?.close();
  api?.close();
  if (chrome.exitCode === null) {
    const exited = once(chrome, "exit");
    chrome.kill("SIGTERM");
    const killer = setTimeout(() => chrome.kill("SIGKILL"), 3000);
    await exited;
    clearTimeout(killer);
  }
  await rm(profile, { recursive: true, force: true });
}
