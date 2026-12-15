import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

interface ToolUsage { calls: number; inputChars: number; outputChars: number; images: number }
const traffic = new Map<string, ToolUsage>();
const codiv = { requests: 0, failures: 0, inputTokens: 0, outputTokens: 0, cacheHits: 0 };
export function recordCodivCacheHit(): void { codiv.cacheHits++; }

export function recordToolUsage(name: string, args: unknown, result: CallToolResult): void {
  const row = traffic.get(name) ?? { calls: 0, inputChars: 0, outputChars: 0, images: 0 };
  row.calls++;
  row.inputChars += JSON.stringify(args ?? {}).length;
  for (const block of result.content) {
    if (block.type === "text") row.outputChars += block.text.length;
    if (block.type === "image") row.images++;
  }
  traffic.set(name, row);
}

export function recordCodivUsage(usage?: { input_tokens: number; output_tokens: number }): void {
  codiv.requests++;
  if (usage) { codiv.inputTokens += usage.input_tokens; codiv.outputTokens += usage.output_tokens; }
  else codiv.failures++;
}

export function getUsage() {
  return {
    scope: "current server process",
    note: "Tool text is measured in characters, not billed tokens. Excludes client prompts/history, schemas and image tokens. Codiv tokens are reported by its API for successful validated responses; failed requests may still be billed.",
    tools: Object.fromEntries([...traffic.entries()].sort((a, b) => b[1].outputChars - a[1].outputChars)),
    codiv: { ...codiv },
  };
}
