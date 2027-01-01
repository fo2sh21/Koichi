import { resolveOperandAbs, isWinSlashSwitch, stageOperandCandidates } from "./operands.ts";
import { stageWriteTargets } from "./stage-write-targets.ts";
import { exeBaseOf } from "./table.ts";
import { gateWriteTargets } from "./write-programs.ts";
import { walkCommandArgvs } from "./write-targets.ts";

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
    const innerWriteAbs = new Set<string>();
    for (const t of [...gateWriteTargets(exe, innerArgv as string[]), ...stageWriteTargets(exe, innerArgv as string[])]) {
      if (t.length === 0 || isWinSlashSwitch(exe, t)) continue;
      const resolved = resolveOperandAbs(t, base);
      if (!resolved.criticalMsys) innerWriteAbs.add(resolved.abs);
    }
    const candidates = [...stageOperandCandidates(exe, innerArgv), ...gateWriteTargets(exe, innerArgv as string[])];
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
