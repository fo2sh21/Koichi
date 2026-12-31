import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileUrlPath, isFileUrl } from "./files.ts";
import { lookupReference } from "./item.ts";

export const LOADER_ENV_NAMES = new Set([
  "NODE_OPTIONS", "NODE_PATH",
  "BUN_OPTIONS",
  "DENO_DIR", "DENO_IMPORT_MAP",
  "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME",
  "RUBYOPT", "RUBYLIB",
  "PERL5OPT", "PERL5LIB", "PERL5DB",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT",
  "PATH", "PATHEXT", "COMSPEC",
  "BASH_ENV",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_EXEC_PATH", "GIT_PAGER", "GIT_CORE_PAGER",
  "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_EXTERNAL_DIFF", "GIT_TEMPLATE_DIR", "GIT_PROXY_COMMAND", "GIT_HOOKS_PATH",
]);
export const LOADER_ENV_PREFIX = /^(?:BUN_CONFIG_|NPM_CONFIG_|YARN_|PNPM_|UV_|PIP_|DYLD_|GIT_CONFIG_|COREPACK_|DENO_.*(?:CONFIG|IMPORT_MAP|PRELOAD))/;
export const isLoaderEnv = (name: string): boolean => {
  const upper = name.toUpperCase();
  return LOADER_ENV_NAMES.has(upper) || LOADER_ENV_PREFIX.test(upper);
};
const CODE_FOLDER_ENV_NAMES = new Set([
  "GEM_PATH", "GEM_HOME", "LUA_PATH", "PSMODULEPATH", "PYTHONUSERBASE", "PHP_INI_SCAN_DIR", "VIRTUAL_ENV",
]);
export const isCodeFolderEnv = (name: string): boolean => CODE_FOLDER_ENV_NAMES.has(name.toUpperCase());
const GENERAL_FOLDER_ENV_NAMES = new Set([
  "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "PYTHONHOME", "DENO_DIR",
]);
export const isGeneralFolderEnv = (name: string): boolean => {
  const upper = name.toUpperCase();
  return GENERAL_FOLDER_ENV_NAMES.has(upper) || (LOADER_ENV_PREFIX.test(upper) && !upper.startsWith("DYLD_"));
};
export const isPathStart = (text: string): boolean => /^\.{1,2}(?:[\\/]|$)/.test(text) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(text) || isAbsolute(text) || isFileUrl(text);

const REFERENCE = /\$\{([^}]*)\}/g;

export function hasReference(text: string): boolean {
  return /\$\{[^}]*\}/.test(text);
}

export function fillForPath(text: string, env: NodeJS.ProcessEnv): string | null {
  let missing = false;
  const out = text.replace(REFERENCE, (_, name: string) => {
    const value = lookupReference(env, name);
    if (value === undefined) {
      missing = true;
      return "";
    }
    return value;
  });
  return missing ? null : out;
}

export const CODE_PATHS_MAX = 20;

export function codeSettingError(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > CODE_PATHS_MAX) return `code must be a list of 1 to ${CODE_PATHS_MAX} paths`;
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0 || entry.includes("\0") || /[\r\n]/.test(entry)) {
      return "each code path must be one line of text";
    }
  }
  return null;
}

export function isDeviceOrNetworkPath(text: string): boolean {
  if (/^(?:\\\\|\/\/)[A-Za-z0-9._$-]+[\\/][^\\/]+/.test(text)) return true;
  if (text.startsWith("/dev/")) return true;
  if (process.platform !== "win32" || !/[\\/]/.test(text)) return false;
  for (const segment of text.split(/[\\/]/)) {
    if (!segment) continue;
    const base = segment.replace(/[ .]+$/, "").split(".")[0]!.toUpperCase();
    if (/^(?:NUL|CON|PRN|AUX|COM[1-9]|LPT[1-9])$/.test(base)) return true;
  }
  return false;
}

export function shownPathLabel(text: string): string {
  return text.replaceAll("\\", "/");
}

