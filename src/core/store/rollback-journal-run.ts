import { defaultStateDir } from "../state-dir.ts";
import { acquireStoreShared, type StoreLease } from "./store-lease.ts";
import { deleteJournal, listJournalsLenient, writeJournal } from "./restore-journal.ts";
import {
  applyJournal,
  RestoreConflictError,
  RestoreLockedError,
  RestorePathError,
  type RestoreApplyOpts,
} from "./restore-apply.ts";
import { isCaseInsensitiveRoot } from "./restore-paths.ts";
import {
  buildRollbackJournalOps,
  newRollbackJournal,
  parseRollbackMeta,
  type RollbackJournalMeta,
  type RollbackPlanItem,
} from "./rollback-journal.ts";

export interface RollbackJournalRun {
  id: string;
  drop(): void;
  release(): void;
}

export type RollbackJournalApply =
  | { kind: "legacy" }
  | { kind: "applied"; run: RollbackJournalRun }
  | { kind: "blocked"; reason: string };

export function applyRollbackPlan(args: {
  stateDir?: string;
  harnessRoot?: string;
  crashAt?: RestoreApplyOpts["crashAt"];
  rootReal: string;
  runId: string;
  plan: readonly RollbackPlanItem[];
  meta: RollbackJournalMeta;
}): RollbackJournalApply {
  const built = buildRollbackJournalOps(args.stateDir, args.rootReal, args.plan);
  if (!built.eligible) return { kind: "legacy" };
  const stateDir = args.stateDir ?? defaultStateDir();
  const journal = newRollbackJournal({
    runId: args.runId,
    rootReal: args.rootReal,
    caseInsensitive: isCaseInsensitiveRoot(args.rootReal),
    ops: built.ops,
    meta: args.meta,
  });
  let lease: StoreLease | null = acquireStoreShared(stateDir);
  let journalLive = false;
  const release = (): void => {
    if (!lease) return;
    try {
      lease.release();
    } catch {}
    lease = null;
  };
  const drop = (): void => {
    if (journalLive) {
      try {
        deleteJournal(stateDir, journal.id);
      } catch {}
      journalLive = false;
    }
    release();
  };
  try {
    for (const old of listJournalsLenient(stateDir).journals) {
      if (old.rootReal === args.rootReal && parseRollbackMeta(old.meta)?.runId === args.runId) deleteJournal(stateDir, old.id);
    }
    writeJournal(stateDir, journal);
    journalLive = true;
    applyJournal(stateDir, journal, { harnessRoot: args.harnessRoot, crashAt: args.crashAt });
  } catch (e) {
    if (e instanceof RestoreConflictError || e instanceof RestoreLockedError || e instanceof RestorePathError) {
      drop();
      return { kind: "blocked", reason: `rollback blocked during journal apply: ${e.message}` };
    }
    if (!journalLive) drop();
    else release();
    throw e;
  }
  return { kind: "applied", run: { id: journal.id, drop, release } };
}
