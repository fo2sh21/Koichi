import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_DIR } from "../core/app-name.ts";
import { userConfigPathForState } from "../core/user-config-path.ts";
import {
  HOOK_DEFAULT_TIMEOUT_MS,
  HOOK_JOBS,
  HOOK_MAX_TIMEOUT_MS,
  JANITOR_MOMENTS,
  NOTIFY_MOMENTS,
  type BrokenHook,
  type HookConfig,
  type HookDefinition,
  type HookJob,
} from "../hooks/types.ts";
import { codeSettingError } from "../outside/env-paths.ts";
import { OUTSIDE_ITEM_NAME, OUTSIDE_NAME_MAX, outsideItem, type OutsideItem, type OutsideLayer } from "../outside/item.ts";
import { MCP_NAME_SEPARATOR } from "../mcp/types.ts";
import { parseJsonc } from "./jsonc.ts";
import { localConfigPath, projectConfigPath } from "./operator.ts";
import { UNSAFE_KEYS } from "./pricing-config.ts";
import { resolveProjectConfig } from "./trust.ts";

export interface ReadHookConfigOptions {
  readonly projectRoot: string;
  readonly stateDir: string;
}

export interface UnusableHookLayer {
  readonly layer: OutsideLayer;
  readonly path: string;
  readonly reason: string;
}

export interface ReadHookConfigResult extends HookConfig {
  readonly unusable: readonly UnusableHookLayer[];
}

interface ParsedLayer {
  readonly path: string;
  readonly hooks: HookDefinition[];
  readonly broken: BrokenHook[];
  readonly entries: number;
}

function unsafeName(name: string): boolean {
  return UNSAFE_KEYS.has(name) || Object.hasOwn(Object.prototype, name);
}

const ALL_KEYS = new Set(["job", "command", "args", "env", "code", "script", "on", "tools", "timeoutSeconds"]);
const JOB_KEYS: Readonly<Record<HookJob, ReadonlySet<string>>> = {
  notify: new Set(["job", "command", "args", "env", "code", "on", "timeoutSeconds"]),
  bodyguard: new Set(["job", "command", "args", "env", "code", "tools", "timeoutSeconds"]),
  janitor: new Set(["job", "command", "args", "env", "code", "on", "timeoutSeconds"]),
  "auto-approve": new Set(["job", "script", "tools"]),
};
const DEFAULT_ON: Readonly<Record<"notify" | "janitor", readonly string[]>> = {
  notify: NOTIFY_MOMENTS,
  janitor: ["edit"],
};

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

const HOOK_TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/;

function isValidHookToolName(entry: string): boolean {
  if (HOOK_TOOL_NAME_RE.test(entry)) return true;
  if (/[\x00-\x1f\x7f\s]/.test(entry)) return false;
  const sep = entry.indexOf(MCP_NAME_SEPARATOR);
  if (sep <= 0) return false;
  const server = entry.slice(0, sep);
  const tool = entry.slice(sep + MCP_NAME_SEPARATOR.length);
  if (tool.length === 0) return false;
  return !unsafeName(server) && OUTSIDE_ITEM_NAME.test(server) && server.length <= OUTSIDE_NAME_MAX["mcp-server"];
}

