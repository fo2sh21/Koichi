import { join, resolve } from "node:path";
import { safeCanonicalAbs } from "../tools/path-policy.ts";
import { norm } from "../tools/paths.ts";
import type { SkillAuthoredStore } from "./authored-store.ts";
import type { SkillCheckStore } from "./check-store.ts";
import type { SkillKey, SkillSettingsStore, SkillVersion } from "./settings-store.ts";
import type { Skill, SkillCheck, SkillLayer, SkillSetting, SkillWarning } from "./types.ts";

export type SkillOpenWho = "model" | "user" | "compaction";

export type SkillState =
  | "on"
  | "unchecked"
  | "off"
  | "held"
  | "flagged"
  | "needs-approval"
  | "missing-tool"
  | "pair-conflict"
  | "pair-loser";

export interface SkillStatus {
  name: string;
  layer: SkillLayer;
  dir: string;
  hash: string;
  textOnly: boolean;
  manual: boolean;
  state: SkillState;
  usable: boolean;
  listable: boolean;
  unchecked: boolean;
  lifted: boolean;
  reason?: string;
  winner?: string;
  warning?: string;
  setting: SkillSetting;
  check: SkillCheck | null;
}

export type SkillOpenResult =
  | { ok: true; skill: Skill; text: string; hash: string; who: SkillOpenWho; warning?: SkillWarning }
  | { ok: false; reason: string; changed?: boolean; winner?: string; warning?: SkillWarning };

export function skillKeyOf(skill: Pick<Skill, "layer" | "name" | "dir">): SkillKey {
  return skill.layer === "user"
    ? { layer: "user", name: skill.name }
    : { layer: "project", name: skill.name, dir: skill.dir };
}

