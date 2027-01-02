import { koichiOwnCommand } from "../tools/run_cmd/channel-deny.ts";

export const OUTSIDE_KINDS = ["hook", "mcp-server", "skill", "guide", "language-server"] as const;
export type OutsideKind = (typeof OUTSIDE_KINDS)[number];

/** `local` is the project's own config.local.json: it lives in the project folder, so it is trusted no more than the project. */
export type OutsideLayer = "user" | "project" | "local";

export type OutsideRun =
  | { readonly type: "program"; readonly command: string; readonly args: readonly string[] }
  | { readonly type: "http"; readonly url: string }
  | { readonly type: "folder"; readonly path: string }
  | { readonly type: "script"; readonly path: string };

const OWN_LABELS: Partial<Record<OutsideKind, string>> = {
  "mcp-server": "MCP server",
  hook: "hook",
  guide: "guide",
  "language-server": "language server",
};

export function ownProgramReason(kind: OutsideKind, run: OutsideRun, cwdAbs?: string): string | null {
  const label = OWN_LABELS[kind];
  if (label === undefined || run.type !== "program") return null;
  const own = koichiOwnCommand([run.command, ...run.args], cwdAbs);
  return own === null ? null : `Koichi cannot be its own ${label} (${own})`;
}

export interface OutsideItem {
  readonly kind: OutsideKind;
  readonly name: string;
  readonly layer: OutsideLayer;
  readonly definedIn: string;
  /** Set for every layer but `user`; relative paths in the definition start here. */
  readonly projectRoot?: string;
  readonly run: OutsideRun;
  /** Values as written. `${NAME}` stands for the user's own variable and is filled in only at the start. */
  readonly env: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  /** Every other key of the definition, so that nothing in it escapes the hash. */
  readonly settings: Readonly<Record<string, unknown>>;
}

export interface ItemSource {
  readonly layer: OutsideLayer;
  readonly definedIn: string;
  readonly projectRoot?: string;
}

export class OutsideItemError extends Error {}

export const OUTSIDE_ITEM_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const OUTSIDE_NAME_MAX: Readonly<Record<OutsideKind, number>> = { "mcp-server": 32, skill: 64, hook: 64, guide: 64, "language-server": 64 };
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const REFERENCE = /\$\{([^}]*)\}/g;
const MAX_HEADERS = 50;
const HEADER_VALUE_MAX_BYTES = 8 * 1024;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const RESERVED_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
  "mcp-session-id",
  "mcp-protocol-version",
]);

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasProtoKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasProtoKey);
  if (plainObject(value)) {
    if (Object.hasOwn(value, "__proto__")) return true;
    return Object.values(value).some(hasProtoKey);
  }
  return false;
}

function deepFreezeCopy(value: unknown): unknown {
  if (Array.isArray(value)) return Object.freeze(value.map(deepFreezeCopy));
  if (plainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = deepFreezeCopy(v);
    return Object.freeze(out);
  }
  return value;
}

export function referencedVariables(value: string): string[] {
  return [...value.matchAll(REFERENCE)].map((m) => m[1]!);
}

