import { join, resolve } from "node:path";
import { safeCanonicalAbs } from "../tools/path-policy.ts";
import { containedIn, norm } from "../tools/paths.ts";
import { SkillAuthoredStore } from "./authored-store.ts";
import { skillBodyText } from "./body.ts";
import { SkillCheckStore } from "./check-store.ts";
import { findSkills, readSkillFresh } from "./find.ts";
import { SkillSearchIndex, type SimilarSkillPair } from "./index-search.ts";
import { SkillSettingsStore, type SkillKey, type SkillVersion } from "./settings-store.ts";
import { matchesAnyPath } from "./skill-paths.ts";
import { skillStoreLock } from "./store-file.ts";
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
  reason?: string;
  winner?: string;
  warning?: string;
  setting: SkillSetting;
  check: SkillCheck | null;
}

export type SkillOpenResult =
  | { ok: true; skill: Skill; text: string; hash: string; who: SkillOpenWho; warning?: SkillWarning }
  | { ok: false; reason: string; changed?: boolean; winner?: string; warning?: SkillWarning };

export interface SkillSetOptions {
  home?: string;
  projectRoot: string;
  projectTrusted: boolean;
  stateDir: string;
  attended: boolean;
  toolNames: ReadonlySet<string>;
  isApproved: (skill: Skill) => boolean;
  extraWarnings?: readonly SkillWarning[];
}

export function skillKeyOf(skill: Pick<Skill, "layer" | "name" | "dir">): SkillKey {
  return skill.layer === "user"
    ? { layer: "user", name: skill.name }
    : { layer: "project", name: skill.name, dir: skill.dir };
}

function skillVersionOf(skill: Pick<Skill, "layer" | "name" | "dir" | "hash">): SkillVersion {
  return { ...skillKeyOf(skill), hash: skill.hash };
}

export { touchedRelativePaths } from "./skill-paths.ts";

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalDir(dir: string): string {
  return safeCanonicalAbs(resolve(dir));
}

function canonicalSkillFile(dir: string): string {
  return safeCanonicalAbs(join(resolve(dir), "SKILL.md"));
}

function isApprovedOrAuthored(skill: Skill, isApproved: (s: Skill) => boolean, authored: SkillAuthoredStore): boolean {
  if (skill.layer === "user" || skill.textOnly) return true;
  return isApproved(skill) || authored.isAuthored(skill.dir, skill.hash);
}

export class SkillSet {
  private readonly home: string | undefined;
  private readonly projectRoot: string;
  private readonly projectTrusted: boolean;
  private readonly stateDir: string;
  private readonly attended: boolean;
  private readonly isApproved: (skill: Skill) => boolean;
  private readonly extraWarnings: SkillWarning[];
  private toolNames: ReadonlySet<string>;

  readonly settingsStore: SkillSettingsStore;
  readonly checkStore: SkillCheckStore;
  readonly authoredStore: SkillAuthoredStore;

  private skills: Skill[] = [];
  private byName = new Map<string, Skill>();
  private statusByName = new Map<string, SkillStatus>();
  private findWarnings: SkillWarning[] = [];
  private runtimeWarnings: SkillWarning[] = [];
  private refusedFiles = new Map<string, string>();
  private sessionLifted = new Set<string>();
  private changedNeedCheck = new Set<string>();
  private searchIndex: SkillSearchIndex | null = null;
  private indexListKey = "";

  constructor(opts: SkillSetOptions) {
    this.home = opts.home;
    this.projectRoot = resolve(opts.projectRoot);
    this.projectTrusted = opts.projectTrusted;
    this.stateDir = opts.stateDir;
    this.attended = opts.attended;
    this.toolNames = new Set(opts.toolNames);
    this.isApproved = opts.isApproved;
    this.extraWarnings = [...(opts.extraWarnings ?? [])];
    const lock = skillStoreLock(opts.stateDir);
    this.settingsStore = new SkillSettingsStore(opts.stateDir, lock);
    this.checkStore = new SkillCheckStore(opts.stateDir, lock);
    this.authoredStore = new SkillAuthoredStore(opts.stateDir, lock);
    this.refresh(opts.toolNames);
  }

