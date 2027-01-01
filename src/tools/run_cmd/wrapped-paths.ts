import { shellInlineScript } from "./keystore-unwrap.ts";
import { resolveOperandAbs, isWinSlashSwitch, stageOperandCandidates } from "./operands.ts";
import { stageWriteTargets } from "./stage-write-targets.ts";
import { exeBaseOf } from "./table.ts";
import { gateWriteTargets } from "./write-programs.ts";
import { walkCommandArgvs } from "./write-targets.ts";

const SHELL_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DECLARATION_WORDS = new Set(["export", "declare", "typeset", "local", "readonly", "env", "set"]);

function withoutShellAssignments(innerArgv: readonly string[]): { argv: string[]; strippedLeading: boolean } {
  let start = 0;
  while (start < innerArgv.length && SHELL_ASSIGNMENT.test(innerArgv[start]!)) start++;
  if (start >= innerArgv.length) return { argv: [], strippedLeading: start > 0 };
  const argv = innerArgv.slice(start);
  const strippedLeading = start > 0;
  if (!DECLARATION_WORDS.has(exeBaseOf(argv[0]!))) return { argv, strippedLeading };
  return { argv: [argv[0]!, ...argv.slice(1).filter((word) => !SHELL_ASSIGNMENT.test(word))], strippedLeading };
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
    const checked = withoutShellAssignments(innerArgv);
    const checkedArgv = checked.argv;
    const checkedExe = exeBaseOf(checkedArgv[0] ?? "");
    const innerWriteAbs = new Set<string>();
    for (const t of [...gateWriteTargets(exe, innerArgv as string[]), ...stageWriteTargets(exe, innerArgv as string[])]) {
      if (t.length === 0 || isWinSlashSwitch(exe, t)) continue;
      const resolved = resolveOperandAbs(t, base);
      if (!resolved.criticalMsys) innerWriteAbs.add(resolved.abs);
    }
    const script = shellInlineScript(checkedArgv);
    const candidateArgv = script === null ? checkedArgv : checkedArgv.filter((word) => word !== script);
    const equalValues = candidateArgv.slice(1).flatMap((word) => {
      const eq = word.indexOf("=");
      return eq > 0 ? [word.slice(eq + 1)] : [];
    });
    const leadingCommand = checked.strippedLeading && checkedArgv.length > 0 ? [checkedArgv[0]!] : [];
    const candidates = [
      ...stageOperandCandidates(checkedExe, candidateArgv),
      ...equalValues,
      ...leadingCommand,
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
