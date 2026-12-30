import { isAbsolute, normalize, relative, resolve } from "node:path";
import {
  BUN_SCRIPT_EXT_RE,
  BUN_TEST_SPEC,
  CARGO_ALLOWED_SUBS,
  CARGO_SAFE_BEFORE,
  DOTNET_ALLOWED_SUBS,
  GO_ALLOWED_SUBS,
  GO_FLAGS,
  JS_PM_SAFE_BEFORE,
  MAKE_BOOL_FLAGS,
  MAKE_BOOL_SHORTS,
  PYTHON_ALLOWED_MODULES,
  RG_SPEC,
  SCRIPT_NAME_RE,
  SORT_SPEC,
  type AllowSpec,
} from "./hook-answer-command-data.ts";
import {
  ESLINT_FORMATTERS,
  MOCHA_REPORTERS,
  TOOL_DENY,
  type ToolDenySpec,
} from "./hook-answer-command-tool-data.ts";

const URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:data|file|javascript):)/i;
const PYTHON_EXE_RE = /^(?:python|py)(?:\d+(?:\.\d+)*)?$/;
const GO_FLAG_MAP = new Map(GO_FLAGS);

export function hasUrl(args: readonly string[]): boolean {
  return args.some((a) => URL_RE.test(a) || /https?:\/\/|\bdata:|file:\/\//i.test(a));
}

export function isLocalScriptFile(arg: string | undefined, projectRoot?: string): boolean {
  if (!arg || arg.length === 0 || arg.startsWith("-") || URL_RE.test(arg)) return false;
  if (isAbsolute(arg)) {
    if (!projectRoot) return false;
    const rel = relative(normalize(projectRoot), normalize(arg));
    return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
  }
  const parts = arg.split(/[\\/]/);
  return !parts.some((p) => p === "..");
}

function isInsideProject(arg: string, projectRoot?: string): boolean {
  if (arg.length === 0) return false;
  if (projectRoot) {
    const rel = relative(normalize(projectRoot), normalize(resolve(projectRoot, arg)));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  }
  if (isAbsolute(arg)) return false;
  const norm = normalize(arg);
  return norm !== ".." && !norm.startsWith("..");
}

const PARENT_SEGMENT_RE = /(?:^|[^.])\.\.[\\/]|(?:^|[\\/=:,])\.\.$/;
const SHELL_VARIABLE_RE = /\$[A-Za-z_{(]|%\w+%/;
const ABSOLUTE_VALUE_RE = /^(?:--?[\w-]+[=:]|-[A-Za-z])?((?:[A-Za-z]:|[\\/~]).*)$/;

export function mayLeaveProject(arg: string, projectRoot?: string): boolean {
  if (PARENT_SEGMENT_RE.test(arg) || SHELL_VARIABLE_RE.test(arg)) return true;
  const value = ABSOLUTE_VALUE_RE.exec(arg)?.[1];
  if (value === undefined) return false;
  return value.startsWith("~") || !projectRoot || !isInsideProject(value, projectRoot);
}

function skipHarmless(rest: readonly string[], allowed: readonly string[]): number {
  let i = 0;
  while (i < rest.length && allowed.includes(rest[i]!)) i++;
  return i;
}

function disallowedByAllowList(args: readonly string[], spec: AllowSpec): boolean {
  let afterDashDash = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (afterDashDash) {
      if (spec.positional && !spec.positional(tok)) return true;
      continue;
    }
    if (tok === "--") {
      afterDashDash = true;
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const name = (eq === -1 ? tok.slice(2) : tok.slice(2, eq)).toLowerCase();
      if (spec.longBool.includes(name)) continue;
      if (spec.longValue.includes(name)) {
        if (eq === -1) {
          if (i + 1 >= args.length) return true;
          i++;
        }
        continue;
      }
      return true;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      let j = 1;
      while (j < tok.length) {
        const ch = tok[j]!;
        if (spec.shortBool.includes(ch)) {
          j++;
          continue;
        }
        if (spec.shortValue.includes(ch)) {
          if (j + 1 >= tok.length) {
            if (i + 1 >= args.length) return true;
            i++;
          }
          break;
        }
        return true;
      }
      continue;
    }
    if (spec.positional && !spec.positional(tok)) return true;
  }
  return false;
}

function checkMake(args: readonly string[]): boolean {
  let afterDashDash = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (!afterDashDash && tok === "--") {
      afterDashDash = true;
      continue;
    }
    if (tok.includes("=")) return true;
    if (!afterDashDash && tok.startsWith("-") && tok.length > 1) {
      if (tok === "-j" || tok === "--jobs") {
        if (i + 1 < args.length && /^\d+$/.test(args[i + 1]!)) i++;
        continue;
      }
      if (/^-j\d+$/.test(tok) || /^--jobs=\d+$/.test(tok)) continue;
      if (MAKE_BOOL_FLAGS.includes(tok)) continue;
      if (!tok.startsWith("--") && tok.length > 2 && [...tok.slice(1)].every((c) => MAKE_BOOL_SHORTS.includes(c))) continue;
      return true;
    }
  }
  return false;
}

function checkGo(args: readonly string[]): boolean {
  const sub = args[0]?.toLowerCase();
  if (!sub || !GO_ALLOWED_SUBS.includes(sub)) return true;
  for (let i = 1; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "--") return false;
    if (!tok.startsWith("-") || tok === "-") continue;
    const body = tok.startsWith("--") ? tok.slice(2) : tok.slice(1);
    const eq = body.indexOf("=");
    const name = eq === -1 ? body : body.slice(0, eq);
    if (!GO_FLAG_MAP.has(name)) return true;
    if (GO_FLAG_MAP.get(name) === true && eq === -1) {
      if (i + 1 >= args.length) return true;
      i++;
    }
  }
  return false;
}

