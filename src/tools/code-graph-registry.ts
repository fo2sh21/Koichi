import type { EffectiveCodeGraph } from "../config/code-graph-config.ts";
import { CODE_GRAPH_TOOLS } from "./code_graph.ts";
import { listDirCompactTool } from "./list-dir-compact.ts";
import { makeReadFileRangeTool } from "./read-file-outline.ts";
import { createRegistry, defaultRegistry, type ToolRegistry } from "./registry.ts";
import type { ToolDef } from "./contracts.ts";
import { CONTEXT_TOOLS } from "./context.ts";
import { HISTORY_TOOLS } from "./history.ts";
import { noteDecisionTool } from "./note-decision.ts";
import { runScriptTool } from "./run_script.ts";
import { searchCorpusSymbolsPlainTool, searchCorpusSymbolsTool } from "./search-corpus-symbols.ts";

const built = new Map<string, ToolRegistry>();

type Shape = Pick<EffectiveCodeGraph, "enabled" | "outlineFirstRead"> & { tools?: boolean; relations?: boolean; definitions?: boolean; compactListDir?: boolean; codeMode?: boolean; historyTools?: boolean; ledger?: boolean; contextTools?: boolean };

export function codeGraphRegistry(cg: Shape | undefined): ToolRegistry {
  if (!cg?.enabled) return defaultRegistry();
  const tools = cg.tools ?? true;
  const outline = tools && cg.outlineFirstRead;
  const relations = tools && cg.relations !== false;
  const definitions = tools && cg.definitions === true;
  const compact = cg.compactListDir !== false;
  const script = cg.codeMode !== false;
  const history = cg.historyTools === true;
  const ledger = cg.ledger === true;
  const context = history && cg.contextTools === true;
  const key = `${tools ? "tools" : "ranges"}:${outline ? "outline" : "plain"}:${relations ? "rel" : "norel"}:${definitions ? "defs" : "nodefs"}:${compact ? "compact" : "list"}:${script ? "script" : "noscript"}${history ? ":history" : ""}${ledger ? ":ledger" : ""}${context ? ":context" : ""}`;
  let reg = built.get(key);
  if (!reg) {
    const readFile = makeReadFileRangeTool({ outline, symbols: tools, relations, definitions });
    const search = relations ? searchCorpusSymbolsTool : searchCorpusSymbolsPlainTool;
    const swap = (d: ToolDef): ToolDef =>
      d.name === "read_file" ? readFile : tools && d.name === "search_corpus" ? search : compact && d.name === "list_dir" ? listDirCompactTool : d;
    const base = [...defaultRegistry().tools.values()].map(swap);
    reg = createRegistry([...base, ...(tools ? CODE_GRAPH_TOOLS : []), ...(script ? [runScriptTool] : []), ...(history ? HISTORY_TOOLS : []), ...(context ? CONTEXT_TOOLS : []), ...(ledger ? [noteDecisionTool] : [])]);
    built.set(key, reg);
  }
  return reg;
}

export function codeGraphExecOpts(cg: EffectiveCodeGraph | undefined): { codeGraph?: EffectiveCodeGraph; registry?: ToolRegistry } {
  return cg?.enabled ? { codeGraph: cg, registry: codeGraphRegistry(cg) } : {};
}