  refresh(toolNames?: ReadonlySet<string>): void {
    if (toolNames) this.toolNames = new Set(toolNames);
    const found = findSkills({
      ...(this.home !== undefined ? { home: this.home } : {}),
      projectRoot: this.projectRoot,
      projectTrusted: this.projectTrusted,
    });
    this.skills = found.skills;
    this.findWarnings = found.warnings;
    this.changedNeedCheck.clear();
    this.recompute();
  }

  close(): void {
    this.searchIndex?.close();
    this.searchIndex = null;
    this.indexListKey = "";
  }

  setToolNames(toolNames: ReadonlySet<string>): void {
    this.toolNames = new Set(toolNames);
    this.recompute();
  }

  private recompute(): void {
    this.byName.clear();
    this.statusByName.clear();
    this.refusedFiles.clear();
    this.runtimeWarnings = [];
    const eligible: Skill[] = [];

    for (const skill of this.skills) {
      this.byName.set(skill.name, skill);
      const setting = this.settingsStore.get(skillKeyOf(skill)) ?? {};
      const check = this.checkStore.check(skill.hash);
      const manual = skill.manualOnly || setting.use === "manual";
      const lifted = this.sessionLifted.has(skill.name);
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
        setting,
        check,
      };

      if (setting.use === "off" && !lifted) {
        base.state = "off";
        base.usable = false;
        base.listable = false;
        base.reason = `skill "${skill.name}" is turned off`;
      } else if (skill.layer === "project" && !skill.textOnly && !isApprovedOrAuthored(skill, this.isApproved, this.authoredStore) && !lifted) {
        base.state = "needs-approval";
        base.usable = false;
        base.listable = false;
        base.reason = `skill "${skill.name}" has scripts and needs approval`;
      } else {
        const missing = skill.requiresTools.filter((t) => !this.toolNames.has(t));
        if (missing.length > 0) {
          base.state = "missing-tool";
          base.usable = false;
          base.listable = false;
          base.reason = `skill "${skill.name}" needs tool ${missing.join(", ")}`;
        } else if (this.changedNeedCheck.has(skill.name) && skill.layer === "project" && !lifted) {
          base.state = "held";
          base.usable = false;
          base.listable = false;
          base.reason = `skill ${skill.name} changed`;
        } else if (check?.outcome === "flagged") {
          if (skill.layer === "project") {
            if (setting.acceptedHash === skill.hash || lifted) {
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
            this.runtimeWarnings.push({ path: join(skill.dir, "SKILL.md"), message: base.warning });
          }
        } else if (check === null || check.outcome === "unchecked" || this.changedNeedCheck.has(skill.name)) {
          if (skill.layer === "project" && !lifted) {
            base.state = "held";
            base.usable = false;
            base.listable = false;
            base.reason = this.attended
              ? `skill "${skill.name}" is waiting for a safety check`
              : `skill "${skill.name}" needs a safety check (not run unattended)`;
          } else {
            base.state = "unchecked";
            base.usable = true;
            base.unchecked = true;
          }
        }
      }

      this.statusByName.set(skill.name, base);
      if (base.usable) eligible.push(skill);
    }

    this.resolvePairs(eligible);

    for (const status of this.statusByName.values()) {
      const shouldRefuse =
        status.state === "off" ||
        status.state === "pair-loser" ||
        (status.layer === "project" && (status.state === "held" || status.state === "flagged"));
      if (shouldRefuse && !this.sessionLifted.has(status.name)) {
        const key = norm(canonicalSkillFile(status.dir));
        this.refusedFiles.set(key, status.reason ?? `skill "${status.name}" is turned off`);
      }
      if (!this.attended && status.layer === "project" && status.state === "held") {
        this.runtimeWarnings.push({
          path: join(status.dir, "SKILL.md"),
          message: status.reason ?? `skill "${status.name}" needs a safety check`,
        });
      }
    }

    this.close();
  }

