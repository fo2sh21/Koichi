import { z } from "zod";
import { canonicalJson } from "../core/jcs.ts";
import { sha256Hex } from "../core/state-dir.ts";
import { MAX_ADDED_DESCRIPTION } from "./added-tools.ts";
import { askUserTool } from "./ask_user.ts";
import { effectClassOf, type ToolDef } from "./contracts.ts";
import { currentTimeTool } from "./current_time.ts";
import { deletePathTool } from "./delete_path.ts";
import { editFileTool } from "./edit_file.ts";
import { ghTool } from "./gh.ts";
import { gitCommitTool } from "./git/git_commit.ts";
import { listDirTool } from "./list_dir.ts";
import { movePathTool } from "./move_path.ts";
import { readFileTool } from "./read_file.ts";
import { requestToolTool } from "./request_tool.ts";
import { requestToolsetTool } from "./request_toolset.ts";
import { runCmdTool } from "./run_cmd/index.ts";
import { searchCorpusTool } from "./search_corpus.ts";
import { todoTool } from "./todo.ts";
import { webFetchTool } from "./web_fetch.ts";
import { writeFileTool } from "./write_file.ts";

export interface ToolRegistry {
  readonly tools: ReadonlyMap<string, ToolDef>;
  readonly version: string;
  readonly byName: Readonly<Record<string, ToolDef>>;
  /** Callable by name but not in the model's list, in `tools` or in `version`. */
  readonly hidden?: (name: string) => ToolDef | undefined;
  /** Read-only lookup of all built-in tools for restore and rollback logs; never callable. */
  readonly known?: (name: string) => ToolDef | undefined;
}

const MAX_DESCRIPTION = 200;

// `.nullish()` legacy fields are advertised non-null: the gateway tolerates null, models are never offered it.
export function wireSchema(def: Pick<ToolDef, "inputSchema">): Record<string, unknown> {
  if (def.inputSchema.rawJsonSchema) return withoutDialect(def.inputSchema.rawJsonSchema);
  const json = z.toJSONSchema(def.inputSchema as z.ZodType, {
    override: (ctx) => {
      const node = ctx.jsonSchema as Record<string, unknown>;
      const anyOf = node.anyOf as Record<string, unknown>[] | undefined;
      if (!Array.isArray(anyOf) || anyOf.length !== 2) return;
      const nonNull = anyOf.filter((s) => s.type !== "null");
      if (nonNull.length !== 1) return;
      delete node.anyOf;
      Object.assign(node, nonNull[0]);
    },
  }) as Record<string, unknown>;
  return withoutDialect(json);
}

function withoutDialect(json: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _drop, ...rest } = json;
  return rest;
}

export function wireSchemaJcs(def: Pick<ToolDef, "inputSchema">): string {
  return canonicalJson(wireSchema(def));
}

function dialectOf(raw: Record<string, unknown>): string {
  const dialect = raw.$schema;
  if (dialect === undefined || (typeof dialect === "string" && /\/draft\/2020-12\/schema#?$/.test(dialect))) return "2020-12";
  if (typeof dialect === "string") {
    const older = /\/draft-(06|07)\/schema#?$/.exec(dialect);
    if (older) return `draft-${older[1]}`;
  }
  return String(dialect);
}

function fingerprintInput(def: ToolDef): Record<string, unknown> {
  return {
    name: def.name,
    version: def.version ?? "1.0.0",
    schemaVersion: def.schemaVersion,
    wireSchema: wireSchema(def),
    ...(def.inputSchema.rawJsonSchema ? { dialect: dialectOf(def.inputSchema.rawJsonSchema) } : {}),
    tier: def.tier,
    effectClass: effectClassOf(def),
    // Someone else wrote this text and the model acts on it, so a new wording is a new tool.
    ...(def.added ? { added: true, description: def.description } : {}),
  };
}

export function toolFingerprint(def: ToolDef): string {
  let fp = fingerprintCache.get(def);
  if (fp === undefined) {
    fp = sha256Hex(canonicalJson(fingerprintInput(def)));
    fingerprintCache.set(def, fp);
  }
  return fp;
}

// Assumes defs are never mutated after registration.
const fingerprintCache = new WeakMap<ToolDef, string>();

export function createRegistry(defs: readonly ToolDef[]): ToolRegistry {
  const map = new Map<string, ToolDef>();
  const hashed: unknown[] = [];
  for (const def of [...defs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (map.has(def.name)) throw new Error(`duplicate tool in registry: ${def.name}`);
    const maxDescription = def.added ? MAX_ADDED_DESCRIPTION : MAX_DESCRIPTION;
    if (typeof def.description !== "string" || def.description.length === 0 || def.description.length > maxDescription) {
      throw new Error(`tool ${def.name}: description must be 1..${maxDescription} chars`);
    }
    if (!Number.isInteger(def.schemaVersion) || def.schemaVersion < 1) {
      throw new Error(`tool ${def.name}: schemaVersion must be a positive integer`);
    }
    if (def.classify && (!def.classifyRange || def.classifyRange.length === 0)) {
      throw new Error(`tool ${def.name}: classify requires a non-empty classifyRange`);
    }
    if (!def.classify && def.classifyRange) {
      throw new Error(`tool ${def.name}: classifyRange requires classify`);
    }
    map.set(def.name, def);
    hashed.push(fingerprintInput(def));
  }
  const byName = Object.freeze(Object.fromEntries(map)) as Readonly<Record<string, ToolDef>>;
  return Object.freeze({ tools: map as ReadonlyMap<string, ToolDef>, version: sha256Hex(canonicalJson(hashed)), byName });
}

let defaultInstance: ToolRegistry | undefined;

export function defaultRegistry(): ToolRegistry {
  return (defaultInstance ??= createRegistry([
    askUserTool,
    currentTimeTool,
    readFileTool,
    writeFileTool,
    editFileTool,
    movePathTool,
    deletePathTool,
    runCmdTool,
    gitCommitTool,
    ghTool,
    webFetchTool,
    searchCorpusTool,
    listDirTool,
    todoTool,
    requestToolTool,
    requestToolsetTool,
  ]));
}

export function getTool(registry: ToolRegistry, name: string): ToolDef | undefined {
  return registry.tools.get(name) ?? registry.hidden?.(name);
}

/** Looks up a logged tool across active, hidden, and all built-in tools for restore/rollback. */
export function restoreTool(registry: ToolRegistry, name: string): ToolDef | undefined {
  return getTool(registry, name) ?? registry.known?.(name);
}

// Test-only; kernel code takes a registry through options.
export const tools: Readonly<Record<string, ToolDef>> = defaultRegistry().byName;
