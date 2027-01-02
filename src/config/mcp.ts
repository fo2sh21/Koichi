import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { APP_DIR } from "../core/app-name.ts";
import { MCP_NAME_SEPARATOR, type McpConfig, type McpServerEntry } from "../mcp/types.ts";
import { registerLoadedSecret } from "../core/scrub.ts";
import { OutsideApprovals } from "../outside/approvals.ts";
import { headerSecretParts, urlSecretValues } from "../outside/masked-values.ts";
import { codeSettingError } from "../outside/env-paths.ts";
import { envWithoutRoots, inspectItem } from "../outside/inspect.ts";
import {
  OUTSIDE_ITEM_NAME,
  OUTSIDE_NAME_MAX,
  fillReferences,
  outsideItem,
  referencedVariables,
  withoutNameClashes,
  type OutsideItem,
  type OutsideLayer,
} from "../outside/item.ts";
import { parseJsonc } from "./jsonc.ts";
import { localConfigPath, projectConfigPath } from "./operator.ts";
import { UNSAFE_KEYS } from "./pricing-config.ts";
import { resolveProjectConfig } from "./trust.ts";

const PURPOSE_MAX = 200;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const SERVER_NAME_MAX = OUTSIDE_NAME_MAX["mcp-server"];
const LAYER_ORDER: Record<OutsideLayer, number> = { user: 0, local: 1, project: 2 };
export type McpLayerErrors = Partial<Record<OutsideLayer, string>>;

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function unsafeName(name: string): boolean {
  return UNSAFE_KEYS.has(name) || Object.hasOwn(Object.prototype, name);
}

function parsePurpose(path: string, name: string, value: unknown, warnings: string[]): string | undefined {
  const where = `operator config ${path}: mcp.servers.${name}.purpose`;
  if (typeof value !== "string") {
    warnings.push(`${where} must be text, ignored`);
    return undefined;
  }
  if (CONTROL_CHARS.test(value)) {
    warnings.push(`${where} must be one line without control characters, ignored`);
    return undefined;
  }
  const text = value.trim();
  if (text.length === 0) {
    warnings.push(`${where} is empty, ignored`);
    return undefined;
  }
  if ([...text].length > PURPOSE_MAX) {
    warnings.push(`${where} must be at most ${PURPOSE_MAX} characters, ignored`);
    return undefined;
  }
  return text;
}

function validShowInFullName(entry: string): boolean {
  if (CONTROL_CHARS.test(entry) || /\s/.test(entry)) return false;
  const sep = entry.indexOf(MCP_NAME_SEPARATOR);
  if (sep <= 0) return false;
  const server = entry.slice(0, sep);
  const tool = entry.slice(sep + MCP_NAME_SEPARATOR.length);
  if (tool.length === 0) return false;
  return !unsafeName(server) && OUTSIDE_ITEM_NAME.test(server) && server.length <= SERVER_NAME_MAX;
}