function parseHookEntry(
  name: string,
  rawEntry: unknown,
  path: string,
  layer: OutsideLayer,
  projectRoot: string | undefined,
  broken: BrokenHook[],
  warnings: string[],
): HookDefinition | null {
  const where = `hook ${JSON.stringify(name)} in ${path}`;
  const reject = (error: string): null => {
    broken.push({ name, layer, definedIn: path, error });
    return null;
  };
  if (unsafeName(name) || !OUTSIDE_ITEM_NAME.test(name) || name.length > OUTSIDE_NAME_MAX.hook) {
    return reject(`${where}: the name may hold only lowercase letters, digits and single hyphens, at most ${OUTSIDE_NAME_MAX.hook}`);
  }
  if (!isPlainObject(rawEntry)) return reject(`${where}: must be an object`);
  const rawJob = rawEntry["job"];
  if (typeof rawJob !== "string" || !(HOOK_JOBS as readonly string[]).includes(rawJob)) {
    return reject(`${where}: job must be one of notify, bodyguard, janitor or auto-approve`);
  }
  const job = rawJob as HookJob;
  for (const key of Object.keys(rawEntry)) {
    if (JOB_KEYS[job].has(key)) continue;
    if (ALL_KEYS.has(key)) return reject(`${where}: ${key} is not allowed for the ${job} job`);
    return reject(`${where}: unknown key "${key}"`);
  }
  if (job === "auto-approve") {
    if (rawEntry["script"] === undefined) return reject(`${where}: script is required for an auto-approve hook`);
  } else if (rawEntry["command"] === undefined) {
    return reject(`${where}: command is required for the ${job} job`);
  }
  let on: string[] = [];
  if (job === "notify" || job === "janitor") {
    const moments = job === "notify" ? NOTIFY_MOMENTS : JANITOR_MOMENTS;
    const rawOn = rawEntry["on"];
    if (rawOn === undefined) on = [...DEFAULT_ON[job]];
    else {
      if (
        !Array.isArray(rawOn) ||
        rawOn.length === 0 ||
        rawOn.some((entry) => typeof entry !== "string" || !(moments as readonly string[]).includes(entry))
      ) {
        return reject(`${where}: on must list one or more of ${moments.join(", ")} for a ${job} hook`);
      }
      on = [...(rawOn as string[])];
    }
  }
  let tools: string[] | null = null;
  if (job === "bodyguard" || job === "auto-approve") {
    const rawTools = rawEntry["tools"];
    if (rawTools !== undefined) {
      if (!Array.isArray(rawTools) || rawTools.some((entry) => typeof entry !== "string" || entry.length === 0 || /[\0\r\n]/.test(entry))) {
        return reject(`${where}: tools must be a list of tool names`);
      }
      tools = [...(rawTools as string[])];
      for (const entry of tools) {
        if (!isValidHookToolName(entry)) {
          warnings.push(`${where}: tool ${JSON.stringify(entry)} is not a lowercase tool name or MCP tool name (<server>${MCP_NAME_SEPARATOR}<tool>); check the spelling`);
        }
      }
    }
  }
  let timeoutMs = HOOK_DEFAULT_TIMEOUT_MS[job];
  if (job === "notify" || job === "bodyguard" || job === "janitor") {
    const rawTimeout = rawEntry["timeoutSeconds"];
    if (rawTimeout !== undefined) {
      const maxSeconds = HOOK_MAX_TIMEOUT_MS / 1000;
      if (typeof rawTimeout !== "number" || !Number.isInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > maxSeconds) {
        return reject(`${where}: timeoutSeconds must be a whole number from 1 to ${maxSeconds}`);
      }
      timeoutMs = rawTimeout * 1000;
    }
  }
  if (rawEntry["code"] !== undefined) {
    const bad = codeSettingError(rawEntry["code"]);
    if (bad) return reject(`${where}: ${bad}`);
  }
  let item: OutsideItem;
  try {
    const source = layer === "user" ? { layer, definedIn: path } : { layer, definedIn: path, projectRoot: projectRoot! };
    item = outsideItem("hook", name, rawEntry, source);
  } catch (e) {
    return reject(e instanceof Error ? e.message : String(e));
  }
  return Object.freeze({
    item,
    job,
    on: Object.freeze([...on]),
    tools: tools === null ? null : Object.freeze([...tools]),
    timeoutMs,
  });
}

