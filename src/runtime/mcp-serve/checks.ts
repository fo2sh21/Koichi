import type { DaemonConnection } from "./daemon.ts";

export type Checks = "passed" | "not_verified" | "failed";

export interface TurnChecks {
  checks: Checks;
  testsChanged?: boolean;
}

interface RewindCheckpointInfo {
  checkpointId: string;
  turnId?: string;
  trigger?: string;
  verifier?: { ok: boolean; label: string; kind: string } | null;
  expired?: true;
}

function result(checks: Checks, testsChanged: boolean): TurnChecks {
  return { checks, ...(testsChanged ? { testsChanged: true } : {}) };
}

export async function turnChecks(
  connection: DaemonConnection,
  sessionId: string,
  turnId: string,
  changedFiles: boolean,
): Promise<TurnChecks | undefined> {
  let checkpoints: RewindCheckpointInfo[] = [];
  try {
    const res = await connection.request<{ checkpoints?: RewindCheckpointInfo[] }>("rewind.list", { sessionId });
    checkpoints = Array.isArray(res.checkpoints) ? res.checkpoints : [];
  } catch {}
  let newest: RewindCheckpointInfo | undefined;
  for (const cp of checkpoints) {
    if (cp.turnId !== turnId || cp.expired === true) continue;
    if (cp.trigger !== "POST_VERIFIER" || !cp.verifier || cp.verifier.kind !== "test_command") continue;
    if (newest === undefined || Number(cp.checkpointId) > Number(newest.checkpointId)) newest = cp;
  }
  if (newest === undefined) return changedFiles ? { checks: "not_verified" } : undefined;
  const verifier = newest.verifier!;
  if (!verifier.ok) return { checks: "failed" };
  const testsChanged = verifier.label === "PASS (TEST_SUITE_MODIFIED)";
  try {
    const diff = await connection.request<{ files?: unknown }>("checkpoints.diff", {
      sessionId,
      checkpointId: newest.checkpointId,
    });
    if (!Array.isArray(diff.files) || diff.files.length > 0) return result("not_verified", testsChanged);
  } catch {
    return result("not_verified", testsChanged);
  }
  return result("passed", testsChanged);
}
