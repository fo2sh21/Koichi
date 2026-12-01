import { indexServiceFor } from "../index/services.ts";
import { symbolsAt } from "../index/views.ts";
import type { ToolDef } from "./contracts.ts";
import { searchCorpusTool } from "./search_corpus.ts";

const MAX_LOOKUPS = 200;

export const searchCorpusSymbolsTool: ToolDef = {
  ...searchCorpusTool,
  version: "1.1.0",
  description: "Search workspace text for a literal or regex pattern, returning path, line, text, and the enclosing symbol handle for read_symbol.",
  run: async (args, ctx) => {
    const out = (await searchCorpusTool.run(args, ctx)) as { matches?: { path: string; line: number; text: string }[] };
    if (!ctx.stateDir || !Array.isArray(out?.matches) || out.matches.length === 0) return out;
    try {
      const head = out.matches.slice(0, MAX_LOOKUPS);
      const syms = await symbolsAt(indexServiceFor(ctx.projectRoot, ctx.stateDir), head);
      const matches = out.matches.map((m, i) => (syms[i] ? { ...m, symbol: syms[i] } : m));
      return { ...out, matches };
    } catch {
      return out;
    }
  },
};
