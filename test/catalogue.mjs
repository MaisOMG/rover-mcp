import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const client = new Client({ name: "rover-lean-tests", version: "1.0" });
const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], stderr: "pipe", env: { ...process.env, ROVER_TOOL_PROFILE: "lean", ROVER_LICENSE_KEY: "", CLAWBOT_ENDPOINT: "", CODIV_API_KEY: "" } });
const read = r => r.content.filter(c => c.type === "text").map(c => c.text).join("\n");
const call = (name, args) => client.callTool({ name, arguments: args });
try {
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length, 14);
  const found = JSON.parse(read(await call("rover_tools", { query: "rover_cookies" })));
  assert.equal(found.tools[0].name, "rover_cookies");
  assert.equal(found.tools[0].loaded, false);
  assert(read(await call("rover_help", { tool: "rover_cookies" })).includes("httpOnly"));
  const license = read(await call("rover_call", { tool: "rover_license", args: {} }));
  assert(license.includes("Tier:"));
  const usage = JSON.parse(read(await call("rover_metrics", { scope: "tokens" })));
  assert.equal(usage.tools.rover_license.calls, 1, "routed calls must not be double-counted");
  assert.equal(usage.configuration.hasCodivKey, false);
  const invalid = await call("rover_call", { tool: "rover_type", args: { text: 123 } });
  assert.equal(invalid.isError, true);
  assert(read(invalid).includes("Invalid arguments"));
  assert.equal((await call("rover_call", { tool: "rover_call" })).isError, true);
  assert.equal((await call("rover_tools", { names: ["rover_license", "unknown"] })).isError, true);
  assert.equal((await client.listTools()).tools.length, 14, "invalid loads must be atomic");
  const loaded = JSON.parse(read(await call("rover_tools", { names: ["rover_license"] })));
  assert(loaded.tools[0].inputSchema);
  assert.equal((await client.listTools()).tools.length, 15);
  assert(read(await call("rover_license", {})).includes("Tier:"));
  await call("rover_tools", { names: ["rover_license"] });
  assert.equal((await client.listTools()).tools.length, 15, "loading twice must be idempotent");
  console.log("PASS lean discovery, search, full help, routed execution, validation, recursion guard, atomic/idempotent loading and single-count metrics");
} finally { await client.close(); }