function checkCargo(rest: readonly string[]): boolean {
  for (const tok of rest) {
    if (tok.startsWith("+")) return true;
    if (tok.startsWith("-Z")) return true;
    if (tok.startsWith("--")) {
      const name = tok.slice(2).split("=")[0]?.toLowerCase() ?? "";
      if (name.length >= 2 && ("config".startsWith(name) || "manifest-path".startsWith(name))) return true;
      if (name.startsWith("config") || name.startsWith("manifest-path")) return true;
    }
  }
  const idx = skipHarmless(rest, CARGO_SAFE_BEFORE);
  const sub = rest[idx]?.toLowerCase();
  if (!sub || !CARGO_ALLOWED_SUBS.includes(sub)) return true;
  return false;
}

function argsAfterDoubleDash(tail: readonly string[]): boolean {
  return tail.length === 0 || tail[0] === "--";
}

function checkJsPm(exe: string, rest: readonly string[], projectRoot?: string): boolean {
  const idx = skipHarmless(rest, JS_PM_SAFE_BEFORE);
  const first = rest[idx];
  if (!first) return true;
  if (first === "test" || first === "t") {
    const tail = rest.slice(idx + 1);
    if (exe === "bun" && first === "test") return disallowedByAllowList(tail, BUN_TEST_SPEC);
    return !argsAfterDoubleDash(tail);
  }
  if (first === "run") {
    const scriptName = rest[idx + 1];
    if (!scriptName || scriptName.startsWith("-") || !SCRIPT_NAME_RE.test(scriptName)) return true;
    return !argsAfterDoubleDash(rest.slice(idx + 2));
  }
  if (exe === "bun" && idx === 0 && BUN_SCRIPT_EXT_RE.test(first) && isLocalScriptFile(first, projectRoot)) return false;
  return true;
}

function checkDotnet(rest: readonly string[]): boolean {
  const sub = rest[0]?.toLowerCase();
  if (!sub || !DOTNET_ALLOWED_SUBS.includes(sub)) return true;
  if (!rest.slice(1).includes("--no-restore")) return true;
  for (let i = 1; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") break;
    if (tok.startsWith("/")) {
      const name = tok.slice(1).split(/[:=]/)[0]?.toLowerCase() ?? "";
      if (name === "p" || name === "property" || name === "logger" || name === "l" || name === "settings") return true;
      continue;
    }
    if (tok.startsWith("-")) {
      const body = tok.startsWith("--") ? tok.slice(2) : tok.slice(1);
      const name = body.split(/[:=]/)[0]?.toLowerCase() ?? "";
      if (name === "p" || name === "property" || name === "logger" || name === "l" || name === "settings" || name === "configfile") return true;
    }
  }
  return false;
}

interface OptionHit {
  readonly long: boolean;
  readonly name: string;
  readonly value: string | undefined;
}

function walkOptions(
  args: readonly string[],
  cfg: { shortValue: ReadonlySet<string>; longValue: ReadonlySet<string> },
  reject: (hit: OptionHit) => boolean,
): boolean {
  let i = 0;
  while (i < args.length) {
    const tok = args[i]!;
    if (tok === "--") return false;
    if (tok.startsWith("--") && tok.length > 2) {
      const eq = tok.indexOf("=");
      const name = (eq === -1 ? tok.slice(2) : tok.slice(2, eq)).toLowerCase();
      let value: string | undefined = eq === -1 ? undefined : tok.slice(eq + 1);
      if (value === undefined && cfg.longValue.has(name) && i + 1 < args.length) {
        value = args[i + 1];
        i++;
      }
      if (reject({ long: true, name, value })) return true;
      i++;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      let j = 1;
      let consumedNext = false;
      while (j < tok.length) {
        const ch = tok[j]!;
        let value: string | undefined;
        let takesValue = false;
        if (cfg.shortValue.has(ch)) {
          takesValue = true;
          if (j + 1 < tok.length) value = tok.slice(j + 1);
          else if (i + 1 < args.length && !consumedNext) {
            value = args[i + 1];
            consumedNext = true;
          }
        }
        if (reject({ long: false, name: ch, value })) return true;
        if (takesValue) break;
        j++;
      }
      if (consumedNext) i++;
      i++;
      continue;
    }
    i++;
  }
  return false;
}

