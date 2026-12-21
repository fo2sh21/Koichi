import { POWERSHELL_EXES } from "./keystore-tables.ts";
import { unwrapOnce } from "./keystore-unwrap.ts";
import { parseCommand } from "./parse.ts";
import { exeBaseOf } from "./table.ts";
import { isVercelExe } from "./vercel.ts";

const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const NPX_EXES = new Set(["npx", "bunx", "pnpx"]);
const MAX_DEPTH = 5;

function shellScriptIndex(exe: string, rest: readonly string[]): number {
  if (POSIX_SHELLS.has(exe)) {
    return rest.findIndex((a) => /^-[A-Za-z]*c$/.test(a));
  }
  if (exe === "cmd") {
    return rest.findIndex((a) => /^[/-][ck]$/i.test(a));
  }
  if (POWERSHELL_EXES.has(exe)) {
    return rest.findIndex((a) => /^[/-](command|c)$/i.test(a));
  }
  return -1;
}

function isShellExe(exe: string): boolean {
  return POSIX_SHELLS.has(exe) || exe === "cmd" || POWERSHELL_EXES.has(exe);
}

function skipNpxFlags(rest: readonly string[]): string[] {
  let i = 0;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-p" || a === "--package") {
      i += 2;
      continue;
    }
    if (a.startsWith("--package=")) {
      i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      i++;
      continue;
    }
    break;
  }
  return [...rest.slice(i)];
}

function scriptStages(script: string): string[][] {
  if (script.length === 0) return [];
  const parsed = parseCommand(script);
  return parsed.ok ? parsed.chain.stages.map((s) => [...s.argv]) : [];
}

function directInner(argv: readonly string[]): string[][] {
  if (argv.length === 0) return [];
  const exe = exeBaseOf(argv[0] ?? "");
  const rest = argv.slice(1);
  if (isShellExe(exe)) {
    const at = shellScriptIndex(exe, rest);
    if (at < 0 || at + 1 >= rest.length) return [];
    return scriptStages(POSIX_SHELLS.has(exe) ? rest[at + 1]! : rest.slice(at + 1).join(" "));
  }
  if (NPX_EXES.has(exe)) {
    const call = rest.findIndex((a) => a === "-c" || a === "--call");
    if (call >= 0) return call + 1 < rest.length ? scriptStages(rest[call + 1]!) : [];
    const inner = skipNpxFlags(rest);
    return inner.length > 0 ? [inner] : [];
  }
  if (exe === "bun" && rest[0] === "x") {
    const inner = skipNpxFlags(rest.slice(1));
    return inner.length > 0 ? [inner] : [];
  }
  const unwrapped = unwrapOnce(argv);
  if (!unwrapped || unwrapped.length === 0) return [];
  return [[...unwrapped]];
}

function collect(argv: readonly string[], depth: number, out: string[][]): void {
  if (depth >= MAX_DEPTH) return;
  for (const inner of directInner(argv)) {
    out.push(inner);
    collect(inner, depth + 1, out);
  }
}

export function wrappedArgvs(argv: readonly string[]): string[][] {
  const out: string[][] = [];
  collect(argv, 0, out);
  return out;
}

export function commandTaintsOutput(command: string): boolean {
  if (command.length === 0) return false;
  const parsed = parseCommand(command);
  if (!parsed.ok) return false;
  return parsed.chain.stages.some((s) =>
    [s.argv, ...wrappedArgvs(s.argv)].some((argv) => isVercelExe(exeBaseOf(argv[0] ?? ""))),
  );
}
