import type { PermCategory } from "./categories.ts";
import type { PermMode, PermTable, PermValue } from "./decide.ts";

export type PartialPermTable = {
  [M in PermMode]?: {
    [C in PermCategory]?: PermValue;
  };
};

export type PermSource = "default" | "global" | "project";

export interface MergedPermissions {
  table: PermTable;
  source: Record<PermMode, Record<PermCategory, PermSource>>;
  fewerStops?: true;
}

const MODES: readonly PermMode[] = ["plan", "build", "smart", "auto"];
export const PERM_MODES: readonly PermMode[] = MODES;

const CATEGORIES: readonly PermCategory[] = [
  "readProject",
  "writeProject",
  "irreversible",
  "readOutside",
  "writeOutside",
  "cmdReadOnly",
  "cmd",
  "cmdRisky",
  "network",
  "publish",
  "system",
  "harnessConfig",
];
export const PERM_CATEGORIES: readonly PermCategory[] = CATEGORIES;

const VALUES: ReadonlySet<string> = new Set(["allow", "ask", "deny", "review"]);

export function parsePermissions(raw: unknown, source: string): PartialPermTable {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${source}: permissions must be an object`);
  }
  const out: PartialPermTable = {};
  for (const [mode, cats] of Object.entries(raw as Record<string, unknown>)) {
    if (!MODES.includes(mode as PermMode)) {
      throw new Error(`${source}: unknown permissions mode "${mode}"`);
    }
    if (typeof cats !== "object" || cats === null || Array.isArray(cats)) {
      throw new Error(`${source}: permissions.${mode} must be an object`);
    }
    for (const [cat, value] of Object.entries(cats as Record<string, unknown>)) {
      if (!CATEGORIES.includes(cat as PermCategory)) {
        throw new Error(`${source}: unknown permissions category "${mode}.${cat}"`);
      }
      let normalized: PermValue;
      if (value === true) normalized = "allow";
      else if (value === false) normalized = "deny";
      else if (typeof value === "string" && VALUES.has(value)) normalized = value as PermValue;
      else throw new Error(`${source}: invalid permissions value for "${mode}.${cat}"`);
      (out[mode as PermMode] ??= {})[cat as PermCategory] = normalized;
    }
  }
  return out;
}

export function mergePermissions(
  defaults: PermTable,
  global?: PartialPermTable,
  project?: PartialPermTable,
): MergedPermissions {
  const table = {} as PermTable;
  const source = {} as Record<PermMode, Record<PermCategory, PermSource>>;
  for (const mode of MODES) {
    table[mode] = {} as Record<PermCategory, PermValue>;
    source[mode] = {} as Record<PermCategory, PermSource>;
    for (const cat of CATEGORIES) {
      const fromProject = project?.[mode]?.[cat];
      if (fromProject !== undefined) {
        table[mode][cat] = fromProject;
        source[mode][cat] = "project";
        continue;
      }
      const fromGlobal = global?.[mode]?.[cat];
      if (fromGlobal !== undefined) {
        table[mode][cat] = fromGlobal;
        source[mode][cat] = "global";
        continue;
      }
      table[mode][cat] = defaults[mode][cat];
      source[mode][cat] = "default";
    }
  }
  return { table, source };
}
