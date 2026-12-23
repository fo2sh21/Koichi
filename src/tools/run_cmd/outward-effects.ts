import type { EffectClass } from "../contracts.ts";
import { wrappedArgvs } from "./keystore-unwrap.ts";
import { classifyStage, exeBaseOf, gitSubcommand } from "./table.ts";

const OUTWARD: ReadonlySet<EffectClass> = new Set(["external_service", "persistent_effect", "self_config"]);

export function isGitPushArgv(argv: readonly string[]): boolean {
  if (argv.length < 2 || exeBaseOf(argv[0]!) !== "git") return false;
  const sub = gitSubcommand(argv.slice(1));
  if (sub[0] === "push" || sub[0] === "send-pack" || sub[0] === "http-push") return true;
  return (sub[0] === "subtree" || sub[0] === "lfs") && sub[1] === "push";
}

// One effect class per command would let `npx y && git push` pass as merely opaque, so these are reported beside it.
export function outwardEffects(argv: readonly string[]): EffectClass[] {
  const out: EffectClass[] = [];
  for (const candidate of [argv, ...wrappedArgvs(argv)]) {
    if (candidate.length === 0) continue;
    if (isGitPushArgv(candidate)) out.push("external_service");
    const { effectClass } = classifyStage([...candidate]);
    if (OUTWARD.has(effectClass)) out.push(effectClass);
  }
  return out;
}
