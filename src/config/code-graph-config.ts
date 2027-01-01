import { UNSAFE_KEYS } from "./pricing-config.ts";

export interface LspServerConfig {
  enabled?: boolean;
  command?: string[];
}

export interface CodeGraphConfig {
  enabled?: boolean;
  tools?: boolean;
  navTools?: boolean;
  repoMap?: boolean;
  outlineFirstRead?: boolean;
  relations?: boolean;
  definitions?: boolean;
  seenReads?: boolean;
  compactListDir?: boolean;
  historyTools?: boolean;
  ledger?: boolean;
  autoPin?: boolean;
  contextTools?: boolean;
  staleReads?: boolean;
  carryReads?: boolean;
  foldRanges?: boolean;
  listCheck?: boolean;
  cleanFailures?: boolean;
  breakPoints?: boolean;
  lsp?: { enabled?: boolean; maxServers?: number; servers?: Record<string, LspServerConfig> };
}

export interface CodeModeConfig {
  enabled?: boolean;
}

export interface EffectiveCodeGraph {
  enabled: boolean;
  tools?: false;
  navTools?: false;
  dependents?: true;
  repoMap: boolean;
  outlineFirstRead: boolean;
  relations?: false;
  definitions?: true;
  seenReads?: false;
  compactListDir?: false;
  historyTools?: true;
  ledger?: true;
  autoPin?: true;
  contextTools?: true;
  staleReads?: true;
  carryReads?: true;
  foldRanges?: true;
  listCheck?: true;
  cleanFailures?: true;
  breakPoints?: true;
  lsp: { enabled: boolean; maxServers?: number; servers: Record<string, LspServerConfig> };
  codeMode: boolean;
}

function asObject(path: string, key: string, raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`operator config ${path}: ${key} must be an object`);
  }
  return raw as Record<string, unknown>;
}

function asBool(path: string, key: string, raw: unknown): boolean {
  if (typeof raw !== "boolean") throw new Error(`operator config ${path}: ${key} must be a boolean`);
  return raw;
}

function parseServers(path: string, raw: unknown, warnings: string[]): Record<string, LspServerConfig> {
  const servers: Record<string, LspServerConfig> = {};
  for (const [name, entry] of Object.entries(asObject(path, "codeGraph.lsp.servers", raw))) {
    if (UNSAFE_KEYS.has(name)) throw new Error(`operator config ${path}: codeGraph.lsp.servers.${name} is not allowed`);
    const key = `codeGraph.lsp.servers.${name}`;
    const stored: LspServerConfig = {};
    for (const [field, value] of Object.entries(asObject(path, key, entry))) {
      if (field === "enabled") stored.enabled = asBool(path, `${key}.enabled`, value);
      else if (field === "command") {
        if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === "string" && v.length > 0)) {
          throw new Error(`operator config ${path}: ${key}.command must be a non-empty array of strings`);
        }
        stored.command = [...value];
      } else warnings.push(`operator config ${path}: unknown key "${key}.${field}" ignored`);
    }
    servers[name] = stored;
  }
  return servers;
}

type BoolField = "enabled" | "tools" | "navTools" | "repoMap" | "outlineFirstRead" | "relations" | "definitions" | "seenReads" | "compactListDir" | "historyTools" | "ledger" | "contextTools" | "autoPin" | "staleReads" | "carryReads" | "foldRanges" | "listCheck" | "cleanFailures" | "breakPoints";
const BOOL_FIELDS = new Set<string>(["enabled", "tools", "navTools", "repoMap", "outlineFirstRead", "relations", "definitions", "seenReads", "compactListDir", "historyTools", "ledger", "contextTools", "autoPin", "staleReads", "carryReads", "foldRanges", "listCheck", "cleanFailures", "breakPoints"]);

export function parseCodeGraph(path: string, raw: unknown, warnings: string[]): CodeGraphConfig {
  const out: CodeGraphConfig = {};
  for (const [field, value] of Object.entries(asObject(path, "codeGraph", raw))) {
    if (BOOL_FIELDS.has(field)) {
      out[field as BoolField] = asBool(path, `codeGraph.${field}`, value);
    } else if (field === "lsp") {
      const lsp: NonNullable<CodeGraphConfig["lsp"]> = {};
      for (const [lf, lv] of Object.entries(asObject(path, "codeGraph.lsp", value))) {
        if (lf === "enabled") lsp.enabled = asBool(path, "codeGraph.lsp.enabled", lv);
        else if (lf === "maxServers") {
          if (typeof lv === "number" && Number.isSafeInteger(lv) && lv >= 1) lsp.maxServers = lv;
          else warnings.push(`operator config ${path}: codeGraph.lsp.maxServers must be a whole number of 1 or more, ignored`);
        } else if (lf === "servers") lsp.servers = parseServers(path, lv, warnings);
        else warnings.push(`operator config ${path}: unknown key "codeGraph.lsp.${lf}" ignored`);
      }
      out.lsp = lsp;
    } else warnings.push(`operator config ${path}: unknown key "codeGraph.${field}" ignored`);
  }
  return out;
}

