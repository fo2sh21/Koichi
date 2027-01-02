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
  canonicalSkillFile,
  computeSkillStatuses,
  isApprovedOrAuthored,
  isLiftableStatus,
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
  projectTrusted: boolean | (() => boolean);
  stateDir: string;
  attended: boolean;
  toolNames: ReadonlySet<string>;
  isApproved: (skill: Skill) => boolean;
  extraWarnings?: readonly SkillWarning[];
}

function canonicalDir(dir: string): string {
  return safeCanonicalAbs(resolve(dir));
}

export const MAX_FAILED_CHECKS_PER_HASH = 2;

export class SkillSet {
  private readonly home: string | undefined;
  private readonly projectRoot: string;
  private readonly isProjectTrusted: () => boolean;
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
  private changeWarnings: SkillWarning[] = [];
  private runtimeWarnings: SkillWarning[] = [];
  private shadowedSkills: { dir: string; reason: string; copyOf?: string }[] = [];
  private refusedFiles = new Map<string, string>();
  private sessionLifted = new Map<string, string>();
  private withdrawnApprovals = new Set<string>();
  private changedNeedCheck = new Set<string>();
  private failedChecks = new Map<string, number>();
  private searchIndex: SkillSearchIndex | null = null;
  private indexListKey = "";

  constructor(opts: SkillSetOptions) {
    this.home = opts.home;
    this.projectRoot = resolve(opts.projectRoot);
    this.isProjectTrusted = typeof opts.projectTrusted === "function" ? opts.projectTrusted : () => opts.projectTrusted as boolean;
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

  refresh(toolNames?: ReadonlySet<string>, opts?: { keepNotices?: boolean; newTurn?: boolean }): void {
    if (toolNames) this.toolNames = new Set(toolNames);
    if (opts?.newTurn) this.withdrawnApprovals.clear();
    const prevHashes = new Map(this.skills.map((s) => [s.name, s.hash]));
    const found = findSkills({
      ...(this.home !== undefined ? { home: this.home } : {}),
      projectRoot: this.projectRoot,
      projectTrusted: this.isProjectTrusted(),
    });
    if (!opts?.keepNotices) this.changeWarnings = [];
    for (const skill of found.skills) {
      const liftedHash = this.sessionLifted.get(skill.name);
      if (liftedHash !== undefined && liftedHash !== skill.hash) {
        this.sessionLifted.delete(skill.name);
      }
      const prev = prevHashes.get(skill.name);
      if (prev !== undefined && prev !== skill.hash) {
        const path = join(skill.dir, "SKILL.md");
        const message = `skill ${skill.name} changed`;
        if (!this.changeWarnings.some((w) => w.path === path && w.message === message)) {
          this.changeWarnings.push({ path, message });
        }
      }
    }
    this.skills = found.skills;
    this.findWarnings = found.warnings;
    this.shadowedSkills = found.shadowed ?? [];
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

  private applyStatuses(isApproved: (skill: Skill) => boolean): void {
    const computed = computeSkillStatuses({
      skills: this.skills,
      settingsStore: this.settingsStore,
      checkStore: this.checkStore,
      authoredStore: this.authoredStore,
      isApproved,
      toolNames: this.toolNames,
      attended: this.attended,
      sessionLifted: this.sessionLifted,
      changedNeedCheck: this.changedNeedCheck,
      shadowed: this.shadowedSkills,
    });
    this.byName = computed.byName;
    this.statusByName = computed.statusByName;
    this.refusedFiles = computed.refusedFiles;
    this.runtimeWarnings = computed.runtimeWarnings;
    this.close();
  }

  private recompute(): void {
    const approved = new Map<string, boolean>();
    this.applyStatuses((skill) => {
      const ok = this.isApproved(skill);
      approved.set(skill.name, ok);
      return ok;
    });
    for (const name of [...this.withdrawnApprovals]) {
      const skill = this.byName.get(name);
      if (!skill || skill.layer !== "project" || skill.textOnly) {
        this.withdrawnApprovals.delete(name);
        continue;
      }
      const ok = approved.get(name);
      if (ok === true || (ok === undefined && this.isApproved(skill))) this.withdrawnApprovals.delete(name);
    }
  }

  private statusDependsOnStore(skill: Skill): boolean {
    if (skill.layer === "project" && !skill.textOnly) return true;
    return this.settingsStore.get(skillKeyOf(skill)) !== null;
  }

  private refreshStatusFor(name: string): void {
    const previous = this.statusByName;
    const skill = this.byName.get(name);
    if (!skill) return;
    const tracked = skill.layer === "project" && !skill.textOnly;
    let approved = true;
    if (tracked) {
      approved = this.isApproved(skill);
      if (approved) this.withdrawnApprovals.delete(name);
      else if (previous.get(name)?.state !== "needs-approval") this.withdrawnApprovals.add(name);
    }
    this.applyStatuses((s) => {
      if (s.name === name) return tracked ? approved : true;
      const status = previous.get(s.name);
      return status !== undefined && status.state !== "needs-approval";
    });
  }

  private checkWithdrawals(skills: readonly Skill[]): void {
    const previous = this.statusByName;
    const changed = new Map<string, boolean>();
    for (const skill of skills) {
      if (skill.layer !== "project" || skill.textOnly) continue;
      const status = previous.get(skill.name);
      if (status === undefined) continue;
      if (this.withdrawnApprovals.has(skill.name)) {
        const approved = this.isApproved(skill);
        if (!approved) continue;
        this.withdrawnApprovals.delete(skill.name);
        changed.set(skill.name, true);
        continue;
      }
      if (status.state === "needs-approval") continue;
      const approved = this.isApproved(skill);
      if (approved) continue;
      this.withdrawnApprovals.add(skill.name);
      changed.set(skill.name, false);
    }
    if (changed.size === 0) return;
    this.applyStatuses((skill) => {
      const known = changed.get(skill.name);
      if (known !== undefined) return known;
      const status = previous.get(skill.name);
      return status !== undefined && status.state !== "needs-approval";
    });
  }

  approvalRemoved(name: string): boolean {
    return this.withdrawnApprovals.has(name);
  }

  hasSkillTool(): boolean {
    for (const skill of this.skills) {
      const status = this.statusByName.get(skill.name);
      if (!status) continue;
      if (status.usable || status.lifted) return true;
      if (!this.attended) continue;
      if (status.state === "needs-approval") return true;
      if (status.state === "held" && status.check === null) return true;
    }
    return false;
  }

  all(): readonly Skill[] {
    return this.skills;
  }

  skill(name: string): Skill | undefined {
    return this.byName.get(name);
  }

  statuses(): SkillStatus[] {
    this.checkWithdrawals(this.skills);
    return this.skills.map((s) => this.statusByName.get(s.name)!);
  }

  status(name: string): SkillStatus | null {
    const skill = this.byName.get(name);
    if (skill) this.checkWithdrawals([skill]);
    return this.statusByName.get(name) ?? null;
  }

  warnings(): SkillWarning[] {
    return [...this.extraWarnings, ...this.findWarnings, ...this.changeWarnings, ...this.runtimeWarnings];
  }

  pins(): Set<string> {
    const out = new Set<string>();
    for (const skill of this.skills) {
      if (this.settingsStore.get(skillKeyOf(skill))?.pinned === true) out.add(skill.name);
    }
    return out;
  }

  own(): Set<string> {
    const out = new Set<string>();
    for (const skill of this.skills) {
      if (skill.layer !== "project") out.add(skill.name);
    }
    return out;
  }

  listable(touchedPaths: readonly string[] = []): Skill[] {
    this.checkWithdrawals(this.skills);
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

  liftRefusal(name: string): { ok: true } | { ok: false; reason: string } {
    const skill = this.byName.get(name);
    if (!skill) return { ok: false, reason: `unknown skill "${name}"` };
    const status = this.statusByName.get(name)!;
    if (!isLiftableStatus(status)) {
      return {
        ok: false,
        reason: status.reason ?? `cannot lift refusal for skill "${name}" (${status.state})`,
      };
    }
    this.sessionLifted.set(name, skill.hash);
    this.recompute();
    return { ok: true };
  }

  undoLift(name: string): void {
    if (this.sessionLifted.delete(name)) this.recompute();
  }

  isSessionLifted(name: string): boolean {
    const skill = this.byName.get(name);
    const status = this.statusByName.get(name);
    if (!skill || !status) return false;
    return this.sessionLifted.get(name) === skill.hash && isLiftableStatus(status);
  }

  noteCheckFailure(hash: string): void {
    this.failedChecks.set(hash, (this.failedChecks.get(hash) ?? 0) + 1);
  }

  checkAttemptsExhausted(hash: string): boolean {
    return (this.failedChecks.get(hash) ?? 0) >= MAX_FAILED_CHECKS_PER_HASH;
  }

  checksNeeded(): Skill[] {
    return this.skills.filter((skill) => {
      if (this.statusByName.get(skill.name)?.state === "off") return false;
      if (this.checkAttemptsExhausted(skill.hash)) return false;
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
    const names = new Set<string>();
    for (const skill of this.skills) {
      if (norm(canonicalSkillFile(skill.dir)) === canonical && this.statusDependsOnStore(skill)) names.add(skill.name);
    }
    for (const hidden of this.shadowedSkills) {
      if (norm(canonicalSkillFile(hidden.dir)) !== canonical) continue;
      const owner = hidden.copyOf !== undefined ? this.byName.get(hidden.copyOf) : undefined;
      if (owner && this.statusDependsOnStore(owner)) names.add(owner.name);
    }
    for (const name of names) this.refreshStatusFor(name);
    return this.refusedFiles.get(canonical) ?? null;
  }

  allowedSkillRoots(): string[] {
    const out: string[] = [];
    for (const skill of this.skills) {
      if (skill.layer !== "user") continue;
      const st = this.statusByName.get(skill.name);
      if (st?.usable || st?.lifted) out.push(canonicalDir(skill.dir));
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
    opts?: { maxTokens?: number; originalWho?: SkillOpenWho; originalHash?: string },
  ): SkillOpenResult {
    let skill = this.byName.get(name);
    if (!skill) return { ok: false, reason: `unknown skill "${name}"` };
    if (skill.layer === "project" && !this.isProjectTrusted()) {
      this.refresh();
      return { ok: false, reason: "project folder is not trusted" };
    }
    if (this.statusDependsOnStore(skill)) {
      this.refreshStatusFor(name);
      skill = this.byName.get(name) ?? skill;
    }
    const status = this.statusByName.get(name)!;
    const lifted = status.lifted;
    let freshResult: ReturnType<typeof readSkillFresh> | undefined;
    const fresh = () => (freshResult ??= readSkillFresh(skill));
    const refuseStatus = (): SkillOpenResult => ({
      ok: false,
      reason: status.reason ?? `skill "${name}" is not available`,
      ...(status.winner ? { winner: status.winner } : {}),
    });

    if (!lifted && !status.usable) {
      if (status.state === "pair-conflict" && who === "user") {
        // Off automatic use only; a person can still call it directly.
      } else if (status.state === "needs-approval" && skill.layer === "project") {
        const peek = fresh();
        if ("warning" in peek || peek.skill.hash === skill.hash) return refuseStatus();
      } else {
        return refuseStatus();
      }
    }
    const freshRead = fresh();
    if ("warning" in freshRead) {
      return { ok: false, reason: `skill "${name}" could not be read: ${freshRead.warning.message}`, warning: freshRead.warning };
    }

    const active = freshRead.skill;
    const openedHash = opts?.originalHash ?? skill.hash;
    const manualAllowed =
      who === "user" ||
      lifted ||
      (who === "compaction" && opts?.originalWho === "user" && openedHash === active.hash);
    if ((active.manualOnly || status.setting.use === "manual") && !manualAllowed) {
      return { ok: false, reason: `skill "${name}" can only be called by the user` };
    }
    let noticeWarning: SkillWarning | undefined;
    if (active.hash !== skill.hash) {
      const idx = this.skills.indexOf(skill);
      if (idx >= 0) this.skills[idx] = active;
      this.byName.set(name, active);
      this.sessionLifted.delete(name);
      noticeWarning = { path: join(active.dir, "SKILL.md"), message: `skill ${name} changed` };
      this.changeWarnings.push(noticeWarning);
      const savedClean = this.checkStore.check(active.hash)?.outcome === "clean";

      if (active.layer === "project") {
        if (!active.textOnly && !isApprovedOrAuthored(active, this.isApproved, this.authoredStore)) {
          if (!savedClean) this.changedNeedCheck.add(name);
          this.recompute();
          return {
            ok: false,
            reason: `skill "${name}" changed and needs approval again`,
            changed: true,
            warning: noticeWarning,
          };
        }
        if (!savedClean) this.changedNeedCheck.add(name);
        this.recompute();
        return {
          ok: false,
          reason: `skill ${name} changed`,
          changed: true,
          warning: noticeWarning,
        };
      }

      if (!savedClean) this.changedNeedCheck.add(name);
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