  private resolvePairs(eligible: readonly Skill[]): void {
    const losers = new Map<string, { winner: string; reason: string }>();
    const conflicts = new Map<string, Set<string>>();

    for (let i = 0; i < eligible.length; i++) {
      for (let j = i + 1; j < eligible.length; j++) {
        const a = eligible[i]!;
        const b = eligible[j]!;
        const verdict = this.checkStore.pair(a.hash, b.hash);
        if (!verdict?.sameJob) continue;
        const picked = this.settingsStore.chosen(skillVersionOf(a), skillVersionOf(b));
        if (picked) {
          const winner = picked.layer === a.layer && picked.name === a.name ? a : b;
          const loser = winner === a ? b : a;
          losers.set(loser.name, {
            winner: winner.name,
            reason: `skill "${loser.name}" is off because "${winner.name}" was picked for the same job`,
          });
          continue;
        }
        if (a.layer !== b.layer) {
          const winner = a.layer === "user" ? a : b;
          const loser = winner === a ? b : a;
          losers.set(loser.name, {
            winner: winner.name,
            reason: `skill "${loser.name}" is off because your skill "${winner.name}" does the same job`,
          });
          continue;
        }
        if (!conflicts.has(a.name)) conflicts.set(a.name, new Set());
        if (!conflicts.has(b.name)) conflicts.set(b.name, new Set());
        conflicts.get(a.name)!.add(b.name);
        conflicts.get(b.name)!.add(a.name);
      }
    }

    for (const [name, info] of losers) {
      if (this.sessionLifted.has(name)) continue;
      const status = this.statusByName.get(name)!;
      status.state = "pair-loser";
      status.usable = false;
      status.listable = false;
      status.winner = info.winner;
      status.reason = info.reason;
    }

    for (const [name, others] of conflicts) {
      if (losers.has(name) || this.sessionLifted.has(name)) continue;
      const status = this.statusByName.get(name)!;
      const list = [...others].sort(compareText).join(", ");
      status.state = "pair-conflict";
      status.usable = false;
      status.listable = false;
      status.reason = `skill "${name}" does the same job as ${list}; pick one to turn automatic use back on`;
    }
  }

  hasSkillTool(): boolean {
    return this.skills.some((skill) => this.settingsStore.get(skillKeyOf(skill))?.use !== "off");
  }

  all(): readonly Skill[] {
    return this.skills;
  }

  skill(name: string): Skill | undefined {
    return this.byName.get(name);
  }

  statuses(): SkillStatus[] {
    return this.skills.map((s) => this.statusByName.get(s.name)!);
  }

  status(name: string): SkillStatus | null {
    return this.statusByName.get(name) ?? null;
  }

  warnings(): SkillWarning[] {
    return [...this.extraWarnings, ...this.findWarnings, ...this.runtimeWarnings];
  }

  pins(): Set<string> {
    const out = new Set<string>();
    for (const skill of this.skills) {
      if (this.settingsStore.get(skillKeyOf(skill))?.pinned === true) out.add(skill.name);
    }
    return out;
  }

  listable(touchedPaths: readonly string[] = []): Skill[] {
    const out: Skill[] = [];
    for (const skill of this.skills) {
      const status = this.statusByName.get(skill.name);
      if (!status?.listable) continue;
      if (!matchesAnyPath(skill, touchedPaths)) continue;
      out.push(skill);
    }
    return out;
  }

  search(query: string, limit: number = 10, touchedPaths: readonly string[] = []): Skill[] {
    const list = this.listable(touchedPaths);
    if (list.length === 0) return [];
    const key = list.map((s) => `${s.name}:${s.hash}`).join("|");
    if (!this.searchIndex || this.indexListKey !== key) {
      this.searchIndex?.close();
      this.searchIndex = new SkillSearchIndex(list);
      this.indexListKey = key;
    }
    return this.searchIndex.search(query, limit);
  }

  liftRefusal(name: string): boolean {
    if (!this.byName.has(name)) return false;
    this.sessionLifted.add(name);
    this.recompute();
    return true;
  }