function parseLayer(
  path: string,
  text: string,
  layer: OutsideLayer,
  projectRoot: string | undefined,
  warnings: string[],
  unusable: UnusableHookLayer[],
): ParsedLayer | null {
  let value: unknown;
  try {
    value = parseJsonc(text);
  } catch {
    warnings.push(`operator config ${path}: invalid JSON, ignored`);
    unusable.push({ layer, path, reason: "invalid JSON" });
    return null;
  }
  if (!isPlainObject(value)) {
    warnings.push(`operator config ${path}: must be a JSON object, ignored`);
    unusable.push({ layer, path, reason: "must be a JSON object" });
    return null;
  }
  if (!Object.hasOwn(value, "hooks")) return null;
  const rawHooks = value["hooks"];
  if (!isPlainObject(rawHooks)) {
    warnings.push(`operator config ${path}: hooks must be an object, ignored`);
    unusable.push({ layer, path, reason: "hooks must be an object" });
    return null;
  }
  const hooks: HookDefinition[] = [];
  const broken: BrokenHook[] = [];
  let entries = 0;
  for (const [name, rawEntry] of Object.entries(rawHooks)) {
    entries++;
    const parsed = parseHookEntry(name, rawEntry, path, layer, projectRoot, broken, warnings);
    if (parsed) hooks.push(parsed);
  }
  return { path, hooks, broken, entries };
}

function readUserFile(path: string, warnings: string[], unusable: UnusableHookLayer[]): ParsedLayer | null {
  if (!existsSync(path)) return null;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    warnings.push(`operator config ${path}: could not be read, ignored`);
    unusable.push({ layer: "user", path, reason: "could not be read" });
    return null;
  }
  return parseLayer(path, text, "user", undefined, warnings, unusable);
}

function readProjectFile(
  projectRoot: string,
  relPath: string,
  displayPath: string,
  layer: "local" | "project",
  warnings: string[],
  unusable: UnusableHookLayer[],
): ParsedLayer | null {
  const found = resolveProjectConfig(projectRoot, relPath, displayPath);
  if (found.status === "missing") return null;
  if (found.status === "rejected") {
    warnings.push(found.reason);
    unusable.push({ layer, path: displayPath, reason: found.reason });
    return null;
  }
  let text: string;
  try {
    text = readFileSync(found.abs, "utf8");
  } catch {
    warnings.push(`operator config ${displayPath}: could not be read, ignored`);
    unusable.push({ layer, path: displayPath, reason: "could not be read" });
    return null;
  }
  return parseLayer(displayPath, text, layer, projectRoot, warnings, unusable);
}

export function readHookConfig(opts: ReadHookConfigOptions): ReadHookConfigResult | null {
  const warnings: string[] = [];
  const unusable: UnusableHookLayer[] = [];
  const user = readUserFile(userConfigPathForState(opts.stateDir), warnings, unusable);
  const project = readProjectFile(opts.projectRoot, join(APP_DIR, "config.json"), projectConfigPath(opts.projectRoot), "project", warnings, unusable);
  const local = readProjectFile(opts.projectRoot, join(APP_DIR, "config.local.json"), localConfigPath(opts.projectRoot), "local", warnings, unusable);
  const layers = [user, local, project];
  let entries = 0;
  const hooks: HookDefinition[] = [];
  const broken: BrokenHook[] = [];
  const claimed = new Map<string, string>();
  for (const layer of layers) {
    if (!layer) continue;
    entries += layer.entries;
    const names = new Set<string>();
    for (const item of layer.broken) {
      broken.push(item);
      names.add(item.name);
    }
    for (const hook of layer.hooks) {
      const first = claimed.get(hook.item.name);
      if (first !== undefined) {
        broken.push({
          name: hook.item.name,
          layer: hook.item.layer,
          definedIn: hook.item.definedIn,
          error: `${hook.item.kind} ${hook.item.name} in ${hook.item.definedIn} is off: ${first} already has one with that name`,
        });
      } else {
        hooks.push(hook);
      }
      names.add(hook.item.name);
    }
    for (const name of names) if (!claimed.has(name)) claimed.set(name, layer.path);
  }
  if (entries === 0 && warnings.length === 0 && unusable.length === 0) return null;
  return {
    hooks,
    broken,
    warnings,
    unusable,
  };
}