export function skillVersionOf(skill: Pick<Skill, "layer" | "name" | "dir" | "hash">): SkillVersion {
  return { ...skillKeyOf(skill), hash: skill.hash };
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_REQUIRES_TOOLS = 32;

export function canonicalSkillFile(dir: string): string {
  return safeCanonicalAbs(join(resolve(dir), "SKILL.md"));
}

export function isApprovedOrAuthored(
  skill: Skill,
  isApproved: (s: Skill) => boolean,
  authored: SkillAuthoredStore,
): boolean {
  if (skill.layer === "user" || skill.textOnly) return true;
  return isApproved(skill) || authored.isAuthored(skill.dir, skill.hash);
}

export interface ComputeStatusInput {
  skills: readonly Skill[];
  settingsStore: SkillSettingsStore;
  checkStore: SkillCheckStore;
  authoredStore: SkillAuthoredStore;
  isApproved: (skill: Skill) => boolean;
  toolNames: ReadonlySet<string>;
  attended: boolean;
  sessionLifted: ReadonlyMap<string, string>;
  changedNeedCheck: ReadonlySet<string>;
  shadowed?: readonly { dir: string; reason: string; copyOf?: string }[];
}

export interface ComputedStatuses {
  byName: Map<string, Skill>;
  statusByName: Map<string, SkillStatus>;
  refusedFiles: Map<string, string>;
  runtimeWarnings: SkillWarning[];
}

export function isLiftableStatus(status: SkillStatus): boolean {
  if (status.state === "pair-loser" || status.state === "pair-conflict") return true;
  return status.manual && (status.state === "on" || status.state === "unchecked");
}

interface Beat {
  from: string;
  to: string;
  kind: "pick" | "layer";
}

function addNeighbor(map: Map<string, Set<string>>, a: string, b: string): void {
  let set = map.get(a);
  if (!set) {
    set = new Set();
    map.set(a, set);
  }
  set.add(b);
}

function pickCyclePartners(names: readonly string[], beats: readonly Beat[]): Map<string, Set<string>> {
  const adj = new Map<string, string[]>();
  for (const name of names) adj.set(name, []);
  for (const beat of beats) adj.get(beat.from)?.push(beat.to);
  let nextIndex = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const partners = new Map<string, Set<string>>();

  const connect = (name: string) => {
    index.set(name, nextIndex);
    low.set(name, nextIndex);
    nextIndex++;
    stack.push(name);
    onStack.add(name);
    for (const to of adj.get(name) ?? []) {
      if (!index.has(to)) {
        connect(to);
        low.set(name, Math.min(low.get(name)!, low.get(to)!));
      } else if (onStack.has(to)) {
        low.set(name, Math.min(low.get(name)!, index.get(to)!));
      }
    }
    if (low.get(name) !== index.get(name)) return;
    const component: string[] = [];
    while (stack.length > 0) {
      const member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
      if (member === name) break;
    }
    if (component.length < 2) return;
    for (const member of component) {
      const set = partners.get(member) ?? new Set<string>();
      for (const other of component) if (other !== member) set.add(other);
      partners.set(member, set);
    }
  };
  for (const name of names) if (!index.has(name)) connect(name);
  return partners;
}

function resolvePairs(
  eligible: readonly Skill[],
  settingsStore: SkillSettingsStore,
  checkStore: SkillCheckStore,
  statusByName: Map<string, SkillStatus>,
): void {
  const skills = [...eligible].sort((a, b) => compareText(a.name, b.name));
  const names = skills.map((skill) => skill.name);
  const beats: Beat[] = [];
  const conflicts = new Map<string, Set<string>>();

  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const a = skills[i]!;
      const b = skills[j]!;
      const verdict = checkStore.pair(a.hash, b.hash);
      if (!verdict?.sameJob) continue;
      const picked = settingsStore.chosen(skillVersionOf(a), skillVersionOf(b));
      if (picked) {
        const winner = picked.layer === a.layer && picked.name === a.name ? a : b;
        const loser = winner === a ? b : a;
        beats.push({ from: winner.name, to: loser.name, kind: "pick" });
        continue;
      }
      if (a.layer !== b.layer) {
        const winner = a.layer === "user" ? a : b;
        const loser = winner === a ? b : a;
        beats.push({ from: winner.name, to: loser.name, kind: "layer" });
        continue;
      }
      addNeighbor(conflicts, a.name, b.name);
      addNeighbor(conflicts, b.name, a.name);
    }
  }

  type LoserInfo = { winner: string; kind: "pick" | "layer" };
  const blocked = new Set<string>();
  const cyclePartners = new Map<string, Set<string>>();
  let winners: string[] = [];
  let losers = new Map<string, LoserInfo>();

  for (let guard = 0; guard <= names.length + 1; guard++) {
    const alive = new Set(names.filter((name) => !blocked.has(name)));
    winners = [];
    losers = new Map();
    let discovered = false;
    while (alive.size > 0) {
      const sources = [...alive].filter((name) => !beats.some((beat) => beat.to === name && alive.has(beat.from)));
      if (sources.length === 0) {
        const cycles = pickCyclePartners(
          [...alive].sort(compareText),
          beats.filter((beat) => alive.has(beat.from) && alive.has(beat.to)),
        );
        const groups =
          cycles.size > 0
            ? cycles
            : new Map([...alive].map((name) => [name, new Set([...alive].filter((other) => other !== name))] as const));
        for (const [name, partners] of groups) {
          blocked.add(name);
          cyclePartners.set(name, new Set(partners));
        }
        discovered = true;
        break;
      }
      const sourceSet = new Set(sources);
      for (const name of sources) {
        winners.push(name);
        alive.delete(name);
      }
      for (const name of names) {
        if (sourceSet.has(name) || losers.has(name) || blocked.has(name)) continue;
        const hits = beats.filter((beat) => beat.to === name && sourceSet.has(beat.from));
        if (hits.length === 0) continue;
        hits.sort((x, y) => (x.kind === y.kind ? compareText(x.from, y.from) : x.kind === "pick" ? -1 : 1));
        losers.set(name, { winner: hits[0]!.from, kind: hits[0]!.kind });
        alive.delete(name);
      }
    }
    if (discovered) continue;
    const winnerSet = new Set(winners);
    const fresh = winners.filter((name) => {
      const set = conflicts.get(name);
      if (!set) return false;
      for (const other of set) if (winnerSet.has(other)) return true;
      return false;
    });
    if (fresh.length === 0) break;
    for (const name of fresh) blocked.add(name);
  }

  const partnersOf = new Map<string, Set<string>>();
  const addPartner = (a: string, b: string) => {
    if (a === b || !blocked.has(b)) return;
    const set = partnersOf.get(a) ?? new Set<string>();
    set.add(b);
    partnersOf.set(a, set);
  };
  for (const name of blocked) {
    for (const other of conflicts.get(name) ?? []) addPartner(name, other);
    for (const other of cyclePartners.get(name) ?? []) addPartner(name, other);
  }

  for (const skill of skills) {
    const name = skill.name;
    const status = statusByName.get(name)!;
    const loser = losers.get(name);
    if (loser) {
      status.usable = false;
      status.listable = false;
      status.state = "pair-loser";
      status.winner = loser.winner;
      status.reason =
        loser.kind === "pick"
          ? `skill "${name}" is off because "${loser.winner}" was picked for the same job`
          : `skill "${name}" is off because your skill "${loser.winner}" does the same job`;
      continue;
    }
    if (!blocked.has(name)) continue;
    status.usable = false;
    status.listable = false;
    status.state = "pair-conflict";
    const others = [...(partnersOf.get(name) ?? [])].sort(compareText);
    status.reason = `skill "${name}" does the same job as ${others.join(", ")}; pick one to turn automatic use back on`;
  }
}

