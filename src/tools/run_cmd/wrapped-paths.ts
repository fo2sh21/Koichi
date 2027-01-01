import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { shellInlineScript } from "./keystore-unwrap.ts";
import { scriptNamesKeyFolder } from "./key-folder-text.ts";
import { resolveOperandAbs, isWinSlashSwitch, stageOperandCandidates } from "./operands.ts";
import { stageWriteTargets } from "./stage-write-targets.ts";
import { exeBaseOf } from "./table.ts";
import { gateWriteTargets } from "./write-programs.ts";
import { walkCommandArgvs } from "./write-targets.ts";

const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DECLARATION_WORDS = new Set(["export", "declare", "typeset", "local", "readonly", "env", "set"]);

function homeRelative(value: string): string | null {
  const match = /^(?:~|\$(?:env:)?(?:HOME|USERPROFILE)(?![A-Za-z0-9_])|\$\{(?:env:)?(?:HOME|USERPROFILE)\}|%USERPROFILE%)/i.exec(value);
  if (!match) return null;
  const rest = value.slice(match[0].length);
  return rest.length === 0 || rest[0] === "/" || rest[0] === "\\" ? rest : null;
}

// `-Dconfig=app.db` is a normal option, so a relative value is not refused for its database ending alone.
function withoutDatabaseEnding(value: string): string {
  return value.replace(/\.db(?:-wal|-shm)?$/i, "");
}

function isAbsOrHomePath(value: string): boolean {
  return isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") || homeRelative(value) !== null;
}

function withoutShellAssignments(innerArgv: readonly string[]): string[] {
  let start = 0;
  while (start < innerArgv.length && SHELL_ASSIGNMENT.test(innerArgv[start]!)) start++;
  const argv = innerArgv.slice(start);
  if (!DECLARATION_WORDS.has(exeBaseOf(argv[0] ?? ""))) return argv;
  return [argv[0]!, ...argv.slice(1).filter((word) => !SHELL_ASSIGNMENT.test(word))];
}

export function wrappedSecretDenyReason(
  argv: readonly string[],
  cwdAbs: string,
  opts: { secretPath: (abs: string) => boolean; policyWrite: (abs: string) => boolean },
): string | null {
  const seen = new Set<string>();
  let denied: string | null = null;
  walkCommandArgvs(argv, cwdAbs, (innerArgv, innerCwd) => {
    if (denied !== null) return;
    const key = `${innerCwd ?? ""}\0${JSON.stringify(innerArgv)}`;
    if (seen.has(key)) return;
    seen.add(key);
    const base = innerCwd ?? cwdAbs;
    const exe = exeBaseOf(innerArgv[0] ?? "");
    if (exe.length === 0) return;
    const checkedArgv = withoutShellAssignments(innerArgv);
    const checkedExe = exeBaseOf(checkedArgv[0] ?? "");
    const innerWriteAbs = new Set<string>();
    for (const t of [...gateWriteTargets(exe, innerArgv as string[]), ...stageWriteTargets(exe, innerArgv as string[])]) {
      if (t.length === 0 || isWinSlashSwitch(exe, t)) continue;
      const resolved = resolveOperandAbs(t, base);
      if (!resolved.criticalMsys) innerWriteAbs.add(resolved.abs);
    }
    const script = shellInlineScript(checkedArgv);
    if (script !== null && scriptNamesKeyFolder(script)) {
      denied = "secret path refused";
      return;
    }
    const candidateArgv = script === null ? checkedArgv : checkedArgv.filter((word) => word !== script);
    const attachedValues = candidateArgv.slice(1).flatMap((word) => {
      const eq = word.indexOf("=");
      const flagValue = /^-[A-Za-z]+:(.+)$/.exec(word)?.[1];
      const singleDash = word.startsWith("-");
      const eqValues: string[] = [];
      // stageOperandCandidates reads `--flag=value`, and knows which git flags hold text instead of a path.
      if (eq > 0 && !word.startsWith("--")) {
        const value = word.slice(eq + 1);
        if (!singleDash) eqValues.push(value);
        else if (isAbsOrHomePath(value)) {
          const rest = homeRelative(value);
          eqValues.push(rest !== null ? homedir() + rest.replace(/\\/g, "/") : value);
        } else eqValues.push(withoutDatabaseEnding(value));
      }
      return [...eqValues, ...(flagValue !== undefined ? [flagValue] : [])];
    });
    const candidates = [
      ...stageOperandCandidates(checkedExe, candidateArgv),
      ...attachedValues,
      ...checkedArgv.slice(0, 1),
      ...gateWriteTargets(exe, innerArgv as string[]),
    ];
    for (const c of candidates) {
      if (c.length === 0 || isWinSlashSwitch(exe, c)) continue;
      const resolved = resolveOperandAbs(c, base);
      if (resolved.criticalMsys) continue;
      if (opts.secretPath(resolved.abs) && !(innerWriteAbs.has(resolved.abs) && opts.policyWrite(resolved.abs))) {
        denied = "secret path refused";
        return;
      }
    }
  });
  return denied;
}
