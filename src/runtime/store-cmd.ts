import type { SqlDb as Database } from "../core/sqlite.ts";
import { setCheckpointPinned } from "../core/store/retention.ts";
import { runStoreGc } from "../core/store/gc.ts";
import { verifyStore } from "../core/store/verify.ts";

export interface StoreCommandContext {
  db: Database;
  stateDir: string;
  projectRoot: string;
}

const USAGE = "usage: cli.ts store <gc [--dry-run] | verify [--repair] | pin <checkpointId> | unpin <checkpointId>>";

const GLOBAL_FLAGS_WITH_VALUE = new Set([
  "--db",
  "--state-dir",
  "--project-root",
  "--harness-root",
  "--allowed-roots",
]);

export function stripGlobalFlags(rawArgs: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]!;
    if (GLOBAL_FLAGS_WITH_VALUE.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("--") && a.includes("=")) {
      const name = a.slice(0, a.indexOf("="));
      if (GLOBAL_FLAGS_WITH_VALUE.has(name) || name === "--no-outside-reads") continue;
    }
    if (a === "--no-outside-reads") continue;
    out.push(a);
  }
  return out;
}

export function runStoreCommand(
  rawArgs: string[],
  ctx: StoreCommandContext,
): { exitCode: number; output: unknown } {
  const [sub, ...rest] = stripGlobalFlags(rawArgs);
  if (sub === "gc") {
    if (rest.some((a) => a !== "--dry-run")) throw new Error(USAGE);
    const report = runStoreGc(ctx.db, ctx.stateDir, { dryRun: rest.includes("--dry-run") });
    return { exitCode: 0, output: report };
  }
  if (sub === "verify") {
    if (rest.some((a) => a !== "--repair")) throw new Error(USAGE);
    const report = verifyStore(ctx.db, ctx.stateDir, { repair: rest.includes("--repair") });
    const bad = report.badPacks.length > 0 || report.badObjects.length > 0 || report.missing.length > 0;
    return { exitCode: bad ? 1 : 0, output: report };
  }
  if (sub === "pin" || sub === "unpin") {
    if (rest.length !== 1) throw new Error(USAGE);
    const id = Number(rest[0]);
    if (!Number.isSafeInteger(id)) throw new Error(USAGE);
    setCheckpointPinned(ctx.db, id, sub === "pin");
    return { exitCode: 0, output: { checkpointId: id, pinned: sub === "pin" } };
  }
  throw new Error(USAGE);
}