export function parseCodeMode(path: string, raw: unknown, warnings: string[]): CodeModeConfig {
  const out: CodeModeConfig = {};
  for (const [field, value] of Object.entries(asObject(path, "codeMode", raw))) {
    if (field === "enabled") out.enabled = asBool(path, "codeMode.enabled", value);
    else warnings.push(`operator config ${path}: unknown key "codeMode.${field}" ignored`);
  }
  return out;
}

export function mergeCodeGraph(base: CodeGraphConfig | undefined, layer: CodeGraphConfig): CodeGraphConfig {
  const out: CodeGraphConfig = { ...base, ...layer };
  if (base?.lsp !== undefined || layer.lsp !== undefined) {
    const servers = { ...base?.lsp?.servers };
    for (const [name, s] of Object.entries(layer.lsp?.servers ?? {})) {
      if (!UNSAFE_KEYS.has(name)) servers[name] = { ...servers[name], ...s };
    }
    out.lsp = { ...base?.lsp, ...layer.lsp, servers };
  }
  if (base?.enabled === false && layer.enabled === true) {
    out.lsp = { ...out.lsp, enabled: false };
  }
  return out;
}

export function stripProjectOnlyUnsafe(cfg: CodeGraphConfig, path: string, warnings: string[]): CodeGraphConfig {
  const lsp = cfg.lsp;
  if (lsp === undefined) return cfg;
  const nextLsp: NonNullable<CodeGraphConfig["lsp"]> = {};
  if (lsp.enabled === false) nextLsp.enabled = false;
  else if (lsp.enabled === true) {
    warnings.push(`operator config ${path}: codeGraph.lsp.enabled: true is only read from the user file, ignored`);
  }
  if (lsp.maxServers !== undefined) {
    warnings.push(`operator config ${path}: codeGraph.lsp.maxServers is only read from the user file, ignored`);
  }
  if (lsp.servers !== undefined) {
    const kept: Record<string, LspServerConfig> = {};
    for (const [name, s] of Object.entries(lsp.servers)) {
      const { command, enabled, ...rest } = s;
      if (command !== undefined) warnings.push(`operator config ${path}: codeGraph.lsp.servers.${name}.command is only read from the user file, ignored`);
      if (enabled === true) {
        warnings.push(`operator config ${path}: codeGraph.lsp.servers.${name}.enabled: true is only read from the user file, ignored`);
      }
      if (enabled === false) kept[name] = { ...rest, enabled: false };
    }
    if (Object.keys(kept).length > 0) nextLsp.servers = kept;
  }
  return { ...cfg, lsp: nextLsp };
}

export function effectiveCodeGraph(graph: CodeGraphConfig | undefined, mode: CodeModeConfig | undefined): EffectiveCodeGraph {
  const enabled = graph?.enabled ?? true;
  const tools = enabled && (graph?.tools ?? true);
  const nav = tools && (graph?.navTools ?? graph?.repoMap === true);
  return {
    enabled,
    ...(tools || !enabled ? {} : { tools: false as const }),
    ...(tools && !nav ? { navTools: false as const } : {}),
    ...(tools && graph?.navTools === true ? { dependents: true as const } : {}),
    repoMap: nav && (graph?.repoMap ?? false),
    outlineFirstRead: tools && (graph?.outlineFirstRead ?? true),
    ...(tools && graph?.relations === false ? { relations: false as const } : {}),
    ...(tools && graph?.definitions === true ? { definitions: true as const } : {}),
    ...(enabled && graph?.seenReads === false ? { seenReads: false as const } : {}),
    ...(enabled && graph?.compactListDir === false ? { compactListDir: false as const } : {}),
    ...(enabled && graph?.historyTools !== false ? { historyTools: true as const } : {}),
    ...(enabled && graph?.ledger !== false ? { ledger: true as const } : {}),
    ...(enabled && graph?.ledger !== false && graph?.autoPin === true ? { autoPin: true as const } : {}),
    ...(enabled && graph?.historyTools !== false && graph?.contextTools !== false ? { contextTools: true as const } : {}),
    ...(enabled && graph?.staleReads === true ? { staleReads: true as const } : {}),
    ...(enabled && graph?.carryReads === true ? { carryReads: true as const } : {}),
    ...(enabled && graph?.foldRanges === true ? { foldRanges: true as const } : {}),
    ...(enabled && graph?.listCheck === true ? { listCheck: true as const } : {}),
    ...(enabled && graph?.cleanFailures === true ? { cleanFailures: true as const } : {}),
    ...(enabled && graph?.breakPoints === true ? { breakPoints: true as const } : {}),
    lsp: { enabled: enabled && (graph?.lsp?.enabled ?? true), ...(graph?.lsp?.maxServers !== undefined ? { maxServers: graph.lsp.maxServers } : {}), servers: graph?.lsp?.servers ?? {} },
    codeMode: mode?.enabled ?? true,
  };
}
