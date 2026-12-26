import { join, resolve } from "node:path";
import { safeCanonicalAbs } from "../tools/path-policy.ts";
import { containedIn, norm } from "../tools/paths.ts";
import { SkillAuthoredStore } from "./authored-store.ts";
import { skillBodyText } from "./body.ts";
import { SkillCheckStore } from "./check-store.ts";
import { findSkills, readSkillFresh } from "./find.ts";
import { SkillSearchIndex, type SimilarSkillPair } from "./index-search.ts";
import { SkillSettingsStore } from "./settings-store.ts";
import { matchesAnyPath } from "./skill-paths.ts";
import {
  computeSkillStatuses,
  isApprovedOrAuthored,
  skillKeyOf,
  type SkillOpenResult,
  type SkillOpenWho,
  type SkillState,
  type SkillStatus,
} from "./skill-status.ts";
import { skillStoreLock } from "./store-file.ts";
import type { Skill, SkillWarning } from "./types.ts";

export { skillKeyOf };
export { touchedRelativePaths } from "./skill-paths.ts";
export type { SkillOpenResult, SkillOpenWho, SkillState, SkillStatus };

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

function canonicalDir(dir: string): string {
  return safeCanonicalAbs(resolve(dir));
}

export class SkillSet {
  private readonly home: string | undefined;
  private readonly projectRoot: string;
  private readonly projectTrusted: boolean;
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
    const computed = computeSkillStatuses({
      skills: this.skills,
      settingsStore: this.settingsStore,
      checkStore: this.checkStore,
      authoredStore: this.authoredStore,
      isApproved: this.isApproved,
      toolNames: this.toolNames,
      attended: this.attended,
      sessionLifted: this.sessionLifted,
      changedNeedCheck: this.changedNeedCheck,
    });
    this.byName = computed.byName;
    this.statusByName = computed.statusByName;
    this.refusedFiles = computed.refusedFiles;
    this.runtimeWarnings = computed.runtimeWarnings;
    this.close();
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

    const active = fresh.skill;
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