export function candidateExists(cand: string, projectRoot: string | undefined): boolean {
  let target = cand;
  if (isFileUrl(cand)) {
    try {
      target = fileUrlPath(cand);
    } catch {
      return false;
    }
  }
  const abs = isAbsolute(target) ? resolve(target) : projectRoot ? resolve(projectRoot, target) : null;
  if (!abs) return false;
  try {
    return existsSync(abs);
  } catch {
    return false;
  }
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

interface EnvToken {
  readonly text: string;
  readonly quoted: boolean;
}

export function tokenizeEnvValue(value: string): { tokens: EnvToken[]; unclosed: boolean } {
  const tokens: EnvToken[] = [];
  let cur = "";
  let inQuote: '"' | "'" | null = null;
  let hasToken = false;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (inQuote !== null) {
      if (ch === "\\" && inQuote === '"' && i + 1 < value.length && (value[i + 1] === '"' || value[i + 1] === "\\")) {
        cur += value[i + 1]!;
        i++;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < value.length && (value[i + 1] === '"' || value[i + 1] === "'")) {
      cur += value[i + 1]!;
      i++;
      hasToken = true;
      continue;
    }
    if (ch === '"' || (ch === "'" && !(isWordChar(value[i - 1]) && isWordChar(value[i + 1])))) {
      inQuote = ch;
      hasToken = true;
      quoted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push({ text: cur, quoted });
        cur = "";
        hasToken = false;
        quoted = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push({ text: cur, quoted });
  return { tokens, unclosed: inQuote !== null };
}

function collectJsonStrings(value: unknown, out: string[]): void {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      if (current.length > 0) out.push(current);
    } else if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) stack.push(current[i]);
    } else if (typeof current === "object" && current !== null) {
      const entries = Object.entries(current);
      for (let i = entries.length - 1; i >= 0; i--) {
        stack.push(entries[i]![1]);
        stack.push(entries[i]![0]);
      }
    }
  }
}

export function luaTemplateFolder(text: string): string | null {
  if (isFileUrl(text) || text.startsWith("-")) return null;
  const q = text.indexOf("?");
  if (q <= 0) return null;
  const before = text.slice(0, q);
  if (!/[\\/]/.test(before) && !isPathStart(before)) return null;
  const sep = Math.max(before.lastIndexOf("/"), before.lastIndexOf("\\"));
  const folder = (sep >= 0 ? before.slice(0, sep) : before).replace(/[\\/]+$/, "");
  return folder.length > 0 ? folder : null;
}

const WEB_URL = /^[A-Za-z][A-Za-z0-9+.-]+:\/\//;

function isWebUrl(text: string): boolean {
  return WEB_URL.test(text) && !isFileUrl(text);
}

function splitColonList(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inUrl = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== ":") continue;
    if (text[i + 1] === "/" && text[i + 2] === "/") {
      inUrl = true;
      i += 2;
      continue;
    }
    if (inUrl) {
      if (text[i + 1] === "/" && i > start) {
        parts.push(text.slice(start, i));
        start = i + 1;
        inUrl = false;
      }
      continue;
    }
    parts.push(text.slice(start, i));
    start = i + 1;
  }
  parts.push(text.slice(start));
  return parts;
}

export function envCandidates(value: string): { paths: string[]; unclosed: boolean } {
  const out = new Set<string>();
  const add = (raw: string, depth: number, quoted = false, splitCommas = true): void => {
    const trimmed = raw.trim();
    const t = trimmed.replace(/^(['"])(.*)\1$/, "$2");
    if (!t) return;
    const wasQuoted = quoted || t !== trimmed;
    if (splitCommas && t.includes(",") && !isFileUrl(t)) {
      add(t, depth, wasQuoted, false);
      for (const part of t.split(",")) if (part !== t) add(part, depth, false);
      return;
    }
    if (t.includes(";") && !isFileUrl(t)) {
      for (const part of t.split(";")) if (part !== t) add(part, depth);
      if (!wasQuoted) return;
    } else if (process.platform !== "win32" && t.includes(":") && !isFileUrl(t)) {
      const parts = splitColonList(t);
      if (parts.length > 1) {
        for (const part of parts) if (part !== t) add(part, depth);
        if (!wasQuoted) return;
      }
    }
    if (isWebUrl(t)) return;
    const lua = luaTemplateFolder(t);
    if (lua !== null) out.add(lua);
    out.add(t);
    if (depth < 1 && (t.includes('"') || t.includes("'"))) {
      for (const token of tokenizeEnvValue(t).tokens) if (token.text !== t) add(token.text, depth + 1, token.quoted);
    }
    const eq = t.indexOf("=");
    if (eq > 0 && eq < t.length - 1) add(t.slice(eq + 1), depth, wasQuoted);
    const glued = /^-[A-Za-z](.+)$/.exec(t);
    if (glued && isPathStart(glued[1]!)) add(glued[1]!, depth, wasQuoted);
  };
  const trimmed = value.trim();
  let jsonStrings: string[] | null = null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      jsonStrings = [];
      collectJsonStrings(JSON.parse(trimmed), jsonStrings);
    } catch {
      jsonStrings = null;
    }
  }
  if (jsonStrings !== null) {
    for (const text of jsonStrings) add(text, 0);
  } else {
    add(value, 1);
    for (const word of value.split(/\s+/)) {
      if (!word || word.includes('"') || word.startsWith("'") || word.endsWith("'")) continue;
      add(word, 0);
    }
  }
  const { tokens, unclosed } = tokenizeEnvValue(value);
  if (jsonStrings === null) for (const token of tokens) add(token.text, 0, token.quoted);
  return { paths: [...out], unclosed };
}
