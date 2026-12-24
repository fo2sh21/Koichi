import type { EffectClass, Reversibility, ToolTier } from "../../tools/contracts.ts";

export type PermCategory =
  | "readProject"
  | "writeProject"
  | "irreversible"
  | "readOutside"
  | "writeOutside"
  | "cmdReadOnly"
  | "cmd"
  | "cmdRisky"
  | "network"
  | "publish"
  | "system"
  | "harnessConfig";

export interface CallFacts {
  tier: ToolTier;
  effectClass: EffectClass;
  readOnly: boolean;
  inProjectRoot: boolean;
  outsideWrite: boolean;
  outsideReadOnly?: true;
  outsideUnclear?: true;
  webRead?: true;
  alsoEffects?: readonly EffectClass[];
  reversibility: Reversibility;
  /** The arguments repeat text from a recent tool result. Costs a transcript read, so asked only when it matters. */
  untrustedArgs?: () => boolean;
}

function addEffect(out: Set<PermCategory>, effectClass: EffectClass, facts: CallFacts): void {
  switch (effectClass) {
    case "file_write":
    case "git_commit":
      if (facts.inProjectRoot) out.add("writeProject");
      break;
    case "process_spawn":
      out.add(facts.readOnly ? "cmdReadOnly" : "cmd");
      break;
    case "gui_action":
      out.add("cmd");
      break;
    case "opaque":
      out.add("cmdRisky");
      break;
    case "network_call":
      out.add("network");
      break;
    case "external_service":
      out.add("publish");
      break;
    case "persistent_effect":
    case "spawn":
      out.add("system");
      break;
    case "self_config":
      out.add("harnessConfig");
      break;
  }
}

export function categoriesFor(facts: CallFacts): PermCategory[] {
  const out = new Set<PermCategory>();
  if (facts.tier === "read" || facts.effectClass === "read") {
    out.add(facts.inProjectRoot ? "readProject" : "readOutside");
    return [...out];
  }
  for (const effectClass of [facts.effectClass, ...(facts.alsoEffects ?? [])]) addEffect(out, effectClass, facts);
  if (!facts.inProjectRoot || facts.outsideWrite) out.add(facts.outsideReadOnly === true || (facts.outsideUnclear === true && facts.inProjectRoot) ? "readOutside" : "writeOutside");
  if (facts.reversibility === "irreversible") out.add("irreversible");
  return [...out];
}
