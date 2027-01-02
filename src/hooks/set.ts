import { readHookConfig } from "../config/hooks.ts";
import { sha256Hex } from "../core/state-dir.ts";
import { outsideApprovalsPath, type OutsideApproval, type OutsideApprovals } from "../outside/approvals.ts";
import type { DigestCache, Inspected } from "../outside/inspect.ts";
import type { OutsideItem, OutsideLayer } from "../outside/item.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import type { BrokenHook, HookDefinition, HookJob } from "./types.ts";

export type HookUse =
  | { state: "approved"; hook: HookDefinition; hash: string; seen: Inspected }
  | { state: "new"; hook: HookDefinition }
  | { state: "changed"; name: string; hook: HookDefinition | null; why: string };

interface HookLookFilter {
  readonly moment?: string;
  readonly tool?: string;
}

interface HookSetOptions {
  readonly projectRoot: string;
  readonly stateDir: string;
  readonly launcher: OutsideLauncher;
  readonly approvals: OutsideApprovals;
  readonly trustedFolder: boolean;
}

interface Snapshot {
  readonly name: string;
  readonly owner: "user" | "project";
  readonly job: HookJob | null;
  readonly hash: string | null;
  readonly defKey: string;
}

interface CurrentHook {
  readonly hook: HookDefinition;
  readonly owner: "user" | "project";
  readonly seen: Inspected | null;
  readonly error: string | null;
  readonly initial: Snapshot | undefined;
}

const BODYGUARD_JOB_HASH = sha256Hex(JSON.stringify("bodyguard"));
const DAMAGED_WHY = "the approvals file is damaged, so it cannot be checked";

export function approvalWasBodyguard(approval: OutsideApproval): boolean {
  return approval.parts["setting job"] === BODYGUARD_JOB_HASH;
}

function ownerOf(layer: OutsideLayer): "user" | "project" {
  return layer === "user" ? "user" : "project";
}

function ownerKey(owner: string, name: string): string {
  return `${owner}\0${name}`;
}

function definitionKey(item: OutsideItem): string {
  return JSON.stringify({ run: item.run, env: item.env, headers: item.headers, settings: item.settings });
}

function damageWarning(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return `the approvals file is damaged: ${detail}`;
}

function matchingRecords(records: readonly OutsideApproval[], owner: "user" | "project", name: string): OutsideApproval[] {
  return records.filter((a) => a.kind === "hook" && a.name === name && (a.owner === undefined || a.owner === owner));
}

function wasApprovedBodyguard(records: readonly OutsideApproval[], owner: "user" | "project", name: string): boolean {
  const matching = matchingRecords(records, owner, name);
  if (matching.length === 0) return false;
  if (owner === "user") return approvalWasBodyguard(matching[matching.length - 1]!);
  return matching.some(approvalWasBodyguard);
}

export class HookSet {
  private readonly projectRoot: string;
  private readonly stateDir: string;
  private readonly launcher: OutsideLauncher;
  private readonly approvals: OutsideApprovals;
  private readonly trustedFolder: boolean;
  private readonly initial = new Map<string, Snapshot>();
  private readonly initialOrder: Snapshot[] = [];
  private readonly warningList: string[] = [];
  private readonly digestCache: DigestCache = new Map();

  private constructor(opts: HookSetOptions) {
    this.projectRoot = opts.projectRoot;
    this.stateDir = opts.stateDir;
    this.launcher = opts.launcher;
    this.approvals = opts.approvals;
    this.trustedFolder = opts.trustedFolder;
  }

  static open(opts: HookSetOptions): HookSet | null {
    const cfg = readHookConfig({ projectRoot: opts.projectRoot, stateDir: opts.stateDir });
    if (cfg === null) return null;
    const set = new HookSet(opts);
    for (const warning of cfg.warnings) set.addWarning(warning);
    for (const hook of cfg.hooks) {
      const owner = ownerOf(hook.item.layer);
      const key = ownerKey(owner, hook.item.name);
      const inspected = set.inspect(hook);
      const snap: Snapshot = {
        name: hook.item.name,
        owner,
        job: hook.job,
        hash: inspected.seen?.hash ?? null,
        defKey: definitionKey(hook.item),
      };
      set.initial.set(key, snap);
      set.initialOrder.push(snap);
    }
    for (const broken of cfg.broken) {
      const owner = ownerOf(broken.layer);
      const key = ownerKey(owner, broken.name);
      if (set.initial.has(key)) continue;
      const snap: Snapshot = { name: broken.name, owner, job: null, hash: null, defKey: "" };
      set.initial.set(key, snap);
      set.initialOrder.push(snap);
    }
    try {
      opts.approvals.list();
    } catch (e) {
      set.addWarning(damageWarning(e));
    }
    return set;
  }

