import { isAbsolute } from "node:path";
import { renderUsages, usagesOf } from "../index/relations.ts";
import { indexServiceFor } from "../index/services.ts";
import { symbolsAt } from "../index/views.ts";
import type { ToolDef } from "./contracts.ts";
import { searchCorpusTool } from "./search_corpus.ts";

const MAX_LOOKUPS = 200;
const IDENT = /^[A-Za-z_$][\w$]{2,}$/;

export function identifierOf(args: { pattern?: unknown; path?: unknown }): string | null {
  if (typeof args.pattern !== "string") return null;
  if (typeof args.path === "string" && (isAbsolute(args.path) || args.path.split(/[\\/]/).includes(".."))) return null;
  const p = args.pattern.replace(/^\\b/, "").replace(/\\b$/, "").replace(/\\?\($/, "");
  return IDENT.test(p) ? p : null;
}

function makeSearchCorpusSymbolsTool(relations: boolean): ToolDef {
  return {
    ...searchCorpusTool,
    version: relations ? "1.2.0" : "1.1.0",
    description: relations
      ? "Search workspace text for a literal or regex pattern, returning path, line, text, and the enclosing symbol handle for read_symbol. An exact symbol name also returns its definition, callers and tests."
      : "Search workspace text for a literal or regex pattern, returning path, line, text, and the enclosing symbol handle for read_symbol.",
    run: async (args, ctx) => {
      const out = (await searchCorpusTool.run(args, ctx)) as { matches?: { path: string; line: number; text: string }[] };
      if (!ctx.stateDir || !Array.isArray(out?.matches) || out.matches.length === 0) return out;
      try {
        const svc = indexServiceFor(ctx.projectRoot, ctx.stateDir);
        const syms = await symbolsAt(svc, out.matches.slice(0, MAX_LOOKUPS));
        const matches = out.matches.map((m, i) => (syms[i] ? { ...m, symbol: syms[i] } : m));
        const name = relations ? identifierOf(args as { pattern?: unknown; path?: unknown }) : null;
        const u = name ? await usagesOf(svc, name) : null;
        return u ? { usages: renderUsages(u), ...out, matches } : { ...out, matches };
      } catch {
        return out;
      }
    },
  };
}

export const searchCorpusSymbolsTool = makeSearchCorpusSymbolsTool(true);
export const searchCorpusSymbolsPlainTool = makeSearchCorpusSymbolsTool(false);
