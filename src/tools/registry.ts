import { z } from "zod";
import { canonicalJson } from "../core/jcs.ts";
import { sha256Hex } from "../core/state-dir.ts";
import { effectClassOf, type ToolDef } from "./contracts.ts";
import { readFileTool } from "./read_file.ts";
import { writeFileTool } from "./write_file.ts";

/**
 * An immutable, per-run set of tools. `version` hashes everything that changes what a tool
 * accepts or what the policy thinks it does, so a run pinned to one version can tell when the
 * live registry differs.
 */
export interface ToolRegistry {
  readonly tools: ReadonlyMap<string, ToolDef>;
  readonly version: string;
  /** Plain-record view (same defs), for code that indexes by name. */
  readonly byName: Readonly<Record<string, ToolDef>>;
}

const MAX_DESCRIPTION = 200;

/**
 * The tool's argument JSON Schema as providers receive it (no `$schema` marker). A field the
 * schema accepts as null for legacy reasons (`.nullish()`) is advertised by its non-null shape:
 * null stays tolerated at the gateway but is never offered to a model.
 */
export function wireSchema(def: Pick<ToolDef, "inputSchema">): Record<string, unknown> {
  const json = z.toJSONSchema(def.inputSchema, {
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
  const { $schema: _drop, ...rest } = json;
  return rest;
}

/** RFC 8785 bytes of `wireSchema(def)`; locked by a golden test. */
export function wireSchemaJcs(def: Pick<ToolDef, "inputSchema">): string {
  return canonicalJson(wireSchema(def));
}

/** What `version` and `toolFingerprint` hash for one tool. */
function fingerprintInput(def: ToolDef): Record<string, unknown> {
  return {
    name: def.name,
    version: def.version ?? "1.0.0",
    schemaVersion: def.schemaVersion,
    wireSchema: wireSchema(def),
    tier: def.tier,
    effectClass: effectClassOf(def),
  };
}

/**
 * sha256 of one tool's JCS identity (name, version, schemaVersion, wire schema, tier, effect).
 * A paused run compares these only for the tools it uses, so adding a tool never breaks it.
 */
export function toolFingerprint(def: ToolDef): string {
  let fp = fingerprintCache.get(def);
  if (fp === undefined) {
    fp = sha256Hex(canonicalJson(fingerprintInput(def)));
    fingerprintCache.set(def, fp);
  }
  return fp;
}

/** Defs are treated as immutable once registered; parity runs per step, so cache per def. */
const fingerprintCache = new WeakMap<ToolDef, string>();

export function createRegistry(defs: readonly ToolDef[]): ToolRegistry {
  const map = new Map<string, ToolDef>();
  const hashed: unknown[] = [];
  for (const def of [...defs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (map.has(def.name)) throw new Error(`duplicate tool in registry: ${def.name}`);
    if (typeof def.description !== "string" || def.description.length === 0 || def.description.length > MAX_DESCRIPTION) {
      throw new Error(`tool ${def.name}: description must be 1..${MAX_DESCRIPTION} chars`);
    }
    if (!Number.isInteger(def.schemaVersion) || def.schemaVersion < 1) {
      throw new Error(`tool ${def.name}: schemaVersion must be a positive integer`);
    }
    map.set(def.name, def);
    hashed.push(fingerprintInput(def));
  }
  const byName = Object.freeze(Object.fromEntries(map)) as Readonly<Record<string, ToolDef>>;
  return Object.freeze({ tools: map as ReadonlyMap<string, ToolDef>, version: sha256Hex(canonicalJson(hashed)), byName });
}

let defaultInstance: ToolRegistry | undefined;

/** read_file + write_file. Memoized: every caller gets the same instance. */
export function defaultRegistry(): ToolRegistry {
  return (defaultInstance ??= createRegistry([readFileTool, writeFileTool]));
}

export function getTool(registry: ToolRegistry, name: string): ToolDef | undefined {
  return registry.tools.get(name);
}

/**
 * Test convenience only (M0.2 transition): the default registry as a record.
 * Kernel code takes a `ToolRegistry` through options instead. Deleted at the end of M0.
 */
export const tools: Readonly<Record<string, ToolDef>> = defaultRegistry().byName;
