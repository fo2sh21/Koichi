import type { EffectiveCodeGraph } from "../config/code-graph-config.ts";
import { assertNoNameClash } from "./added-tools.ts";
import { CODE_GRAPH_TOOLS, dependentsTool } from "./code_graph.ts";
import { CONTEXT_TOOLS } from "./context.ts";
import type { ToolDef } from "./contracts.ts";
import { HISTORY_TOOLS } from "./history.ts";
import { listDirCompactTool } from "./list-dir-compact.ts";
import { noteDecisionTool } from "./note-decision.ts";
import { makeReadFileRangeTool } from "./read-file-outline.ts";
import { createRegistry, defaultRegistry, type ToolRegistry } from "./registry.ts";
import { runScriptTool } from "./run_script.ts";
import { searchCorpusSymbols } from "./search-corpus-symbols.ts";
import { skillTool } from "./skill.ts";
import { guideTool } from "./guide.ts";
import { MCP_BRIDGE_TOOLS, mcpCallTool, mcpSearchTool } from "./mcp-bridge.ts";
import type { McpSet } from "../mcp/types.ts";
import { TOOLSETS } from "./toolsets.ts";

export type CodeGraphShape = Pick<EffectiveCodeGraph, "enabled" | "outlineFirstRead"> & {
  tools?: boolean;
  navTools?: boolean;
  dependents?: boolean;
  relations?: boolean;
  definitions?: boolean;
  compactListDir?: boolean;
  codeMode?: boolean;
  historyTools?: boolean;
  ledger?: boolean;
  contextTools?: boolean;
};

/** Every registry a daemon or CLI process hands out comes from its one catalog. */
export interface ToolCatalog {
  readonly base: ToolRegistry;
  /** Every tool name any registry from this catalog can offer. */
  readonly knownTools: ReadonlySet<string>;
  forCodeGraph(cg: CodeGraphShape | undefined): ToolRegistry;
  withSkill(baseRegistry: ToolRegistry, enabled: boolean): ToolRegistry;
  withGuide(baseRegistry: ToolRegistry, enabled: boolean): ToolRegistry;
  withMcp(baseRegistry: ToolRegistry, mcp: McpSet | undefined): ToolRegistry;
}

function keepHidden(from: ToolRegistry, next: ToolRegistry): ToolRegistry {
  return from.hidden ? Object.freeze({ ...next, hidden: from.hidden }) : next;
}

class KnownToolSet extends Set<string> {
  private readonly extra: Set<string>;

  constructor(names: Iterable<string>, extra: Iterable<string>) {
    super(names);
    this.extra = new Set(extra);
  }

  override has(value: string): boolean {
    return super.has(value) || this.extra.has(value);
  }
}

export function createToolCatalog(builtIn: ToolRegistry, added: readonly ToolDef[] = []): ToolCatalog {
  if (added.length === 0) return catalogOf(builtIn);
  const toolsetNames = Object.values(TOOLSETS).flatMap((set) => set.tools.map((t) => t.name));
  const mcpBridgeNames = MCP_BRIDGE_TOOLS.map((tool) => tool.name);
  assertNoNameClash([...catalogOf(builtIn).knownTools, ...mcpBridgeNames, ...toolsetNames], added);
  return catalogOf(keepHidden(builtIn, createRegistry([...builtIn.tools.values(), ...added])));
}

