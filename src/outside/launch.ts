import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { registerLoadedSecret } from "../core/scrub.ts";
import { ensureStateSubdir } from "../core/state-dir.ts";
import { containedIn, norm, rootRealOf } from "../tools/contracts.ts";
import { childEnv } from "../tools/run_cmd/env.ts";
import type { OutsideApprovals } from "./approvals.ts";
import { inspectItem, type Inspected } from "./inspect.ts";
import { fillReferences, OutsideItemError, referencedVariables, type OutsideItem } from "./item.ts";
import { OutsideProcess } from "./process.ts";

export const START_LIMIT_MS = 8_000;
const RECHECK_MS = 2_000;

function throughLinks(path: string): string {
  let cur = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return join(cur, ...rest);
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}

function pathWithoutRoots(env: NodeJS.ProcessEnv, roots: readonly string[]): NodeJS.ProcessEnv {
  const win = process.platform === "win32";
  const rootReals = roots.map((r) => rootRealOf(r)).filter((r): r is string => r !== null);
  if (rootReals.length === 0) return env;
  const delim = win ? ";" : ":";
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    if (win ? key.toUpperCase() !== "PATH" : key !== "PATH") continue;
    const value = out[key];
    if (value === undefined) continue;
    out[key] = value
      .split(delim)
      .filter((raw) => {
        const entry = raw.trim().replace(/^"+|"+$/g, "");
        if (entry.length === 0 || !isAbsolute(entry)) return true;
        let real = norm(resolve(entry));
        try {
          real = realpathSync.native(entry);
        } catch {
          // a missing entry cannot name a program
        }
        return !rootReals.some((root) => norm(real) === norm(root) || containedIn(root, real));
      })
      .join(delim);
  }
  return out;
}

export class NotApprovedError extends Error {}

export interface LauncherOptions {
  stateDir: string;
  approvals: OutsideApprovals;
  env?: NodeJS.ProcessEnv;
  recheckMs?: number;
}

export interface StartOptions {
  sessionId: string;
  projectRoot: string;
  startLimitMs?: number;
  onOutput(chunk: Buffer): void;
}

interface Running {
  item: OutsideItem;
  hash: string;
  sessionId: string;
  process: OutsideProcess;
}

/** The only way an outside program starts. There is no entry point that takes a bare command. */
export class OutsideLauncher {
  private readonly opts: LauncherOptions;
  private readonly running = new Set<Running>();
  private readonly stopListening: () => void;
  private recheck: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(opts: LauncherOptions) {
    this.opts = opts;
    this.stopListening = opts.approvals.onRemoved((kind, name) => {
      void this.stopWhere((r) => r.item.kind === kind && r.item.name === name, "its approval was removed");
    });
  }

  /** Reads the item from disk again and fails unless a person approved exactly this content. */
  approvedNow(item: OutsideItem, projectRoot: string): Inspected {
    const roots = item.projectRoot ? [projectRoot, item.projectRoot] : [projectRoot];
    const env = pathWithoutRoots(this.opts.env ?? process.env, roots);
    const seen = inspectItem(item, { projectRoot, env });
    if (!this.opts.approvals.isApproved(item.kind, item.name, seen.hash)) {
      throw new NotApprovedError(`${item.kind} ${item.name} is off: ${this.opts.approvals.latest(item.kind, item.name) ? "it changed since it was approved" : "nobody has approved it"}`);
    }
    return seen;
  }

  start(item: OutsideItem, opts: StartOptions): OutsideProcess {
    if (this.closed) throw new OutsideItemError("Koichi is shutting down");
    // From here to the start nothing may wait: what was checked is what starts.
    const seen = this.approvedNow(item, opts.projectRoot);
    if (!seen.start) throw new OutsideItemError(`${item.kind} ${item.name} has no program to start`);
    const roots = [opts.projectRoot, ...(item.projectRoot ? [item.projectRoot] : [])]
      .map((r) => rootRealOf(r))
      .filter((r): r is string => r !== null);
    const cwd = throughLinks(join(this.opts.stateDir, "outside", `${item.kind}-${item.name}`));
    // Package runners look for settings and packages in the folders above the working folder.
    if (roots.some((root) => containedIn(root, cwd))) throw new OutsideItemError("the state folder is inside the project, so outside programs are off");
    const source = this.opts.env ?? process.env;
    const env = childEnv(opts.projectRoot, source);
    for (const [name, value] of Object.entries(item.env)) {
      const filled = fillReferences(value, source);
      registerLoadedSecret(filled);
      for (const ref of referencedVariables(value)) registerLoadedSecret(source[ref]!);
      if (process.platform === "win32") for (const old of Object.keys(env)) if (old.toLowerCase() === name.toLowerCase()) delete env[old];
      env[name] = filled;
    }
    const workDir = ensureStateSubdir(this.opts.stateDir, "outside", `${item.kind}-${item.name}`);
    const started = new OutsideProcess({ ...seen.start, cwd: workDir, env, startLimitMs: opts.startLimitMs ?? START_LIMIT_MS, onOutput: opts.onOutput });
    const entry: Running = { item, hash: seen.hash, sessionId: opts.sessionId, process: started };
    this.running.add(entry);
    void started.exited.then(() => {
      this.running.delete(entry);
      if (this.running.size === 0) this.stopRecheck();
    });
    this.startRecheck();
    return started;
  }

  stopSession(sessionId: string): Promise<void> {
    return this.stopWhere((r) => r.sessionId === sessionId, "its session ended");
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopListening();
    this.stopRecheck();
    await this.stopWhere(() => true, "Koichi is shutting down");
  }

  private async stopWhere(match: (r: Running) => boolean, why: string): Promise<void> {
    await Promise.all([...this.running].filter(match).map((r) => r.process.stop(why)));
  }

  /** Another Koichi process can remove an approval, and this one only sees that in the file. */
  private startRecheck(): void {
    if (this.recheck) return;
    this.recheck = setInterval(() => {
      void this.stopWhere((r) => {
        try {
          return !this.opts.approvals.isApproved(r.item.kind, r.item.name, r.hash);
        } catch {
          return true;
        }
      }, "its approval was removed");
    }, this.opts.recheckMs ?? RECHECK_MS);
    this.recheck.unref?.();
  }

  private stopRecheck(): void {
    if (this.recheck) clearInterval(this.recheck);
    this.recheck = null;
  }
}