export function computeSkillStatuses(input: ComputeStatusInput): ComputedStatuses {
  const byName = new Map<string, Skill>();
  const statusByName = new Map<string, SkillStatus>();
  const refusedFiles = new Map<string, string>();
  const copies: { dir: string; of: string }[] = [];
  for (const hidden of input.shadowed ?? []) {
    if (hidden.copyOf !== undefined) {
      copies.push({ dir: hidden.dir, of: hidden.copyOf });
      continue;
    }
    refusedFiles.set(norm(canonicalSkillFile(hidden.dir)), hidden.reason);
  }
  const runtimeWarnings: SkillWarning[] = [];
  const checkBlockedNames = new Set<string>();
  const eligible: Skill[] = [];

  for (const skill of input.skills) {
    byName.set(skill.name, skill);
    const setting = input.settingsStore.get(skillKeyOf(skill)) ?? {};
    const check = input.checkStore.check(skill.hash);
    const manual = skill.manualOnly || setting.use === "manual";
    const acceptedUnchecked = check?.outcome === "unchecked" && setting.acceptedHash === skill.hash;
    const checkBlocked =
      skill.layer === "project" &&
      (check === null ||
        (check.outcome === "unchecked" && !acceptedUnchecked) ||
        (check.outcome === "flagged" && setting.acceptedHash !== skill.hash) ||
        input.changedNeedCheck.has(skill.name));
    if (checkBlocked) checkBlockedNames.add(skill.name);

    const base: SkillStatus = {
      name: skill.name,
      layer: skill.layer,
      dir: skill.dir,
      hash: skill.hash,
      textOnly: skill.textOnly,
      manual,
      state: "on",
      usable: true,
      listable: !manual,
      unchecked: false,
      lifted: false,
      setting,
      check,
    };

    if (setting.use === "off") {
      base.state = "off";
      base.usable = false;
      base.listable = false;
      base.reason = `skill "${skill.name}" is turned off`;
    } else if (
      skill.layer === "project" &&
      !skill.textOnly &&
      !isApprovedOrAuthored(skill, input.isApproved, input.authoredStore)
    ) {
      base.state = "needs-approval";
      base.usable = false;
      base.listable = false;
      base.reason = `skill "${skill.name}" has scripts and needs approval`;
    } else {
      if (skill.requiresTools.length > MAX_REQUIRES_TOOLS || skill.requiresTools.some((t) => !TOOL_NAME_RE.test(t))) {
        base.state = "missing-tool";
        base.usable = false;
        base.listable = false;
        base.reason = `skill "${skill.name}" has an invalid requires-tools entry`;
      } else {
        const missing = skill.requiresTools.filter((t) => !input.toolNames.has(t));
        if (missing.length > 0) {
          base.state = "missing-tool";
          base.usable = false;
          base.listable = false;
          base.reason = `skill "${skill.name}" needs tool ${missing.join(", ")}`;
        }
      }
      if (base.state === "missing-tool") {
        // Invalid or missing required tool already handled above.
      } else if (input.changedNeedCheck.has(skill.name) && skill.layer === "project") {
        base.state = "held";
        base.usable = false;
        base.listable = false;
        base.reason = `skill ${skill.name} changed`;
      } else if (check?.outcome === "flagged") {
        if (skill.layer === "project") {
          if (setting.acceptedHash === skill.hash) {
            base.state = "on";
            base.usable = true;
          } else {
            base.state = "flagged";
            base.usable = false;
            base.listable = false;
            base.reason = `skill "${skill.name}" was flagged by check`;
          }
        } else {
          base.state = "on";
          base.usable = true;
          base.warning = `skill "${skill.name}" was flagged by check`;
          runtimeWarnings.push({ path: join(skill.dir, "SKILL.md"), message: base.warning });
        }
      } else if (check === null || check.outcome === "unchecked" || input.changedNeedCheck.has(skill.name)) {
        if (skill.layer === "project" && acceptedUnchecked && !input.changedNeedCheck.has(skill.name)) {
          base.state = "on";
          base.usable = true;
          base.unchecked = true;
        } else if (skill.layer === "project") {
          base.state = "held";
          base.usable = false;
          base.listable = false;
          base.reason = input.attended
            ? `skill "${skill.name}" is waiting for a safety check`
            : `skill "${skill.name}" needs a safety check (not run unattended)`;
        } else {
          base.state = "unchecked";
          base.usable = true;
          base.unchecked = true;
        }
      }
    }

    statusByName.set(skill.name, base);
    if (base.usable) eligible.push(skill);
  }

  resolvePairs(eligible, input.settingsStore, input.checkStore, statusByName);

  for (const status of statusByName.values()) {
    const liftedHash = input.sessionLifted.get(status.name);
    status.lifted = liftedHash === status.hash && isLiftableStatus(status);
    const checkBlocked = checkBlockedNames.has(status.name);
    const shouldRefuse =
      status.state === "off" ||
      (status.state === "pair-loser" && !status.lifted) ||
      (status.layer === "project" && (status.state === "held" || status.state === "flagged" || checkBlocked));
    if (shouldRefuse) {
      const key = norm(canonicalSkillFile(status.dir));
      const fallback =
        checkBlocked && status.check?.outcome === "flagged"
          ? `skill "${status.name}" was flagged by check`
          : checkBlocked
            ? input.attended
              ? `skill "${status.name}" is waiting for a safety check`
              : `skill "${status.name}" needs a safety check (not run unattended)`
            : `skill "${status.name}" is turned off`;
      refusedFiles.set(key, status.state === "needs-approval" && checkBlocked ? fallback : (status.reason ?? fallback));
    }
    if (
      !input.attended &&
      status.layer === "project" &&
      (status.state === "held" || status.state === "flagged" || status.state === "needs-approval")
    ) {
      const msg =
        status.state === "needs-approval" && checkBlocked
          ? `skill "${status.name}" needs a safety check (not run unattended)`
          : (status.reason ?? `skill "${status.name}" needs a safety check (not run unattended)`);
      runtimeWarnings.push({
        path: join(status.dir, "SKILL.md"),
        message: msg,
      });
    }
  }

  const refusedBySkill = new Map<string, string>();
  for (const status of statusByName.values()) {
    const reason = refusedFiles.get(norm(canonicalSkillFile(status.dir)));
    if (reason !== undefined) refusedBySkill.set(status.name, reason);
  }
  for (const copy of copies) {
    const reason = refusedBySkill.get(copy.of);
    if (reason !== undefined) refusedFiles.set(norm(canonicalSkillFile(copy.dir)), reason);
  }

  return { byName, statusByName, refusedFiles, runtimeWarnings };
}