  get warnings(): readonly string[] {
    return [...this.warningList];
  }

  /** Hooks of one job, in config order, read from disk again now. */
  look(job: HookJob, filter: HookLookFilter = {}): readonly HookUse[] {
    if (job === "janitor" && !this.trustedFolder) return [];
    const cfg = readHookConfig({ projectRoot: this.projectRoot, stateDir: this.stateDir });
    if (cfg) for (const warning of cfg.warnings) this.addWarning(warning);
    const currentHooks = cfg ? cfg.hooks : [];
    const currentBroken = cfg ? cfg.broken : [];
    let records: readonly OutsideApproval[] = [];
    let damaged = false;
    try {
      records = this.approvals.list();
    } catch (e) {
      damaged = true;
      this.addWarning(damageWarning(e));
    }

    const byJob = new Map<HookJob, Map<string, HookUse>>();
    const add = (target: HookJob, key: string, use: HookUse): void => {
      let bucket = byJob.get(target);
      if (!bucket) {
        bucket = new Map();
        byJob.set(target, bucket);
      }
      if (!bucket.has(key)) bucket.set(key, use);
    };
    const has = (target: HookJob, key: string): boolean => byJob.get(target)?.has(key) ?? false;

    const validKeys = new Set<string>();
    const valid = new Map<string, CurrentHook>();
    for (const hook of currentHooks) {
      const owner = ownerOf(hook.item.layer);
      const key = ownerKey(owner, hook.item.name);
      validKeys.add(key);
      const inspected = this.inspect(hook);
      valid.set(key, { hook, owner, seen: inspected.seen, error: inspected.error, initial: this.initial.get(key) });
    }

    for (const hook of currentHooks) {
      const owner = ownerOf(hook.item.layer);
      const key = ownerKey(owner, hook.item.name);
      const info = valid.get(key)!;
      const initial = info.initial;
      const same = initial !== undefined && this.sameAsInitial(initial, hook, info.seen);
      const matching = damaged ? [] : matchingRecords(records, owner, hook.item.name);
      let use: HookUse;
      if (initial !== undefined && !same) {
        let why = "it changed after this run started";
        if (info.error !== null) why = `its definition is broken: ${info.error}`;
        else if (initial.job !== null && initial.job !== hook.job) why = `its job changed from ${initial.job} to ${hook.job}`;
        use = { state: "changed", name: hook.item.name, hook, why };
      } else if (damaged) {
        use = hook.job === "bodyguard"
          ? { state: "changed", name: hook.item.name, hook, why: DAMAGED_WHY }
          : { state: "new", hook };
      } else if (initial === undefined) {
        use = { state: "new", hook };
      } else if (info.seen !== null && matching.some((a) => a.hash === info.seen!.hash)) {
        use = { state: "approved", hook, hash: info.seen.hash, seen: info.seen };
      } else if (matching.length > 0) {
        const why = info.error !== null ? `its definition is broken: ${info.error}` : "it changed since it was approved";
        use = { state: "changed", name: hook.item.name, hook, why };
      } else {
        use = { state: "new", hook };
      }
      if (hook.job === job) add(job, key, use);
    }

    const brokenByKey = new Map<string, BrokenHook>();
    for (const broken of currentBroken) {
      const key = ownerKey(ownerOf(broken.layer), broken.name);
      if (validKeys.has(key) || brokenByKey.has(key)) continue;
      brokenByKey.set(key, broken);
    }
    for (const [key, broken] of brokenByKey) {
      const initial = this.initial.get(key);
      if (initial && initial.job !== null) {
        add(initial.job, key, {
          state: "changed",
          name: broken.name,
          hook: null,
          why: `its definition is broken: ${broken.error}`,
        });
      }
    }

    const unusableLayers = cfg?.unusable ?? [];
    const unusableOwners = new Set(unusableLayers.map((layer) => ownerOf(layer.layer)));
    const currentKeys = new Set<string>([...validKeys, ...brokenByKey.keys()]);
    const vanishedKeys = new Set<string>();
    for (const snap of this.initialOrder) {
      const key = ownerKey(snap.owner, snap.name);
      if (currentKeys.has(key)) continue;
      vanishedKeys.add(key);
      if (snap.job !== null && !(snap.job === "bodyguard" && unusableOwners.has(snap.owner))) {
        add(snap.job, key, {
          state: "changed",
          name: snap.name,
          hook: null,
          why: "it was removed after this run started",
        });
      }
    }

    if (job === "bodyguard") {
      if (damaged) {
        for (const layer of unusableLayers) {
          const owner = ownerOf(layer.layer);
          add("bodyguard", ownerKey(owner, layer.path), {
            state: "changed",
            name: layer.path,
            hook: null,
            why: `config file ${layer.path} cannot be used (${layer.reason}) and the approvals file ${outsideApprovalsPath(this.stateDir)} is damaged; repair both files`,
          });
        }
        for (const [key, broken] of brokenByKey) {
          if (has("bodyguard", key)) continue;
          const initial = this.initial.get(key);
          if (initial !== undefined && initial.job !== null) continue;
          add("bodyguard", key, { state: "changed", name: broken.name, hook: null, why: DAMAGED_WHY });
        }
      }
      for (const [key, info] of valid) {
        if (info.hook.job === "bodyguard") continue;
        const approvedExact =
          !damaged &&
          info.initial !== undefined &&
          this.sameAsInitial(info.initial, info.hook, info.seen) &&
          info.seen !== null &&
          matchingRecords(records, info.owner, info.hook.item.name).some((a) => a.hash === info.seen!.hash);
        if (approvedExact) continue;
        if (!wasApprovedBodyguard(records, info.owner, info.hook.item.name)) continue;
        const why = info.initial?.job === "bodyguard"
          ? `its job changed from bodyguard to ${info.hook.job}`
          : `it was approved as a bodyguard but its job is now ${info.hook.job}`;
        add("bodyguard", key, { state: "changed", name: info.hook.item.name, hook: info.hook, why });
      }
      for (const [key, broken] of brokenByKey) {
        if (has("bodyguard", key)) continue;
        if (!wasApprovedBodyguard(records, ownerOf(broken.layer), broken.name)) continue;
        add("bodyguard", key, {
          state: "changed",
          name: broken.name,
          hook: null,
          why: `its definition is broken: ${broken.error}`,
        });
      }
      for (const layer of unusableLayers) {
        const owner = ownerOf(layer.layer);
        for (const record of records) {
          if (record.kind !== "hook") continue;
          if (record.owner !== undefined && record.owner !== owner) continue;
          if (!approvalWasBodyguard(record)) continue;
          const key = ownerKey(owner, record.name);
          if (validKeys.has(key) || has("bodyguard", key)) continue;
          add("bodyguard", key, {
            state: "changed",
            name: record.name,
            hook: null,
            why: `config file ${layer.path} cannot be used (${layer.reason}); repair it`,
          });
        }
      }
      for (const snap of this.initialOrder) {
        const key = ownerKey(snap.owner, snap.name);
        if (!vanishedKeys.has(key) || has("bodyguard", key)) continue;
        if (!wasApprovedBodyguard(records, snap.owner, snap.name)) continue;
        add("bodyguard", key, {
          state: "changed",
          name: snap.name,
          hook: null,
          why: "it was removed after this run started",
        });
      }
    }

    const list = [...(byJob.get(job)?.values() ?? [])];
    return list.filter((use) => {
      if (use.state === "changed") return true;
      if (filter.moment !== undefined && !use.hook.on.includes(filter.moment)) return false;
      if (filter.tool !== undefined && use.hook.tools !== null && !use.hook.tools.includes(filter.tool)) return false;
      return true;
    });
  }

  private inspect(hook: HookDefinition): { seen: Inspected | null; error: string | null } {
    try {
      return { seen: this.launcher.inspectNow(hook.item, this.projectRoot, this.digestCache), error: null };
    } catch (e) {
      return { seen: null, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private sameAsInitial(initial: Snapshot, hook: HookDefinition, seen: Inspected | null): boolean {
    if (initial.hash !== null) return seen !== null && seen.hash === initial.hash;
    if (seen !== null) return false;
    return initial.job === hook.job && initial.defKey === definitionKey(hook.item);
  }

  private addWarning(text: string): void {
    if (!this.warningList.includes(text)) this.warningList.push(text);
  }
}