export function lookupReference(source: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  if (Object.hasOwn(source, name)) {
    const value = source[name];
    return typeof value === "string" ? value : undefined;
  }
  if (process.platform !== "win32") return undefined;
  const upper = name.toUpperCase();
  for (const key of Object.keys(source)) {
    if (key.toUpperCase() !== upper) continue;
    const value = source[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function fillReferences(value: string, source: Readonly<Record<string, string | undefined>>): string {
  return value.replace(REFERENCE, (_, name: string) => {
    const found = lookupReference(source, name);
    if (found === undefined) throw new OutsideItemError(`the variable ${name} is not set`);
    return found;
  });
}

function stringMap(raw: unknown, what: string, nameRule: RegExp, fail: (why: string) => never): Record<string, string> {
  if (raw === undefined) return {};
  if (!plainObject(raw)) return fail(`${what} must be an object of names and text values`);
  const entries = Object.entries(raw);
  if (what === "header" && entries.length > MAX_HEADERS) fail(`headers may hold at most ${MAX_HEADERS} entries`);
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    if (what === "header" && Buffer.byteLength(name, "utf8") > HEADER_VALUE_MAX_BYTES) fail("header name is longer than 8 KB");
    if (!nameRule.test(name)) fail(what === "header" ? "header has a bad name" : `${what} has a bad name ${JSON.stringify(name)}`);
    if (what === "header" && RESERVED_HEADERS.has(name.toLowerCase())) fail(`${what} ${name} is set by Koichi and cannot be set here`);
    if (what === "env" && /^koichi_/i.test(name)) fail(`${what} ${name} may not use Koichi's own variable ${name}`);
    if (seen.has(name.toLowerCase())) fail(`${what} names ${name} twice`);
    seen.add(name.toLowerCase());
    if (typeof value !== "string") fail(`${what} ${name} must be one line of text`);
    if (what === "header") {
      if (CONTROL_CHARS.test(value)) fail(`${what} ${name} must be one line of text without control characters`);
      if (Buffer.byteLength(value, "utf8") > HEADER_VALUE_MAX_BYTES) fail(`${what} ${name} is longer than 8 KB`);
    } else if (/[\0\r\n]/.test(value)) {
      fail(`${what} ${name} must be one line of text`);
    }
    for (const variable of referencedVariables(value)) {
      if (!ENV_NAME.test(variable)) fail(`${what} ${name} refers to a bad variable name`);
      if (/^koichi_/i.test(variable)) fail(`${what} ${name} may not use Koichi's own variable ${variable}`);
    }
  }
  return { ...(raw as Record<string, string>) };
}

function checkedUrl(raw: string, fail: (why: string) => never): string {
  if (raw.includes("${")) return fail("url must be written out in full, without ${...} placeholders");
  if (CONTROL_CHARS.test(raw)) return fail("url must be one line of text without control characters");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail("url is not a valid address");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) fail("url must use https, or http on localhost");
  if (url.username || url.password) fail("url must not contain a user name or password; use headers");
  return url.href;
}

export function outsideItem(kind: OutsideKind, name: string, raw: unknown, source: ItemSource): OutsideItem {
  const fail = (why: string): never => {
    throw new OutsideItemError(`${kind} ${JSON.stringify(name)} in ${source.definedIn}: ${why}`);
  };
  if (!OUTSIDE_ITEM_NAME.test(name) || name.length > OUTSIDE_NAME_MAX[kind]) fail(`the name may hold only lowercase letters, digits and single hyphens, at most ${OUTSIDE_NAME_MAX[kind]}`);
  if (!plainObject(raw)) return fail("must be an object");
  if (hasProtoKey(raw)) fail("must not contain a __proto__ key");
  if (source.layer !== "user") {
    if (!source.projectRoot) fail("a project item needs its project folder");
    if (kind === "guide") fail("a project cannot set up a guide program");
    if (kind === "language-server") fail("a project cannot set up a language server");
    if (kind === "hook" && typeof raw["job"] === "string" && raw["job"].trim().toLowerCase() === "auto-approve") {
      fail("a project cannot set up an auto-approve hook");
    }
  }
  const { command, args, url, folder, env, headers, script, ...settings } = raw;
  const text = (value: unknown, what: string): string => {
    if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) return fail(`${what} must be text`);
    return value;
  };
  let run: OutsideRun;
  if (script !== undefined) {
    if (kind !== "hook") fail("only a hook can have a script");
    if (source.layer !== "user") fail("only your own hook can have a script");
    if (raw["job"] !== "auto-approve") fail("a script hook must have the job auto-approve");
    const also = ([["command", command], ["args", args], ["env", env], ["url", url], ["folder", folder], ["headers", headers]] as const)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key);
    if (also.length > 0) fail(`a script hook uses script alone, not ${also.join(", ")}`);
    run = { type: "script", path: text(script, "script") };
  } else {
    if ([command, url, folder].filter((v) => v !== undefined).length !== 1) fail("needs exactly one of command, url or folder");
    if ((kind === "skill") !== (folder !== undefined)) fail("only a skill, and every skill, is a folder");
    if (url !== undefined && kind !== "mcp-server") fail("only an MCP server can have a url");
    if (args !== undefined && command === undefined) fail("args needs a command");
    if (env !== undefined && command === undefined) fail("env needs a command");
    if (headers !== undefined && url === undefined) fail("headers needs a url");
    if (command !== undefined) {
      if (args !== undefined && (!Array.isArray(args) || args.some((a) => typeof a !== "string" || a.includes("\0")))) fail("args must be a list of texts");
      run = { type: "program", command: text(command, "command"), args: Object.freeze([...((args as string[] | undefined) ?? [])]) };
    } else if (url !== undefined) {
      run = { type: "http", url: checkedUrl(text(url, "url"), fail) };
    } else {
      run = { type: "folder", path: text(folder, "folder") };
    }
  }
  const ownReason = ownProgramReason(kind, run, source.projectRoot);
  if (ownReason !== null) fail(ownReason);
  return Object.freeze({
    kind,
    name,
    layer: source.layer,
    definedIn: source.definedIn,
    ...(source.projectRoot && source.layer !== "user" ? { projectRoot: source.projectRoot } : {}),
    run: Object.freeze(run),
    env: Object.freeze(stringMap(env, "env", ENV_NAME, fail)),
    headers: Object.freeze(stringMap(headers, "header", HEADER_NAME, fail)),
    settings: deepFreezeCopy(settings) as Readonly<Record<string, unknown>>,
  });
}

const LAYER_ORDER: Record<OutsideLayer, number> = { user: 0, local: 1, project: 2 };

/** A project can never push out the user's own item: the later one of a pair is off, with an error to show. */
export function withoutNameClashes(items: readonly OutsideItem[]): { items: OutsideItem[]; errors: string[] } {
  const kept = new Map<string, OutsideItem>();
  const errors: string[] = [];
  for (const item of [...items].sort((a, b) => LAYER_ORDER[a.layer] - LAYER_ORDER[b.layer])) {
    const key = `${item.kind} ${item.name}`;
    const first = kept.get(key);
    if (first) errors.push(`${key} in ${item.definedIn} is off: ${first.definedIn} already has one with that name`);
    else kept.set(key, item);
  }
  return { items: [...kept.values()], errors };
}
