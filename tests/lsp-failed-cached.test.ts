import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { beforeEditDiagnostics } from "../src/graph/engine/edit-diagnostics.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { createChooseServerCache } from "../src/index/lsp/choose-cache.ts";
import type { LspServerStatus } from "../src/index/lsp/manager-docs.ts";
import { canonicalRoot } from "../src/index/lsp/protocol.ts";
import { chooseServer } from "../src/index/lsp/resolve.ts";
import type { EngineLsp, LspManagerHandle } from "../src/runtime/lsp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const temps: string[] = [];
const dbs: ReturnType<typeof openLog>[] = [];

afterEach(() => {
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close();
    } catch {}
  }
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function exeName(): string {
  return process.platform === "win32" ? "tsgo.EXE" : "tsgo";
}

function makeRc(db: ReturnType<typeof openLog>, root: string, stateDir: string, lsp: EngineLsp): RunContext {
  const manifest = buildDirectGraph({ id: "r1", tool: "write_file", args: { path: "a.ts", content: "x" } });
  const desugared = desugarManifest(manifest, { projectRoot: root, registry: defaultCatalog().base });
  const persisted = {
    v: 2 as const,
    desugarVersion: 1,
    runId: "r1",
    manifest,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: {
      currentNodeId: null,
      frames: [],
      pendingProposal: null,
      stateEntries: [],
      observations: [],
      trackedPaths: [],
      consecutiveFailures: 0,
      callHistory: [],
      repairCounts: [],
    },
  };
  return new RunContext(
    db,
    desugared,
    persisted,
    { mode: "build", projectRoot: root, stateDir, attended: true, sessionId: "s1", lsp },
    {},
    new Set(),
    Date.now(),
  );
}

describe("cached lookup for a failed server", () => {
  test("does not ask about the old program and decides on the new program after expiry", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-lsp-failed-cache-")));
    temps.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    const dirNew = join(base, "new");
    const dirOld = join(base, "old");
    for (const d of [root, stateDir, dirNew, dirOld]) mkdirSync(d, { recursive: true });
    const file = join(root, "a.ts");
    writeFileSync(file, "export const a = 1;\n");
    const oldExe = join(dirOld, exeName());
    writeFileSync(oldExe, "x");

    const db = openLog(join(stateDir, "harness.db"));
    dbs.push(db);
    startRun(db, "r1");
    const { id: proposalId } = appendEvent(db, "r1", "tool.proposed", { tool: "write_file" }, { actor: "model" });

    let nowMs = 1_000;
    const cache = createChooseServerCache({ now: () => nowMs });
    const statuses: LspServerStatus[] = [];
    let touches = 0;
    const handle: LspManagerHandle = {
      touch: () => {
        touches++;
      },
      before: async () => null,
      after: async () => null,
      filesChanged: () => {},
      stopServer: async () => {},
      stopServersByName: async () => {},
      status: () => statuses,
      onEvent: () => () => {},
    };
    const env: Record<string, string | undefined> = {
      PATH: `${dirNew}${delimiter}${dirOld}`,
      ...(process.platform === "win32" ? { PATHEXT: ".EXE" } : {}),
    };
    const lsp: EngineLsp = {
      config: { enabled: true, servers: {} },
      trustedFolder: true,
      definedIn: "cfg",
      env,
      manager: handle,
    };
    const rootReal = canonicalRoot(root);
    const oldChosen = chooseServer(".ts", lsp.config, { projectRoot: rootReal, env })!;
    expect(oldChosen.server.file).toBe(oldExe);
    cache.get(".ts", lsp.config, { projectRoot: rootReal, env });
    statuses.push({
      name: "tsgo",
      root: rootReal,
      state: "failed",
      restarts: 4,
      consecutiveTimeouts: 0,
      openDocs: 0,
      inFlight: 0,
      file: oldChosen.server.file,
      args: oldChosen.server.args,
      lastError: "crashed",
      lastUsedAt: 1,
    });

    const newExe = join(dirNew, exeName());
    writeFileSync(newExe, "x");
    rmSync(oldExe);

    const rc = makeRc(db, root, stateDir, lsp);
    await beforeEditDiagnostics(rc, {
      nodeId: "n1",
      toolName: "write_file",
      abs: file,
      ensureProposal: () => proposalId,
      cache,
    });
    const heldAfterCached = db.query("SELECT payload FROM events WHERE kind = 'action.held'").all() as { payload: string }[];
    expect(heldAfterCached).toHaveLength(0);
    expect(touches).toBe(0);

    nowMs += 30_000;
    await beforeEditDiagnostics(rc, {
      nodeId: "n2",
      toolName: "write_file",
      abs: file,
      ensureProposal: () => proposalId,
      cache,
    });
    const heldAfterExpiry = db.query("SELECT payload FROM events WHERE kind = 'action.held' ORDER BY id").all() as {
      payload: string;
    }[];
    expect(heldAfterExpiry).toHaveLength(1);
    const card = (JSON.parse(heldAfterExpiry[0]!.payload) as { card: string[] }).card;
    const programLine = card.find((line) => line.startsWith("Program:")) ?? "";
    expect(programLine).toContain(join("new", exeName()));
    expect(programLine).not.toContain(join("old", exeName()));
  });

  test("cache expiry is fixed from the lookup and reads do not extend it", () => {
    let now = 0;
    let calls = 0;
    const cache = createChooseServerCache({
      now: () => now,
      resolve: () => {
        calls++;
        return null;
      },
    });
    const config = { enabled: true };
    const ctx = { projectRoot: "/p", env: { PATH: "/bin" } };
    expect(cache.get(".ts", config, ctx).fromCache).toBe(false);
    now = 20_000;
    expect(cache.get(".ts", config, ctx).fromCache).toBe(true);
    now = 29_999;
    expect(cache.get(".ts", config, ctx).fromCache).toBe(true);
    now = 30_000;
    expect(cache.get(".ts", config, ctx).fromCache).toBe(false);
    expect(calls).toBe(2);
  });
});
