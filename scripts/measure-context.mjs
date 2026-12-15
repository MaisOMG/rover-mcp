// Measures wire text, not tokenizer-dependent or billed model usage.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function catalogue(detail, profile = "all") {
  const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], stderr: "pipe", env: { ...process.env, ROVER_TOOL_DETAIL: detail, ROVER_TOOL_PROFILE: profile, ROVER_LICENSE_KEY: "", CLAWBOT_ENDPOINT: "" } });
  const client = new Client({ name: "rover-context-check", version: "1.0" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const help = await client.callTool({ name: "rover_help", arguments: { tool: "rover_click" } });
    assert(help.content[0].text.includes("ambiguous"));
    return { tools, instructions: client.getInstructions() ?? "" };
  } finally { await client.close(); }
}
const [compact, full, lean] = await Promise.all([catalogue("compact"), catalogue("full"), catalogue("compact", "lean")]);
const withoutDescriptions = value => Array.isArray(value) ? value.map(withoutDescriptions)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== "description").map(([k, v]) => [k, withoutDescriptions(v)])) : value;
assert.deepEqual(withoutDescriptions(compact.tools), withoutDescriptions(full.tools), "compact catalogue must preserve names, constraints, defaults and annotations");
assert(compact.instructions.length <= 2500, "server instructions must remain within their documented size budget");
const compactChars = JSON.stringify(compact.tools).length;
const fullChars = JSON.stringify(full.tools).length;
assert(compactChars < fullChars * 0.8, "compact catalogue must reduce serialized characters by at least 20%");
const leanChars = JSON.stringify(lean.tools).length;
assert.equal(lean.tools.length, 14);
assert(leanChars < compactChars * 0.5, "lean discovery must cut the compact catalogue by at least half");
console.log(JSON.stringify({ tools: compact.tools.length, fullChars, compactChars, reductionPercent: Number((100 * (1 - compactChars / fullChars)).toFixed(1)), leanTools: lean.tools.length, leanChars, leanReductionFromOriginalPercent: Number((100 * (1 - leanChars / 70845)).toFixed(1)), instructionsChars: compact.instructions.length, schemasEquivalent: true, unit: "JSON characters, not billed tokens" }, null, 2));