function catalogOf(base: ToolRegistry): ToolCatalog {
  const built = new Map<string, ToolRegistry>();
  const withSkills = new WeakMap<ToolRegistry, ToolRegistry>();
  const withGuides = new WeakMap<ToolRegistry, ToolRegistry>();
  const withMcpBridges = new WeakMap<ToolRegistry, ToolRegistry>();
  let known: ReadonlySet<string> | undefined;
  const catalog: ToolCatalog = {
    base,
    get knownTools() {
      return (known ??= new KnownToolSet(
        [...base.tools.keys(), ...catalog.forCodeGraph(EVERY_TOOL).tools.keys(), skillTool.name, guideTool.name],
        [mcpSearchTool.name, mcpCallTool.name],
      ));
    },
    withSkill(baseRegistry, enabled) {
      if (!enabled || baseRegistry.tools.has(skillTool.name)) return baseRegistry;
      let reg = withSkills.get(baseRegistry);
      if (!reg) {
        reg = keepHidden(baseRegistry, createRegistry([...baseRegistry.tools.values(), skillTool]));
        withSkills.set(baseRegistry, reg);
      }
      return reg;
    },
    withGuide(baseRegistry, enabled) {
      if (!enabled || baseRegistry.tools.has(guideTool.name)) return baseRegistry;
      let reg = withGuides.get(baseRegistry);
      if (!reg) {
        reg = keepHidden(baseRegistry, createRegistry([...baseRegistry.tools.values(), guideTool]));
        withGuides.set(baseRegistry, reg);
      }
      return reg;
    },
    withMcp(baseRegistry, mcp) {
      if (!mcp || mcp.items().length === 0) return baseRegistry;
      let bridged = withMcpBridges.get(baseRegistry);
      if (!bridged) {
        const missing = MCP_BRIDGE_TOOLS.filter((tool) => !baseRegistry.tools.has(tool.name));
        bridged = missing.length === 0 ? baseRegistry : createRegistry([...baseRegistry.tools.values(), ...missing]);
        withMcpBridges.set(baseRegistry, bridged);
      }
      const baseHidden = baseRegistry.hidden;
      const hidden = (name: string): ToolDef | undefined => baseHidden?.(name) ?? mcp.lookup(name);
      const shown = mcp.shownInFull();
      if (shown.length === 0) {
        return Object.freeze({
          ...bridged,
          hidden,
        });
      }
      const map = new Map(bridged.tools);
      for (const def of shown) {
        if (!map.has(def.name)) map.set(def.name, def);
      }
      const byName = Object.freeze(Object.fromEntries(map)) as Readonly<Record<string, ToolDef>>;
      return Object.freeze({
        tools: map as ReadonlyMap<string, ToolDef>,
        version: bridged.version,
        byName,
        hidden,
      });
    },
    forCodeGraph(cg) {
      if (!cg?.enabled) return base;
      const tools = cg.tools ?? true;
      const nav = tools && cg.navTools !== false;
      const dependents = nav && cg.dependents === true;
      const outline = tools && cg.outlineFirstRead;
      const relations = tools && cg.relations !== false;
      const definitions = tools && cg.definitions === true;
      const compact = cg.compactListDir !== false;
      const script = cg.codeMode !== false;
      const history = cg.historyTools === true;
      const ledger = cg.ledger === true;
      const context = history && cg.contextTools === true;
      const key = `${nav ? "tools" : tools ? "nonav" : "ranges"}:${outline ? "outline" : "plain"}:${relations ? "rel" : "norel"}:${definitions ? "defs" : "nodefs"}:${compact ? "compact" : "list"}:${script ? "script" : "noscript"}${history ? ":history" : ""}${ledger ? ":ledger" : ""}${context ? ":context" : ""}${dependents ? ":deps" : ""}`;
      let reg = built.get(key);
      if (!reg) {
        const readFile = makeReadFileRangeTool({ outline, symbols: tools, nav, relations, definitions });
        const search = searchCorpusSymbols({ relations, nav });
        const swap = (d: ToolDef): ToolDef =>
          d.name === "read_file" ? readFile : tools && d.name === "search_corpus" ? search : compact && d.name === "list_dir" ? listDirCompactTool : d;
        const swapped = [...base.tools.values()].map(swap);
        reg = keepHidden(base, createRegistry([...swapped, ...(nav ? CODE_GRAPH_TOOLS : []), ...(dependents ? [dependentsTool] : []), ...(script ? [runScriptTool] : []), ...(history ? HISTORY_TOOLS : []), ...(context ? CONTEXT_TOOLS : []), ...(ledger ? [noteDecisionTool] : [])]));
        built.set(key, reg);
      }
      return reg;
    },
  };
  return catalog;
}

const EVERY_TOOL: CodeGraphShape = { enabled: true, outlineFirstRead: true, tools: true, navTools: true, dependents: true, codeMode: true, historyTools: true, contextTools: true, ledger: true };

let defaultCatalogInstance: ToolCatalog | undefined;

/** Composition roots and tests only; kernel and daemon code take the catalog they were given. */
export function defaultCatalog(): ToolCatalog {
  return (defaultCatalogInstance ??= createToolCatalog(defaultRegistry()));
}
