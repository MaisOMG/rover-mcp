import { z } from "zod";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

// Lean discovery affects advertisement, not capabilities or validation. Specialized
// tools can be loaded normally or called through the portable rover_call router.
export const CORE_TOOLS = new Set([
  "rover_page", "rover_scan", "rover_read", "rover_find", "rover_navigate",
  "rover_click", "rover_type", "rover_fill_form", "rover_script", "rover_decide",
  "rover_help", "rover_metrics",
]);

interface Entry {
  name: string; description: string; shape: Record<string, z.ZodType>;
  annotations: ToolAnnotations | null;
  run: (args: any) => Promise<CallToolResult>;
  register: () => void;
  loaded: boolean;
}

export class ToolRegistry {
  private entries = new Map<string, Entry>();

  add(entry: Omit<Entry, "loaded">, load: boolean): void {
    if (this.entries.has(entry.name)) throw new Error(`Duplicate tool ${entry.name}`);
    const stored = { ...entry, loaded: false };
    this.entries.set(entry.name, stored);
    if (load) this.load(stored);
  }

  private load(entry: Entry): void {
    if (!entry.loaded) { entry.register(); entry.loaded = true; }
  }

  discover(query = "", offset = 0) {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const all = [...this.entries.values()].filter(e => terms.every(t => `${e.name} ${e.description}`.toLowerCase().includes(t)));
    return { total: all.length, tools: all.slice(offset, offset + 12).map(e => ({ name: e.name, description: e.description, loaded: e.loaded })),
      ...(offset + 12 < all.length ? { nextOffset: offset + 12 } : {}),
      next: "Use rover_tools names=[...] for schemas/load, or rover_call tool=<name> args={...}." };
  }

  loadTools(names: string[]) {
    const selected = names.map(name => this.entries.get(name));
    if (selected.some(e => !e)) throw new Error("Unknown tool; search with rover_tools query first.");
    return { tools: selected.map(entry => {
      this.load(entry!);
      return { name: entry!.name, description: entry!.description,
        inputSchema: z.toJSONSchema(z.object(entry!.shape), { target: "draft-7" }), annotations: entry!.annotations };
    }), next: "Tools are now registered. If your client does not refresh tools, use rover_call with these exact arguments." };
  }

  async invoke(name: string, args: unknown): Promise<CallToolResult> {
    const entry = this.entries.get(name);
    const error = (message: string): CallToolResult => ({ isError: true, content: [{ type: "text", text: message }] });
    if (!entry) return error("Unknown tool. Search with rover_tools query first. Routers cannot call themselves.");
    const parsed = await z.object(entry.shape).safeParseAsync(args ?? {});
    if (!parsed.success) {
      // Do not print invalid argument values, which may include credentials.
      return error(`Invalid arguments for ${name}; fields: ${[...new Set(parsed.error.issues.map(i => i.path.join(".") || "arguments"))].join(", ")}. Use rover_help tool="${name}".`);
    }
    return entry.run(parsed.data); // Same measured handler and license/error gates as direct calls.
  }
}
