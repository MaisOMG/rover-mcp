// Offline behavioral checks. No browser, external API, personal data or real key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(join(tmpdir(), "rover-jev-test-"));
process.env.CODIV_API_KEY = "offline-test-key";
process.env.ROVER_JEV_CACHE = "false";
globalThis.__roverTestBrowser = {};
const source = await readFile("src/script-engine.ts", "utf8");
const bridgeNames = [...new Set([...source.matchAll(/pw\.([a-zA-Z0-9_]+)/g)].map(m => m[1]))];
await build({
  stdin: { contents: 'export * from "./src/jev.ts"; export * from "./src/semantic.ts"; export * from "./src/script-engine.ts"; export * from "./src/usage.ts"; export * from "./src/decision-cache.ts";', resolveDir: resolve(".") },
  outfile: join(temp, "modules.mjs"), bundle: true, platform: "node", format: "esm", logLevel: "silent",
  plugins: [{ name: "isolated-browser", setup(b) {
    b.onResolve({ filter: /^\.\/playwright-bridge\.js$/ }, () => ({ path: "browser", namespace: "test-browser" }));
    b.onLoad({ filter: /.*/, namespace: "test-browser" }, () => ({ contents: bridgeNames.map(name => `export const ${name} = (...args) => globalThis.__roverTestBrowser.${name}(...args);`).join("\n") }));
  } }],
});
const m = await import(pathToFileURL(join(temp, "modules.mjs")));
const settings = { apiKey: "offline-test-key", baseUrl: "https://api.codiv.ai", model: "openjev-latest", cache: false };
const questions = { saved: { type: "noul", instructions: "Does the page explicitly confirm that the form was saved?" } };
const response = (answers, usage = { input_tokens: 90, output_tokens: 0 }) => ({ model: "openjev-0.1", answers, usage });
const yes = response({ saved: { type: "noul", noul: 0.999 } });
const no = response({ saved: { type: "noul", noul: 0.001 } });
const reader = async () => ({ text: "Saved successfully", url: "https://fixture.test/?token=private", title: "Fixture" });
const answerFetch = value => async () => Response.json(value);
const page = { url: () => "https://fixture.test/" };
const browser = () => Object.assign(globalThis.__roverTestBrowser, {
  getActivePage: async () => page, humanDefault: () => false,
  playwrightRead: reader, playwrightPageState: async () => "https://fixture.test/ | Fixture",
  ariaSnapshot: async () => "Fixture | (no changes)", cleanError: e => e.message,
});

