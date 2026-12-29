import {
  GIT_ALLOWED_SUBS,
  GIT_FORBIDDEN_LONGS,
  GIT_GREP_VALUE_SHORTS,
  GIT_NO_FORCE_SUBS,
  GIT_SAFE_BEFORE,
  PLAIN_ALLOWED_TOOLS,
} from "./hook-answer-command-data.ts";
import {
  checkCargo,
  checkDotnet,
  checkGo,
  checkJsPm,
  checkPlainTool,
  checkPython,
  hasUrl,
  isLocalScriptFile,
  PYTHON_EXE_RE,
} from "./hook-answer-command-rules.ts";

const EXE_SUFFIX_RE = /\.(exe|cmd|bat|com)$/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const JS_PM_EXES = new Set(["npm", "pnpm", "yarn", "bun"]);

function checkGit(rest: readonly string[]): boolean {
  let idx = 0;
  while (idx < rest.length && GIT_SAFE_BEFORE.includes(rest[idx]!)) idx++;
  const sub = rest[idx]?.toLowerCase();
  if (!sub || !GIT_ALLOWED_SUBS.includes(sub)) return true;
  const forbiddenLongs = GIT_NO_FORCE_SUBS.includes(sub) ? [...GIT_FORBIDDEN_LONGS, "force"] : GIT_FORBIDDEN_LONGS;
  const tail = rest.slice(idx + 1);
  for (let i = 0; i < tail.length; i++) {
    const tok = tail[i]!;
    if (tok === "--") break;
    if (tok.startsWith("--") && tok.length > 2) {
      const name = tok.slice(2).split("=")[0]!.toLowerCase();
      if (forbiddenLongs.includes(name)) return true;
      if (name.length >= 3 && forbiddenLongs.some((f) => f.startsWith(name))) return true;
      continue;
    }
    if (!tok.startsWith("-") || tok.length < 2) continue;
    if (sub === "grep") {
      const body = tok.slice(1);
      for (let k = 0; k < body.length; k++) {
        const ch = body[k]!;
        if (ch === "O") return true;
        if (GIT_GREP_VALUE_SHORTS.includes(ch)) {
          if (k === body.length - 1) i++;
          break;
        }
      }
    } else if (tok.startsWith("-c") || tok.startsWith("-x") || tok.startsWith("-O")) {
      return true;
    }
    if (GIT_NO_FORCE_SUBS.includes(sub) && (tok === "-f" || tok === "-D")) return true;
  }
  return false;
}

/**
 * Strict allow-list: returns true (disallowed) unless the command stage is a known-ordinary
 * program, subcommand, and harmless flag set inside the project.
 */
export function stageIsDisallowed(argv: readonly string[], projectRoot?: string): boolean {
  if (argv.length === 0) return true;
  const rawExe = argv[0]!;
  if (rawExe.length === 0 || ENV_ASSIGN_RE.test(rawExe)) return true;
  if (rawExe.includes("/") || rawExe.includes("\\")) return true;
  const exe = rawExe.toLowerCase().replace(EXE_SUFFIX_RE, "");
  const rest = argv.slice(1);
  if (hasUrl(rest)) return true;

  if (exe === "git") return checkGit(rest);
  if (JS_PM_EXES.has(exe)) return checkJsPm(exe, rest, projectRoot);
  if (exe === "node") return !isLocalScriptFile(rest[0], projectRoot);
  if (PYTHON_EXE_RE.test(exe)) return checkPython(rest, projectRoot);
  if (exe === "deno") return rest[0] !== "run" || !isLocalScriptFile(rest[1], projectRoot);
  if (exe === "cargo") return checkCargo(rest);
  if (exe === "go") return checkGo(rest);
  if (exe === "dotnet") return checkDotnet(rest);
  if (PLAIN_ALLOWED_TOOLS.includes(exe)) return checkPlainTool(exe, rest, projectRoot);
  return true;
}