function parseShowInFull(path: string, value: unknown, warnings: string[]): string[] {
  if (!Array.isArray(value)) {
    warnings.push(`operator config ${path}: mcp.showInFull must be a list of "<server>${MCP_NAME_SEPARATOR}<tool>" names, ignored`);
    return [];
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !validShowInFullName(entry)) {
      const shown = typeof entry === "string" ? JSON.stringify(entry) : `of type ${typeof entry}`;
      warnings.push(`operator config ${path}: mcp.showInFull entry ${shown} is not a "<server>${MCP_NAME_SEPARATOR}<tool>" name, ignored`);
      continue;
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

function itemSource(path: string, layer: OutsideLayer): { layer: OutsideLayer; definedIn: string; projectRoot?: string } {
  if (layer === "user") return { layer, definedIn: path };
  return { layer, definedIn: path, projectRoot: dirname(dirname(resolve(path))) };
}

export function parseMcpConfig(
  path: string,
  raw: unknown,
  warnings: string[],
  layer: OutsideLayer,
  onDisabled?: (entry: McpServerEntry) => void,
): McpConfig {
  if (!isPlainObject(raw)) throw new Error(`operator config ${path}: mcp must be an object`);
  const rawServers = raw["servers"];
  if (rawServers !== undefined && !isPlainObject(rawServers)) {
    throw new Error(`operator config ${path}: mcp.servers must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== "servers" && key !== "showInFull") {
      warnings.push(`operator config ${path}: unknown key "mcp.${key}" ignored`);
    }
  }
  const servers: McpServerEntry[] = [];
  const errors: string[] = [];
  const source = itemSource(path, layer);
  for (const [name, rawEntry] of rawServers === undefined ? [] : Object.entries(rawServers)) {
    const where = `mcp-server ${JSON.stringify(name)} in ${path}`;
    if (unsafeName(name) || !OUTSIDE_ITEM_NAME.test(name) || name.length > SERVER_NAME_MAX) {
      errors.push(`${where}: the name may hold only lowercase letters, digits and single hyphens, at most ${SERVER_NAME_MAX}`);
      continue;
    }
    if (!isPlainObject(rawEntry)) {
      errors.push(`${where}: must be an object`);
      continue;
    }
    const disabled = rawEntry["disabled"] === true;
    if (disabled && !onDisabled) continue;
    const entry: Record<string, unknown> = {};
    let purpose: string | undefined;
    let typeGiven = false;
    let typeValue: unknown;
    for (const [field, value] of Object.entries(rawEntry)) {
      if (field === "command" || field === "args" || field === "env" || field === "url" || field === "headers" || field === "code") {
        entry[field] = value;
        continue;
      }
      if (field === "purpose") {
        if (layer === "user") purpose = parsePurpose(path, name, value, warnings);
        else warnings.push(`operator config ${path}: mcp.servers.${name}.purpose is only read from the user file, ignored`);
        continue;
      }
      if (field === "type") {
        typeGiven = true;
        typeValue = value;
        continue;
      }
      if (field === "disabled" && value === false) continue;
      if (field === "disabled" && value === true && disabled) continue;
      warnings.push(`operator config ${path}: unknown key "mcp.servers.${name}.${field}" ignored`);
    }
    const hasCommand = rawEntry["command"] !== undefined;
    const hasUrl = rawEntry["url"] !== undefined;
    if (hasCommand && hasUrl) {
      errors.push(`${where}: choose either command or url, not both`);
      continue;
    }
    if (rawEntry["headers"] !== undefined && !hasUrl) {
      errors.push(`${where}: headers can only be used with a url`);
      continue;
    }
    if (rawEntry["args"] !== undefined && !hasCommand) {
      errors.push(`${where}: args can only be used with a command`);
      continue;
    }
    if (rawEntry["env"] !== undefined && !hasCommand) {
      errors.push(`${where}: env can only be used with a command`);
      continue;
    }
    if (rawEntry["code"] !== undefined) {
      if (hasUrl) {
        errors.push(`${where}: code can only be used with a command`);
        continue;
      }
      const bad = codeSettingError(rawEntry["code"]);
      if (bad) {
        errors.push(`${where}: ${bad}`);
        continue;
      }
    }
    if (typeGiven) {
      const type = typeof typeValue === "string" ? typeValue.trim().toLowerCase() : undefined;
      if (type === "stdio") {
        if (!hasCommand) {
          errors.push(`${where}: type "stdio" needs a command`);
          continue;
        }
      } else if (type === "http" || type === "streamable-http") {
        if (!hasUrl) {
          errors.push(`${where}: type "http" needs a url`);
          continue;
        }
      } else if (type === "sse") {
        if (hasCommand) {
          warnings.push(`operator config ${path}: unknown key "mcp.servers.${name}.type" ignored`);
        } else {
          errors.push(`${where}: the old SSE connection is not supported; use the server's newer address`);
          continue;
        }
      } else if (hasUrl) {
        errors.push(`${where}: type must be "http" or left out`);
        continue;
      } else {
        warnings.push(`operator config ${path}: unknown key "mcp.servers.${name}.type" ignored`);
      }
    }
    try {
      const item: OutsideItem = outsideItem("mcp-server", name, entry, source);
      const parsedEntry: McpServerEntry = purpose === undefined ? { item } : { item, purpose };
      if (disabled) onDisabled!(parsedEntry);
      else servers.push(parsedEntry);
    } catch (e) {
      if (!disabled) errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  let showInFull: string[] = [];
  if (raw["showInFull"] !== undefined) {
    if (layer === "user") showInFull = parseShowInFull(path, raw["showInFull"], warnings);
    else warnings.push(`operator config ${path}: mcp.showInFull is only read from the user file, ignored`);
  }
  return { servers, showInFull, errors };
}

function layerConfig(
  path: string,
  text: string,
  layer: OutsideLayer,
  warnings: string[],
  onDisabled?: (entry: McpServerEntry) => void,
  readErrors?: string[],
  layerErrors?: McpLayerErrors,
): McpConfig | null {
  const failed = (msg: string): null => {
    warnings.push(msg);
    readErrors?.push(msg);
    if (layerErrors) layerErrors[layer] ??= msg;
    return null;
  };
  let value: unknown;
  try {
    value = parseJsonc(text);
  } catch {
    return failed(`operator config ${path}: invalid JSON, ignored`);
  }
  if (!isPlainObject(value)) {
    return failed(`operator config ${path}: must be a JSON object, ignored`);
  }
  if (!Object.hasOwn(value, "mcp")) return null;
  const local: string[] = [];
  try {
    const parsed = parseMcpConfig(path, value["mcp"], local, layer, onDisabled);
    warnings.push(...local);
    return parsed;
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  }
}

function readUserFile(
  path: string,
  warnings: string[],
  onDisabled?: (entry: McpServerEntry) => void,
  readErrors?: string[],
  layerErrors?: McpLayerErrors,
): McpConfig | null {
  if (!existsSync(path)) return null;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    const msg = `operator config ${path}: could not be read, ignored`;
    warnings.push(msg);
    readErrors?.push(msg);
    if (layerErrors) layerErrors.user ??= msg;
    return null;
  }
  return layerConfig(path, text, "user", warnings, onDisabled, readErrors, layerErrors);
}

function readProjectFile(
  projectRoot: string,
  relPath: string,
  displayPath: string,
  layer: "local" | "project",
  warnings: string[],
  onDisabled?: (entry: McpServerEntry) => void,
  readErrors?: string[],
  layerErrors?: McpLayerErrors,
): McpConfig | null {
  const found = resolveProjectConfig(projectRoot, relPath, displayPath);
  if (found.status === "missing") return null;
  if (found.status === "rejected") {
    warnings.push(found.reason);
    readErrors?.push(found.reason);
    if (layerErrors) layerErrors[layer] ??= found.reason;
    return null;
  }
  let text: string;
  try {
    text = readFileSync(found.abs, "utf8");
  } catch {
    const msg = `operator config ${displayPath}: could not be read, ignored`;
    warnings.push(msg);
    readErrors?.push(msg);
    if (layerErrors) layerErrors[layer] ??= msg;
    return null;
  }
  return layerConfig(displayPath, text, layer, warnings, onDisabled, readErrors, layerErrors);
}

export interface LoadMcpServersOptions {
  userPath: string;
  projectRoot: string;
  warnings: string[];
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  disabledOut?: McpServerEntry[];
  readErrors?: string[];
  layerErrors?: McpLayerErrors;
}

export function loadMcpServers(o: LoadMcpServersOptions): McpConfig {
  const onDisabled = o.disabledOut ? (entry: McpServerEntry) => o.disabledOut!.push(entry) : undefined;
  const user = readUserFile(o.userPath, o.warnings, onDisabled, o.readErrors, o.layerErrors);
  const local = readProjectFile(o.projectRoot, join(APP_DIR, "config.local.json"), localConfigPath(o.projectRoot), "local", o.warnings, onDisabled, o.readErrors, o.layerErrors);
  const project = readProjectFile(o.projectRoot, join(APP_DIR, "config.json"), projectConfigPath(o.projectRoot), "project", o.warnings, onDisabled, o.readErrors, o.layerErrors);
  const layers: readonly (readonly [OutsideLayer, McpConfig | null])[] = [
    ["user", user],
    ["local", local],
    ["project", project],
  ];
  const entries: McpServerEntry[] = [];
  const errors: string[] = [];
  let showInFull: string[] = [];
  for (const [layer, cfg] of layers) {
    if (!cfg) continue;
    entries.push(...cfg.servers);
    errors.push(...cfg.errors);
    if (layer === "user") showInFull = [...cfg.showInFull];
  }
  const byItem = new Map<OutsideItem, McpServerEntry>(entries.map((entry) => [entry.item, entry]));
  const clash = withoutNameClashes(entries.map((entry) => entry.item));
  errors.push(...clash.errors);
  const servers = clash.items
    .map((item) => byItem.get(item)!)
    .sort((a, b) => LAYER_ORDER[a.item.layer] - LAYER_ORDER[b.item.layer] || (a.item.name < b.item.name ? -1 : a.item.name > b.item.name ? 1 : 0));
  const config: McpConfig = { servers, showInFull, errors };
  const source = o.env ?? process.env;
  registerMcpConfigSecrets(config, source, (entry) =>
    o.stateDir !== undefined && isMcpEntryApproved(entry, o.stateDir, o.projectRoot, source),
  );
  return config;
}

export function mcpServerAddress(entry: McpServerEntry): string | undefined {
  return entry.item.run.type === "http" ? entry.item.run.url : undefined;
}

/** True only when a person approved this exact definition as it is on disk now. */
export function isMcpEntryApproved(
  entry: McpServerEntry,
  stateDir: string,
  projectRoot: string,
  source: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const item = entry.item;
    const roots = item.projectRoot ? [projectRoot, item.projectRoot] : [projectRoot];
    const seen = inspectItem(item, { projectRoot, env: envWithoutRoots(source, roots) });
    return new OutsideApprovals(stateDir).isApproved(item.kind, item.name, seen.hash);
  } catch {
    return false;
  }
}