function matchesLong(name: string, forbidden: readonly string[]): boolean {
  if (forbidden.includes(name)) return true;
  if (name.length < 3) return false;
  return forbidden.some((f) => f.startsWith(name));
}

function checkToolDeny(tool: string, args: readonly string[], projectRoot?: string): boolean {
  if (tool === "tsc") return checkTsc(args, projectRoot);
  const spec: ToolDenySpec | undefined = TOOL_DENY[tool];
  if (!spec) return false;
  const shortValue = new Set([...(spec.shortValue ?? "")]);
  const longValue = new Set(spec.longValue ?? []);
  const shortForbidden = spec.shorts ?? "";
  return walkOptions(args, { shortValue, longValue }, (opt) => {
    if (opt.long) {
      if (matchesLong(opt.name, spec.longs)) return true;
      if (tool === "eslint" && opt.name === "format") {
        return !opt.value || !ESLINT_FORMATTERS.includes(opt.value);
      }
      if (tool === "mocha" && opt.name === "reporter") {
        return !opt.value || !MOCHA_REPORTERS.includes(opt.value);
      }
      return false;
    }
    if (shortForbidden.includes(opt.name)) return true;
    if (tool === "eslint" && opt.name === "f") {
      return !opt.value || !ESLINT_FORMATTERS.includes(opt.value);
    }
    if (tool === "mocha" && opt.name === "R") {
      return !opt.value || !MOCHA_REPORTERS.includes(opt.value);
    }
    return false;
  });
}

const TSC_FORBIDDEN_LONGS = [
  "config",
  "config-file",
  "require",
  "import",
  "loader",
  "plugin",
  "plugins",
  "rulesdir",
  "resolve-plugins-relative-to",
  "globalsetup",
  "setupfiles",
  "rootdir",
];

function checkTsc(args: readonly string[], projectRoot?: string): boolean {
  let buildMode = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "--") break;
    if (tok.startsWith("-") && tok.length > 1) {
      if (tok === "-p" || tok === "--project") {
        const val = args[i + 1];
        if (!val || !isInsideProject(val, projectRoot)) return true;
        i++;
        continue;
      }
      if (tok.startsWith("--project=")) {
        if (!isInsideProject(tok.slice(10), projectRoot)) return true;
        continue;
      }
      if (tok.startsWith("-p") && !tok.startsWith("--") && tok.length > 2) {
        if (!isInsideProject(tok.slice(2), projectRoot)) return true;
        continue;
      }
      if (tok === "-b" || tok === "--build") {
        buildMode = true;
        continue;
      }
      if (tok.startsWith("--")) {
        const name = tok.slice(2).split("=")[0]?.toLowerCase() ?? "";
        if (matchesLong(name, TSC_FORBIDDEN_LONGS)) return true;
      }
      continue;
    }
    if (buildMode && !isInsideProject(tok, projectRoot)) return true;
  }
  return false;
}

function checkPlainTool(tool: string, args: readonly string[], projectRoot?: string): boolean {
  if (tool === "make") return checkMake(args);
  if (tool === "rg") return disallowedByAllowList(args, RG_SPEC);
  if (tool === "sort") return disallowedByAllowList(args, SORT_SPEC);
  if (tool === "tsc") return checkTsc(args, projectRoot);
  if (!TOOL_DENY[tool]) return false;
  return checkToolDeny(tool, args, projectRoot);
}

function checkPython(rest: readonly string[], projectRoot?: string): boolean {
  if (rest.length === 0) return true;
  if (rest[0] === "-m") {
    const mod = rest[1]?.toLowerCase();
    if (!mod || !PYTHON_ALLOWED_MODULES.includes(mod)) return true;
    const tail = rest.slice(2);
    if (mod === "pytest" || mod === "mypy" || mod === "ruff" || mod === "black") return checkToolDeny(mod, tail, projectRoot);
    return false;
  }
  return !isLocalScriptFile(rest[0], projectRoot);
}

export { checkCargo, checkDotnet, checkGo, checkJsPm, checkPlainTool, checkPython, PYTHON_EXE_RE };
