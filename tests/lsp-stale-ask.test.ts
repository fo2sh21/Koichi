import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { afterEditDiagnostics } from "../src/graph/engine/edit-diagnostics.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { createChooseServerCache } from "../src/index/lsp/choose-cache.ts";
import { canonicalRoot } from "../src/index/lsp/protocol.ts";
import { serverRow } from "../src/index/lsp/registry.ts";
import type { ChosenServer } from "../src/index/lsp/resolve.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { languageServerOutsideItem, type EngineLsp, type LspManagerHandle } from "../src/runtime/lsp-home.ts";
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

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), "koichi-lsp-stale-"));
  temps.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const file = join(root, "a.ts");
  writeFileSync(file, "export const a = 1;\n");
  const db = openLog(join(stateDir, "harness.db"));
  dbs.push(db);
  startRun(db, "r1");
  return { root, stateDir, file, db };
}

function makeRc(
  db: ReturnType<typeof openLog>,
  root: string,
  stateDir: string,
  lsp: EngineLsp,
  extra: Partial<ConstructorParameters<typeof RunContext>[3]> = {},
): RunContext {
  const manifest = buildDirectGraph({ id: "r1", tool: "read_file", args: { path: "a.ts" } });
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
    {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s1",
      lsp,
      ...extra,
    },
    {},
    new Set(),
    Date.now(),
  );
}

function spyHandle(): LspManagerHandle {
  const touched: string[] = [];
  return {
    touch: (i) => {
      touched.push(i.server.resolved.program);
    },
    before: async () => null,
    after: async () => null,
    filesChanged: () => {},
    stopServer: async () => {},
    stopServersByName: async () => {},
    status: () => [],
    onEvent: () => () => {},
  };
}

function chosenFor(file: string, args: string[]): ChosenServer {
  return {
    row: serverRow("tsgo")!,
    server: { ok: true, file, args, program: file },
  };
}

function hashOf(lsp: EngineLsp, root: string, stateDir: string, chosen: ChosenServer): string {
  const rootReal = canonicalRoot(root);
  const item = languageServerOutsideItem("tsgo", rootReal, chosen.server, lsp.definedIn);
  const card = itemCard(item, new OutsideApprovals(stateDir), { projectRoot: rootReal });
  if (!card.hash) throw new Error("missing card hash");
  return card.hash;
}

describe("stale cached server lookup", () => {
  test("a cached unapproved program is refreshed before opening the approval card and not again while the card is open", async () => {
    const { root, stateDir, file, db } = makeEnv();
    const args = ["--lsp", "--stdio"];
    let current: ChosenServer | null = chosenFor("/bin/tsgo-old", args);
    let calls = 0;
    const cache = createChooseServerCache({
      resolve: () => {
        calls++;
        return current;
      },
    });
    const lsp: EngineLsp = {
      config: { enabled: true, servers: {} },
      trustedFolder: true,
      definedIn: "cfg",
      env: { PATH: "/bin" },
      manager: spyHandle(),
    };
    const { id: proposalId } = appendEvent(db, "r1", "tool.proposed", { tool: "read_file" }, { actor: "model" });
    const rc = makeRc(db, root, stateDir, lsp);
    cache.get(".ts", lsp.config, { projectRoot: canonicalRoot(root), env: lsp.env! });
    expect(calls).toBe(1);
    current = chosenFor("/bin/tsgo-new", args);
    await afterEditDiagnostics(rc, null, {
      nodeId: "n1",
      toolName: "read_file",
      abs: file,
      output: {},
      ensureProposal: () => proposalId,
      cache,
    });
    expect(calls).toBe(2);
    const held = db.query("SELECT payload FROM events WHERE kind = 'action.held' ORDER BY id").all() as { payload: string }[];
    expect(held).toHaveLength(1);
    const card = (JSON.parse(held[0]!.payload) as { card: string[] }).card;
    expect(card.find((l) => l.startsWith("Program:"))).toBe("Program: /bin/tsgo-new");

    current = chosenFor("/bin/tsgo-third", args);
    await afterEditDiagnostics(rc, null, {
      nodeId: "n2",
      toolName: "read_file",
      abs: file,
      output: {},
      ensureProposal: () => proposalId,
      cache,
    });
    expect(calls).toBe(2);
  });

  test("a cached program is refreshed before warning in unattended runs", async () => {
    const { root, stateDir, file, db } = makeEnv();
    const args = ["--lsp", "--stdio"];
    let current = chosenFor("/bin/tsgo-old", args);
    let calls = 0;
    const cache = createChooseServerCache({
      resolve: () => {
        calls++;
        return current;
      },
    });
    const lsp: EngineLsp = {
      config: { enabled: true, servers: {} },
      trustedFolder: true,
      definedIn: "cfg",
      env: { PATH: "/bin" },
      manager: spyHandle(),
    };
    cache.get(".ts", lsp.config, { projectRoot: canonicalRoot(root), env: lsp.env! });
    expect(calls).toBe(1);
    const freshChosen = chosenFor("/bin/tsgo-new", args);
    current = freshChosen;
    const rc = makeRc(db, root, stateDir, lsp, { attended: false });
    await afterEditDiagnostics(rc, null, {
      nodeId: "n1",
      toolName: "read_file",
      abs: file,
      output: {},
      ensureProposal: () => 1,
      cache,
    });
    expect(calls).toBe(2);
    const warned = db
      .query("SELECT payload FROM events WHERE kind = 'loop.warn' ORDER BY id")
      .all() as { payload: string }[];
    expect(warned).toHaveLength(1);
    const payload = JSON.parse(warned[0]!.payload) as { outsideItem?: { kind?: string; name?: string; hash?: string } };
    expect(payload.outsideItem).toEqual({
      kind: "language-server",
      name: "tsgo",
      hash: hashOf(lsp, root, stateDir, freshChosen),
    });
  });

  test("a server refused this session skips the lookup on later edits", async () => {
    const { root, stateDir, file, db } = makeEnv();
    const args = ["--lsp", "--stdio"];
    const oldChosen = chosenFor("/bin/tsgo-old", args);
    let current: ChosenServer | null = oldChosen;
    let calls = 0;
    const cache = createChooseServerCache({
      resolve: () => {
        calls++;
        return current;
      },
    });
    const lsp: EngineLsp = {
      config: { enabled: true, servers: {} },
      trustedFolder: true,
      definedIn: "cfg",
      env: { PATH: "/bin" },
      manager: spyHandle(),
    };
    cache.get(".ts", lsp.config, { projectRoot: canonicalRoot(root), env: lsp.env! });
    expect(calls).toBe(1);
    appendEvent(
      db,
      "r1",
      "tool.denied",
      {
        refusedBy: "person",
        outsideItem: { kind: "language-server", name: "tsgo", hash: hashOf(lsp, root, stateDir, oldChosen) },
      },
      { actor: "kernel" },
    );
    current = chosenFor("/bin/tsgo-new", args);
    const rc = makeRc(db, root, stateDir, lsp);
    await afterEditDiagnostics(rc, null, {
      nodeId: "n1",
      toolName: "read_file",
      abs: file,
      output: {},
      ensureProposal: () => 1,
      cache,
    });
    expect(calls).toBe(1);
  });
});