/**
 * Teaches the scrubber the env, header and query values a server would receive.
 * User-layer servers always qualify; project and local ones only when `approved` says their exact definition is approved.
 */
export function registerMcpConfigSecrets(
  config: McpConfig,
  source: Readonly<Record<string, string | undefined>> = process.env,
  approved?: (entry: McpServerEntry) => boolean,
): void {
  for (const entry of config.servers) {
    if (entry.item.layer !== "user" && !approved?.(entry)) continue;
    registerMcpEntrySecrets(entry, source);
  }
}

function registerHeaderValue(filled: string, name: string): void {
  registerLoadedSecret(filled);
  for (const part of headerSecretParts(filled, name)) registerLoadedSecret(part);
}

function registerUrlQueryValues(url: string): void {
  for (const value of urlSecretValues(url)) registerLoadedSecret(value);
}

function registerTemplate(raw: string, source: Readonly<Record<string, string | undefined>>, onFilled: (value: string) => void): void {
  for (const name of referencedVariables(raw)) {
    const value = Object.hasOwn(source, name) ? source[name] : undefined;
    if (value !== undefined) registerLoadedSecret(value);
  }
  try {
    onFilled(fillReferences(raw, source));
  } catch {}
}

export function registerMcpEntrySecrets(
  entry: McpServerEntry,
  source: Readonly<Record<string, string | undefined>> = process.env,
): void {
  for (const raw of Object.values(entry.item.env)) registerTemplate(raw, source, registerLoadedSecret);
  for (const [name, raw] of Object.entries(entry.item.headers)) registerTemplate(raw, source, (filled) => registerHeaderValue(filled, name));
  if (entry.item.run.type === "http") registerUrlQueryValues(entry.item.run.url);
}
