import { writeJournal, type RestoreJournal } from "./restore-journal.ts";
import { opDiskStatus, revertRestoreOp } from "./restore-apply.ts";
import { checkOpPath } from "./restore-paths.ts";

export type RecoveryOutcome =
  | { action: "abandoned"; touched: false }
  | { action: "abandoned"; touched: true }
  | { action: "completed" }
  | { action: "conflict"; paths: string[] };

export function recoverJournal(stateDir: string, j: RestoreJournal, opts: { harnessRoot?: string } = {}): RecoveryOutcome {
  if (j.state === "prepared") return { action: "abandoned", touched: false };
  if (j.state === "applied") return { action: "completed" };
  const unsafe: string[] = [];
  const safe = j.ops.map((op) => {
    let ok = true;
    for (const rel of op.kind === "rename" ? [op.from, op.path] : [op.path]) {
      try {
        checkOpPath(j.rootReal, rel, { stateDir, harnessRoot: opts.harnessRoot });
      } catch {
        ok = false;
        if (!unsafe.includes(rel)) unsafe.push(rel);
      }
    }
    return ok;
  });
  if (unsafe.length > 0) {
    for (let k = j.ops.length - 1; k >= 0; k--) {
      const op = j.ops[k] as (typeof j.ops)[number];
      if (safe[k] && opDiskStatus(j.rootReal, op, j.caseInsensitive) === "after") {
        revertRestoreOp(stateDir, j.rootReal, op, j.caseInsensitive);
      }
    }
    return { action: "conflict", paths: unsafe };
  }
  const statuses = j.ops.map((op) => opDiskStatus(j.rootReal, op, j.caseInsensitive));
  const neither: string[] = [];
  j.ops.forEach((op, i) => {
    if (statuses[i] !== "neither") return;
    if (op.kind === "rename" && !neither.includes(op.from)) neither.push(op.from);
    if (!neither.includes(op.path)) neither.push(op.path);
  });
  const afterIdx: number[] = [];
  statuses.forEach((s, i) => {
    if (s === "after") afterIdx.push(i);
  });
  if (neither.length > 0) {
    for (let k = afterIdx.length - 1; k >= 0; k--) {
      revertRestoreOp(stateDir, j.rootReal, j.ops[afterIdx[k] as number] as (typeof j.ops)[number], j.caseInsensitive);
    }
    return { action: "conflict", paths: neither };
  }
  if (afterIdx.length === j.ops.length) {
    j.state = "applied";
    writeJournal(stateDir, j);
    return { action: "completed" };
  }
  for (let k = afterIdx.length - 1; k >= 0; k--) {
    revertRestoreOp(stateDir, j.rootReal, j.ops[afterIdx[k] as number] as (typeof j.ops)[number], j.caseInsensitive);
  }
  return { action: "abandoned", touched: afterIdx.length > 0 };
}
