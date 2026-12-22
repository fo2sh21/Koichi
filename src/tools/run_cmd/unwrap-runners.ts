import { exeBaseOf } from "./table.ts";
import {
  bunSubcommandIndex,
  NPM_VALUE_FLAGS,
  NPX_VALUE_FLAGS,
  PIPX_VALUE_FLAGS,
  PNPM_VALUE_FLAGS,
  stripPackageVersion,
  UVX_VALUE_FLAGS,
  YARN_VALUE_FLAGS,
} from "./unwrap-tables.ts";

export const INFO_FLAGS = new Set(["-h", "--help", "-v", "--version", "-V"]);
export const HELP_FLAGS = new Set(["-h", "--help"]);

function skipRunnerOptions(
  rest: readonly string[],
  valueFlags: ReadonlySet<string>,
  infoFlags: ReadonlySet<string>,
): string[] | null {
  let i = 0;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (infoFlags.has(a)) return null;
    if (a.startsWith("--") && a.includes("=")) {
      i++;
      continue;
    }
    if (valueFlags.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      i++;
      continue;
    }
    break;
  }
  if (i >= rest.length) return null;
  const tail = [...rest.slice(i)];
  tail[0] = stripPackageVersion(tail[0]!);
  return tail;
}

function findRunnerCallScript(rest: readonly string[], valueFlags: ReadonlySet<string>): string | null {
  let i = 0;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") break;
    if (a === "-c" || a === "--call") return i + 1 < rest.length ? rest[i + 1]! : null;
    if (a.startsWith("--call=")) return a.slice("--call=".length);
    if (HELP_FLAGS.has(a)) return null;
    if (a.startsWith("--") && a.includes("=")) {
      i++;
      continue;
    }
    if (valueFlags.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      i++;
      continue;
    }
    break;
  }
  return null;
}

export function runnerScript(argv: readonly string[]): string | null {
  const exe = exeBaseOf(argv[0] ?? "");
  const rest = argv.slice(1);
  if (exe === "npx" || exe === "bunx" || exe === "pnpx") {
    return findRunnerCallScript(rest, NPX_VALUE_FLAGS);
  }
  if (exe === "npm") {
    const after = skipRunnerOptions(rest, NPM_VALUE_FLAGS, INFO_FLAGS);
    if (!after || (after[0] !== "exec" && after[0] !== "x")) return null;
    return findRunnerCallScript(after.slice(1), NPX_VALUE_FLAGS);
  }
  return null;
}

export function unwrapPackageRunnerDirect(exe: string, rest: readonly string[]): string[][] | null {
  if (exe === "npx" || exe === "bunx" || exe === "pnpx") {
    const inner = skipRunnerOptions(rest, NPX_VALUE_FLAGS, INFO_FLAGS);
    return inner ? [inner] : [];
  }
  if (exe === "npm") {
    const after = skipRunnerOptions(rest, NPM_VALUE_FLAGS, INFO_FLAGS);
    if (!after || (after[0] !== "exec" && after[0] !== "x")) return null;
    const inner = skipRunnerOptions(after.slice(1), NPX_VALUE_FLAGS, HELP_FLAGS);
    return inner ? [inner] : [];
  }
  if (exe === "pnpm") {
    const after = skipRunnerOptions(rest, PNPM_VALUE_FLAGS, INFO_FLAGS);
    if (!after || (after[0] !== "exec" && after[0] !== "dlx")) return null;
    const inner = skipRunnerOptions(after.slice(1), PNPM_VALUE_FLAGS, HELP_FLAGS);
    return inner ? [inner] : [];
  }
  if (exe === "yarn") {
    const after = skipRunnerOptions(rest, YARN_VALUE_FLAGS, INFO_FLAGS);
    if (!after || (after[0] !== "dlx" && after[0] !== "exec")) return null;
    const inner = skipRunnerOptions(after.slice(1), YARN_VALUE_FLAGS, HELP_FLAGS);
    return inner ? [inner] : [];
  }
  if (exe === "bun") {
    const sub = bunSubcommandIndex(rest);
    if (rest[sub] !== "x") return null;
    const inner = skipRunnerOptions(rest.slice(sub + 1), NPX_VALUE_FLAGS, HELP_FLAGS);
    return inner ? [inner] : [];
  }
  if (exe === "uvx") {
    const inner = skipRunnerOptions(rest, UVX_VALUE_FLAGS, INFO_FLAGS);
    return inner ? [inner] : [];
  }
  if (exe === "pipx") {
    const after = skipRunnerOptions(rest, PIPX_VALUE_FLAGS, INFO_FLAGS);
    if (!after || after[0] !== "run") return null;
    const inner = skipRunnerOptions(after.slice(1), PIPX_VALUE_FLAGS, HELP_FLAGS);
    return inner ? [inner] : [];
  }
  return null;
}