  isSessionLifted(name: string): boolean {
    return this.sessionLifted.has(name);
  }

  checksNeeded(): Skill[] {
    return this.skills.filter((skill) => {
      if (this.changedNeedCheck.has(skill.name)) return true;
      return this.checkStore.check(skill.hash) === null;
    });
  }

  pairCandidates(limit: number = 20): SimilarSkillPair[] {
    const eligible = this.skills.filter((skill) => {
      const st = this.statusByName.get(skill.name);
      return st !== undefined && (st.state === "on" || st.state === "unchecked" || st.state === "pair-conflict");
    });
    if (eligible.length < 2) return [];
    const idx = new SkillSearchIndex(eligible);
    try {
      const raw = idx.similarPairs(Math.max(limit * 4, 80));
      const out: SimilarSkillPair[] = [];
      for (const pair of raw) {
        if (this.checkStore.pair(pair.a.hash, pair.b.hash) !== null) continue;
        out.push(pair);
        if (out.length >= limit) break;
      }
      return out;
    } finally {
      idx.close();
    }
  }

  refusedFile(abs: string): string | null {
    const canonical = norm(safeCanonicalAbs(resolve(abs)));
    return this.refusedFiles.get(canonical) ?? null;
  }

  allowedSkillRoots(): string[] {
    const out: string[] = [];
    for (const skill of this.skills) {
      if (skill.layer !== "user") continue;
      const st = this.statusByName.get(skill.name);
      if (st?.usable) out.push(canonicalDir(skill.dir));
    }
    return out;
  }

  isAllowedExtraFile(abs: string): boolean {
    const canonical = safeCanonicalAbs(resolve(abs));
    for (const root of this.allowedSkillRoots()) {
      if (containedIn(root, canonical)) return true;
    }
    return false;
  }

  open(
    name: string,
    args?: string,
    who: SkillOpenWho = "model",
    opts?: { maxTokens?: number; allowManual?: boolean },
  ): SkillOpenResult {
    const skill = this.byName.get(name);
    if (!skill) return { ok: false, reason: `unknown skill "${name}"` };
    const status = this.statusByName.get(name)!;
    const lifted = this.sessionLifted.has(name);

    if (!lifted && !status.usable) {
      if (status.state === "pair-conflict" && who === "user") {
        // Off automatic use only; a person can still call it directly.
      } else {
        return {
          ok: false,
          reason: status.reason ?? `skill "${name}" is not available`,
          ...(status.winner ? { winner: status.winner } : {}),
        };
      }
    }
    if (status.manual && who !== "user" && !opts?.allowManual) {
      return { ok: false, reason: `skill "${name}" can only be called by the user` };
    }

    const fresh = readSkillFresh(skill);
    if ("warning" in fresh) {
      return { ok: false, reason: `skill "${name}" could not be read: ${fresh.warning.message}`, warning: fresh.warning };
    }

    let active = fresh.skill;
    let noticeWarning: SkillWarning | undefined;
    if (active.hash !== skill.hash) {
      const idx = this.skills.indexOf(skill);
      if (idx >= 0) this.skills[idx] = active;
      this.byName.set(name, active);
      noticeWarning = { path: join(active.dir, "SKILL.md"), message: `skill ${name} changed` };

      if (active.layer === "project") {
        if (!active.textOnly && !isApprovedOrAuthored(active, this.isApproved, this.authoredStore)) {
          this.recompute();
          return {
            ok: false,
            reason: `skill "${name}" changed and needs approval again`,
            changed: true,
            warning: noticeWarning,
          };
        }
        this.changedNeedCheck.add(name);
        this.recompute();
        return {
          ok: false,
          reason: `skill ${name} changed`,
          changed: true,
          warning: noticeWarning,
        };
      }

      this.changedNeedCheck.add(name);
      this.recompute();
    }

    const text = skillBodyText({ skill: active, args, maxTokens: opts?.maxTokens });
    return {
      ok: true,
      skill: active,
      text,
      hash: active.hash,
      who,
      ...(noticeWarning ? { warning: noticeWarning } : {}),
    };
  }
}