try {
  await test("script summaries retain observation IDs, compact receipts and bounded final outputs", async () => {
    browser();
    globalThis.__roverTestBrowser.playwrightClick = async () => 'Clicked Next\n→ https://fixture.test/ | Fixture [NAVIGATED]';
    globalThis.__roverTestBrowser.ariaSnapshot = async () => '[42] button "Useful final target"';
    const result = await m.runScript(m.validateSteps([{ do: "click", query: "Next" }, { do: "scan", scope: "main", maxChars: 1000 }]), { delayMs: [0, 0] });
    const rendered = m.renderScriptResult(result);
    assert(rendered.includes('[42] button "Useful final target"'));
    assert(rendered.includes("[NAVIGATED]"));
    assert(!rendered.includes('⏎ → https://fixture.test/'));
    result.steps = [{label:"1",ok:true,detail:"read",ms:0,output:"a".repeat(5000)}, {label:"2",ok:true,detail:"scan",ms:0,output:"[99] button Last"}];
    const bounded = m.renderScriptResult(result, undefined, 500);
    assert(bounded.includes("[99] button Last") && bounded.includes("Truncated"));
    assert(bounded.length < 1000);
  });

  await test("script rejects invalid postconditions before execution", async () => {
    assert.throws(() => m.validateSteps([{do:"click",query:"Save",expect:{}}]));
    assert.throws(() => m.validateSteps([{do:"click",query:"Save",expect:{text:"Ready",timeoutMs:0}}]));
    assert.throws(() => m.validateSteps([{do:"type",query:"Name",text:"A",expect:{text:"Ready"}}]));
    assert.throws(() => m.validateSteps([{do:"scan",maxChars:-1}]));
  });

  await test("identical decisions reuse one request; changes to evidence/questions/key do not", async () => {
    let calls = 0;
    const fetcher = async () => { calls++; return Response.json(yes); };
    const cached = { ...settings, cache: true };
    const first = await m.askJev("cache fixture", questions, cached, fetcher);
    const second = await m.askJev("cache fixture", questions, cached, fetcher);
    assert.equal(calls, 1);
    assert.equal(first.usage.input_tokens, 90);
    assert.equal(second.usage.input_tokens, 0);
    assert.equal(second.cached, true);
    await m.askJev("changed cache fixture", questions, cached, fetcher);
    await m.askJev("cache fixture", { saved: { type: "noul", instructions: "Different question" } }, cached, fetcher);
    await m.askJev("cache fixture", questions, { ...cached, apiKey: "different-key" }, fetcher);
    assert.equal(calls, 4);
  });

  await test("cache expires, bounds memory, copies answers, and retries failures", async () => {
    let now = 0, calls = 0;
    const cache = new m.DecisionCache(15, 2, () => now);
    const request = async () => { calls++; return { answer: { yes: true } }; };
    const first = await cache.run("a", request);
    first.value.answer.yes = false;
    assert.equal((await cache.run("a", request)).value.answer.yes, true);
    now = 16;
    assert.equal((await cache.run("a", request)).cached, false);
    await cache.run("b", request); await cache.run("c", request);
    assert.equal((await cache.run("a", request)).cached, false);
    await assert.rejects(cache.run("error", async () => { throw new Error("failed"); }));
    assert.equal((await cache.run("error", request)).cached, false);
    assert.equal(calls, 6);
  });

  await test("concurrent identical decisions share one in-flight request", async () => {
    const cache = new m.DecisionCache();
    let calls = 0, resolve;
    const request = () => { calls++; return new Promise(r => { resolve = r; }); };
    const first = cache.run("same", request), second = cache.run("same", request);
    resolve({ ok: true });
    const results = await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.equal(results[0].cached, false);
    assert.equal(results[1].cached, true);
  });

  await test("one batch returns typed answers, API usage, and no page dump", async () => {
    let calls = 0;
    const result = await m.decidePage({ questions }, reader, settings, async (url, options) => {
      calls++;
      assert.equal(url, "https://api.codiv.ai/v1/systemone");
      const body = JSON.parse(options.body);
      assert.equal(body.think, 0);
      assert(!options.body.includes("token=private"));
      return Response.json(yes);
    });
    assert.equal(calls, 1);
    assert.equal(result.answers.saved.value, true);
    assert.equal(result.status, "answered");
    assert.equal(result.usage.input_tokens, 90);
    assert(!("evidence" in result));
  });

  await test("low confidence is an abstention, with bounded evidence", async () => {
    const result = await m.decidePage({ questions }, reader, settings, answerFetch(response({ saved: { type: "noul", noul: 0.51 } })));
    assert.equal(result.status, "uncertain");
    assert.equal(result.answers.saved.status, "uncertain");
    assert(result.evidence.length <= 1800);
  });

  await test("choice and score questions share one request and return typed values", async () => {
    let calls = 0;
    const batch = {
      stage: { type: "choice", instructions: "Which stage is shown?", criteria: { saved: "Saved", pending: "Pending" } },
      level: { type: "score", instructions: "Severity", criteria: ["None", "Moderate", "Severe"] },
    };
    const result = await m.decidePage({ questions: batch }, reader, settings, async () => {
      calls++;
      return Response.json(response({
        stage: { type: "choice", choice: "saved", confidence: 1, probabilities: { saved: 1, pending: 0 } },
        level: { type: "score", score: 2, confidence: 1, probabilities: { 0: 0, 1: 0, 2: 1 } },
      }));
    });
    assert.equal(calls, 1);
    assert.equal(result.answers.stage.choice, "saved");
    assert.equal(result.answers.level.score, 2);
  });

  await test("score must agree with its probabilities", () => {
    const q = { level: { type: "score", instructions: "Severity", criteria: ["None", "High"] } };
    assert.throws(() => m.validateJevResponse(response({ level: { type: "score", score: 0, confidence: 1, probabilities: { 0: 0, 1: 1 } } }), q));
  });

  await test("a confident false remains false, not successful completion", async () => {
    const result = await m.decidePage({ questions }, reader, settings, answerFetch(no));
    assert.equal(result.answers.saved.value, false);
    assert.equal(result.answers.saved.status, "confident");
  });

  await test("truncation and redaction are explicit; no keys in provider input/fallback", async () => {
    const text = "offline-test-key Bearer abc.secret.xyz password=hunter2 " + "x".repeat(7000);
    const result = await m.decidePage({ questions }, async () => ({ text, url: "", title: "" }), settings, async (_, options) => {
      assert(!options.body.includes("offline-test-key"));
      assert(!options.body.includes("hunter2"));
      assert(!options.body.includes("abc.secret.xyz"));
      return Response.json(yes);
    });
    assert.equal(result.truncated, true);
    assert(!result.evidence.includes("hunter2"));
  });

  await test("missing key/invalid endpoint fail before page or network access", async () => {
    let reads = 0;
    const neverRead = async () => { reads++; return reader(); };
    await assert.rejects(m.decidePage({ questions }, neverRead, { ...settings, apiKey: "" }), /CODIV_API_KEY/);
    for (const baseUrl of ["http://example.com", "https://secret@api.codiv.ai", "https://api.codiv.ai?key=secret"]) {
      await assert.rejects(m.decidePage({ questions }, neverRead, { ...settings, baseUrl }), /HTTPS/);
    }
    assert.equal(reads, 0);
  });

  await test("invalid probabilities, missing answers and invented choices fail closed", () => {
    for (const value of [NaN, -0.1, 1.1, "true", undefined]) {
      assert.throws(() => m.validateJevResponse(response({ saved: { type: "noul", noul: value } }), questions));
    }
    assert.throws(() => m.validateJevResponse(response({}), questions));
    const q = { target: { type: "choice", instructions: "Pick", criteria: { a: "A", b: "B" } } };
    for (const answer of [
      { choice: "invented", probabilities: { a: 1, b: 0 } },
      { choice: "a", probabilities: { a: 0.2, b: 0.8 } },
      { choice: "a", probabilities: { a: 0.8, b: 0.8 } },
    ]) assert.throws(() => m.validateJevResponse(response({ target: { type: "choice", confidence: 1, ...answer } }), q));
    assert.throws(() => m.validateJevResponse({ ...yes, usage: { input_tokens: -1, output_tokens: 0 } }, questions));
  });

  await test("provider errors/timeouts/invalid JSON never leak response or library messages", async () => {
    for (const fetcher of [
      async () => new Response("offline-test-key", { status: 401 }),
      async () => new Response("not json: offline-test-key"),
      async () => { throw new Error("offline-test-key in request"); },
      async () => new Response("x".repeat(130000)),
    ]) {
      const result = await m.decidePage({ questions }, reader, settings, fetcher);
      assert.equal(result.status, "unavailable");
      assert(!result.error.includes("offline-test-key"));
    }
  });

  await test("image decisions send one image and no thought/text-page payload", async () => {
    let reads = 0;
    const image = "data:image/png;base64,aGVsbG8=";
    const result = await m.decidePage({ questions, source: "image" }, async () => { reads++; return reader(); }, settings, async (_, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.images, [image]);
      assert(!("think" in body));
      assert(!options.body.includes("Saved successfully"));
      return Response.json(yes);
    }, async () => image);
    assert.equal(reads, 0);
    assert.equal(result.source, "image");
    assert.equal(result.answers.saved.value, true);
  });

  await test("semantic targeting sends labels, never form values; selected id is real", async () => {
    const snapshot = '[1] textbox "Email": private@example.com\n[2] button "Enregistrer"\n[3] button "Annuler"';
    const result = await m.findSemantic("save changes", "click", async () => snapshot, undefined, settings, async (_, options) => {
      assert(!options.body.includes("private@example.com"));
      const body = JSON.parse(options.body);
      assert.deepEqual(Object.keys(body.questions.target.criteria), ["e2", "e3", "none"]);
      return Response.json(response({ target: { type: "choice", choice: "e2", confidence: 1, probabilities: { e2: 1, e3: 0, none: 0 } } }));
    });
    assert.equal(result.status, "matched");
    assert.equal(result.candidate.id, 2);
  });

  await test("too many/truncated semantic candidates never incur an API call", async () => {
    for (const snapshot of [Array.from({ length: 32 }, (_, i) => `[${i + 1}] button "Item ${i}"`).join("\n"), '[1] button "Save"\n… +1 lines truncated (use filter or maxChars)']) {
      const result = await m.findSemantic("save", "click", async () => snapshot, undefined, settings, async () => { throw new Error("must not call"); });
      assert.equal(result.status, "uncertain");
      assert(result.candidates.length <= 5);
    }
  });

  await test("waiting avoids repeat calls on unchanged evidence and returns timeout", async () => {
    let now = 0, calls = 0;
    const result = await m.runDecision({ questions, waitFor: "saved", timeoutMs: 5000 }, reader, settings, async () => { calls++; return Response.json(no); }, undefined,
      { now: () => now, sleep: async ms => { now += ms; } });
    assert.equal(calls, 1);
    assert.equal(result.status, "timeout");
    assert.equal(result.wait.requests, 1);
    assert.equal(result.usage.input_tokens, 90);
  });

  await test("waiting recognizes changed evidence and sums actual provider usage", async () => {
    let now = 0, calls = 0;
    const result = await m.runDecision({ questions, waitFor: "saved", timeoutMs: 5000 }, async () => ({ text: now ? "Saved" : "Saving", url: "", title: "" }), settings, async () => Response.json(++calls === 1 ? no : yes), undefined,
      { now: () => now, sleep: async ms => { now += ms; } });
    assert.equal(result.status, "answered");
    assert.equal(calls, 2);
    assert.equal(result.usage.input_tokens, 180);
  });

  await test("continuous changes are bounded to five provider calls", async () => {
    let now = 0, calls = 0;
    const result = await m.runDecision({ questions, waitFor: "saved", timeoutMs: 20000 }, async () => ({ text: `Saving ${now}`, url: "", title: "" }), settings, async () => { calls++; return Response.json(no); }, undefined,
      { now: () => now, sleep: async ms => { now += ms; } });
    assert.equal(calls, 5);
    assert.equal(result.status, "budget_exhausted");
  });

  await test("script captures decisions and branches locally in one run", async t => {
    browser();
    t.mock.method(globalThis, "fetch", answerFetch(yes));
    const steps = m.validateSteps([
      { do: "decide", questions, as: "check" },
      { do: "if", var: "check.saved", equals: "true", then: [{ do: "note", text: "correct branch" }], else: [{ do: "note", text: "wrong branch" }] },
    ]);
    const result = await m.runScript(steps, { delayMs: [0, 0] });
    assert.equal(result.ok, true);
    assert.equal(result.vars["check.saved"], "true");
    assert(result.steps.some(s => s.detail.includes("correct branch")));
    assert(!result.steps.some(s => s.detail.includes("wrong branch")));
  });

  await test("uncertain/truncated decisions stop before branches even if optional", async t => {
    browser();
    t.mock.method(globalThis, "fetch", answerFetch(response({ saved: { type: "noul", noul: 0.5 } })));
    const steps = m.validateSteps([{ do: "decide", questions, as: "check", optional: true }, { do: "note", text: "must not run" }]);
    const result = await m.runScript(steps, { delayMs: [0, 0], stopOnError: false, vars: { "check.saved": "true" } });
    assert.equal(result.ok, false);
    assert.equal(result.failedAt, 1);
    assert(!result.steps.some(s => s.detail.includes("must not run")));
  });

  await test("script semantic budget zero prevents requests and following actions", async t => {
    browser();
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json(yes); });
    const result = await m.runScript(m.validateSteps([{ do: "decide", questions }, { do: "note", text: "must not run" }]), { maxJevCalls: 0 });
    assert.equal(calls, 0);
    assert.equal(result.failedAt, 1);
  });

  await test("script detects page navigation during a decision before branching", async t => {
    browser();
    let active = page;
    globalThis.__roverTestBrowser.getActivePage = async () => active;
    t.mock.method(globalThis, "fetch", async () => { active = { url: () => "https://other.test/" }; return Response.json(yes); });
    const result = await m.runScript(m.validateSteps([{ do: "decide", questions }, { do: "note", text: "must not run" }]));
    assert.equal(result.failedAt, 1);
    assert(result.steps[0].detail.includes("Page changed"));
  });

  await test("semantic validation rejects secret queries, wrong targets and question shapes", () => {
    for (const step of [
      { do: "click", semantic: true, query: "{{PASSWORD}}" },
      { do: "click", semantic: true, query: "save", id: 1 },
      { do: "decide", questions: {} },
      { do: "decide", questions, waitFor: "missing" },
    ]) assert.throws(() => m.validateSteps([step]));
  });

  await test("usage stores counts only, no arguments, image bytes or page content", () => {
    m.recordToolUsage("fixture", { secret: "never-log-me" }, { content: [{ type: "text", text: "private page" }, { type: "image", data: "bytes", mimeType: "image/png" }] });
    const usage = m.getUsage();
    assert.equal(usage.tools.fixture.images, 1);
    assert.equal(usage.tools.fixture.outputChars, 12);
    assert(!JSON.stringify(usage).includes("never-log-me"));
    assert(!JSON.stringify(usage).includes("private page"));
  });
} finally {
  await rm(temp, { recursive: true, force: true });
}
