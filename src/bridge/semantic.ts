import { getActivePage } from "./lifecycle.js";
import { ariaSnapshot } from "./scan.js";
import { findSemantic, JevAbstentionError, type SemanticKind } from "../semantic.js";
import { checkJevSettings, jevSettings } from "../jev.js";

export async function findSemanticElement(query: string, kind: SemanticKind = "any", role?: string) {
  checkJevSettings(jevSettings());
  const page = await getActivePage();
  const url = page.url();
  const result = await findSemantic(query, kind, () => ariaSnapshot({ mode: "full", maxChars: 24_000 }), role);
  if (page !== await getActivePage() || page.url() !== url) {
    throw new JevAbstentionError("Page changed during semantic targeting; inspect the new page before acting.");
  }
  return result;
}

export async function resolveSemanticTarget(target: { id?: number; query?: string; selector?: string }, kind: SemanticKind, semantic?: boolean) {
  if (!semantic) return target;
  if (!target.query || target.id !== undefined || target.selector) throw new Error("semantic=true requires query only, without id/selector.");
  const result = await findSemanticElement(target.query, kind);
  if (result.status !== "matched" || !result.candidate) {
    throw new JevAbstentionError(`Semantic target ${result.status}; no action taken. Use rover_find/rover_scan. ${JSON.stringify(result)}`);
  }
  return { id: result.candidate.id };
}
