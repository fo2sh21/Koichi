import { join } from "node:path";
import { openLog } from "../core/event-log.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import { pruneIndexes } from "../index/prune.ts";
import { enableWorkspaceWatching } from "../core/store/watcher.ts";
import type { ToolCatalog } from "../tools/catalog.ts";
import { startDaemon } from "./server.ts";
import { cleanupOldScratchDirs } from "./sessions/scratch.ts";
import { skillOutsideItemsForProject } from "../runtime/skills-home.ts";
import { guideOutsideItemsForState } from "../runtime/guides-home.ts";
import { mcpOutsideItemsForState } from "../runtime/mcp-home.ts";
import { hookOutsideItemsForProject } from "../runtime/hooks-home.ts";
import { lspOutsideItemsForProject } from "../runtime/lsp-home.ts";

export interface ServeOptions {
  catalog: ToolCatalog;
  stateDir?: string;
  db?: Database;
  dbPath?: string;
  stdio?: boolean;
  idleExitMs?: number;
}

export async function runServeCommand(opts: ServeOptions): Promise<{ exitCode: number; output: unknown }> {
  const stateDir = opts.stateDir ?? defaultStateDir();
  try {
    cleanupOldScratchDirs();
  } catch {}
  void pruneIndexes(stateDir).catch(() => undefined);
  const ownedDb = opts.db === undefined;
  const db = opts.db ?? openLog(opts.dbPath ?? join(stateDir, "harness.db"));
  let daemon;
  try {
    daemon = await startDaemon({
      catalog: opts.catalog,
      stateDir,
      db,
      stdio: opts.stdio,
      idleExitMs: opts.idleExitMs,
      outsideItems: (projectRoot) => [
        ...skillOutsideItemsForProject(stateDir, projectRoot),
        ...guideOutsideItemsForState(stateDir),
        ...mcpOutsideItemsForState(stateDir, projectRoot),
        ...hookOutsideItemsForProject(stateDir, projectRoot),
        ...lspOutsideItemsForProject(stateDir, projectRoot),
      ],
    });
  } catch (e) {
    if (ownedDb) {
      try {
        db.close();
      } catch {}
    }
    throw e;
  }
  enableWorkspaceWatching();
  const stop = (): void => {
    void daemon.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await daemon.waitClosed();
  } finally {
    enableWorkspaceWatching(false);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    if (ownedDb) {
      try {
        db.close();
      } catch {}
    }
  }
  return { exitCode: 0, output: daemon.endpoint };
}
