import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { beforeEditDiagnostics } from "../src/graph/engine/edit-diagnostics.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { handleOutsideMethod } from "../src/daemon/outside-methods.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createChooseServerCache } from "../src/index/lsp/choose-cache.ts";
import { hashFile, MAX_PROJECT_FILE_BYTES } from "../src/outside/files.ts";
import {
  closeLanguageServers,
  createLspManager,
  type LspFailedEvent,
  type LspLaunchSpec,
  type LspManager,
} from "../src/index/lsp/manager.ts";
import { serverRow } from "../src/index/lsp/registry.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { openEngineLspForProject, lspOutsideItemsForProject, type EngineLsp, type LspManagerHandle } from "../src/runtime/lsp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const FAKE_SERVER = resolve(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
const TSC = process.platform === "win32" ? "tsc.exe" : "tsc";
const PLATFORM_PACKAGE = `typescript-${process.platform}-${process.arch}`;
const temps: string[] = [];
const managers: LspManager[] = [];
const dbs: ReturnType<typeof openLog>[] = [];

afterEach(async () => {
  await closeLanguageServers();
  while (managers.length > 0) await managers.pop()!.close();
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close();
    } catch {}
  }
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeTemp() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-projts-eng-")));
  temps.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const aux = join(base, "aux");
  for (const d of [root, stateDir, aux]) mkdirSync(d, { recursive: true });
  const userPath = join(base, "no-user-config.json");
  const file = join(root, "a.ts");
  writeFileSync(file, "export const a = 1;\n", "utf8");
  const db = openLog(join(stateDir, "harness.db"));
  dbs.push(db);
  startRun(db, "r1");
  return { base, root, stateDir, aux, userPath, file, db };
}

function installProjectTypescript(root: string): { program: string } {
  const ts = join(root, "node_modules", "typescript");
  mkdirSync(ts, { recursive: true });
  writeFileSync(join(ts, "package.json"), JSON.stringify({ name: "typescript", version: "7.0.2" }), "utf8");
  const lib = join(root, "node_modules", "@typescript", PLATFORM_PACKAGE, "lib");
  mkdirSync(lib, { recursive: true });
  const program = join(lib, TSC);
  writeFileSync(program, "#!/usr/bin/env node\n// fake project tsc\n", "utf8");
  return { program: realpathSync.native(program) };
}

function spyHandle(touched: LspLaunchSpec[]): LspManagerHandle {
  return {
    touch: (input) => {
      touched.push(input.server);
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

function payloadOf(ev: { payload: string }): Record<string, unknown> {
  return JSON.parse(ev.payload) as Record<string, unknown>;
}

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolvePromise, reject) => {
    const poll = () => {
      if (predicate()) {
        resolvePromise();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("timed out waiting for condition"));
        return;
      }
      setTimeout(poll, 15);
    };
    poll();
  });
}

describe("project TypeScript in the engine", () => {
  test("build asks once, approval starts with the approved digest, and changed bytes ask again", async () => {
    const { root, stateDir, userPath, file, db } = makeTemp();
    trustFolder(stateDir, root);
    const { program } = installProjectTypescript(root);
    const touched: LspLaunchSpec[] = [];
    const lsp = openEngineLspForProject({
      stateDir,
      projectRoot: root,
      userPath,
      env: { PATH: "" },
      manager: spyHandle(touched),
    })!;
    const { id: proposalId } = appendEvent(db, "r1", "tool.proposed", { tool: "edit_file" }, { actor: "model" });
    const rc = makeRc(db, root, stateDir, lsp);
    const cache = createChooseServerCache();

    const ctx = {
      client: { clientId: "h1", name: "owner", kind: "human", scopes: ["admin"], projects: [] },
    } as unknown as ConnectionContext;
    const listed = handleOutsideMethod("outside.list", { projectRoot: root }, ctx, {
      approvals: new OutsideApprovals(stateDir),
      outsideItems: () => lspOutsideItemsForProject(stateDir, root, { userPath, env: { PATH: "" } }),
    }) as { items: Array<{ kind: string; name: string; hash?: string; card: string[] }> };
    const listedTypescript = listed.items.find((i) => i.kind === "language-server" && i.name === "typescript");
    expect(listedTypescript?.hash).toMatch(/^[0-9a-f]{64}$/);

    const first = await beforeEditDiagnostics(rc, { nodeId: "n1", toolName: "edit_file", abs: file, ensureProposal: () => proposalId, cache });
    expect(first).toBeNull();
    expect(touched).toEqual([]);
    const held1 = db.query("SELECT payload FROM events WHERE kind = 'action.held' ORDER BY id").all() as { payload: string }[];
    expect(held1).toHaveLength(1);
    const held1Item = payloadOf(held1[0]!)["outsideItem"] as { kind: string; name: string; hash: string };
    expect(held1Item).toEqual({ kind: "language-server", name: "typescript", hash: listedTypescript!.hash! });
    expect(listedTypescript!.card).toContain("This program comes from the project, not from your own install. Koichi asks again if it changes.");
    expect(listedTypescript!.card).toContain("Defined in: node_modules/typescript (this project)");

    const item = lspOutsideItemsForProject(stateDir, root, { userPath, env: { PATH: "" } }).find((i) => i.name === "typescript")!;
    new OutsideApprovals(stateDir).approve(item, inspectItem(item, { projectRoot: root }), {
      clientId: "h1",
      name: "owner",
      kind: "human",
      scopes: ["admin"],
    });

    const approved = await beforeEditDiagnostics(rc, { nodeId: "n2", toolName: "edit_file", abs: file, ensureProposal: () => proposalId, cache });
    expect(approved).toBeNull();
    expect(touched).toHaveLength(1);
    expect(touched[0]?.row.name).toBe("typescript");
    expect(touched[0]?.resolved.fromProject).toBe(true);
    expect(touched[0]?.resolved.digest).toBe(hashFile(program, MAX_PROJECT_FILE_BYTES * 2));

    writeFileSync(program, readFileSync(program, "utf8") + " ", "utf8");
    const changed = await beforeEditDiagnostics(rc, { nodeId: "n3", toolName: "edit_file", abs: file, ensureProposal: () => proposalId, cache });
    expect(changed).toBeNull();
    expect(touched).toHaveLength(1);
    const held2 = db.query("SELECT payload FROM events WHERE kind = 'action.held' ORDER BY id").all() as { payload: string }[];
    expect(held2).toHaveLength(2);
    const second = payloadOf(held2[1]!) as { card: string[]; outsideItem: { hash: string } };
    expect(second.outsideItem.hash).not.toBe(listedTypescript!.hash);
    expect(second.card.find((l) => l.startsWith("Changed since your last yes:"))).toContain("program file changed");
  });

  test("untrusted folder and plan mode never start the project copy", async () => {
    const { root, stateDir, userPath, file, db } = makeTemp();
    installProjectTypescript(root);
    const item = lspOutsideItemsForProject(stateDir, root, { userPath, env: { PATH: "" } }).find((i) => i.name === "typescript")!;
    new OutsideApprovals(stateDir).approve(item, inspectItem(item, { projectRoot: root }), {
      clientId: "h1",
      name: "owner",
      kind: "human",
      scopes: ["admin"],
    });
    const { id: proposalId } = appendEvent(db, "r1", "tool.proposed", { tool: "edit_file" }, { actor: "model" });

    const untrustedTouched: LspLaunchSpec[] = [];
    const untrustedLsp = openEngineLspForProject({
      stateDir,
      projectRoot: root,
      userPath,
      env: { PATH: "" },
      manager: spyHandle(untrustedTouched),
    })!;
    expect(untrustedLsp.trustedFolder).toBe(false);
    const untrustedRc = makeRc(db, root, stateDir, untrustedLsp);
    expect(await beforeEditDiagnostics(untrustedRc, { nodeId: "n1", toolName: "edit_file", abs: file, ensureProposal: () => proposalId })).toBeNull();
    expect(untrustedTouched).toEqual([]);

    trustFolder(stateDir, root);
    const planTouched: LspLaunchSpec[] = [];
    const planLsp = openEngineLspForProject({
      stateDir,
      projectRoot: root,
      userPath,
      env: { PATH: "" },
      manager: spyHandle(planTouched),
    })!;
    const planRc = makeRc(db, root, stateDir, planLsp, { mode: "plan" });
    expect(await beforeEditDiagnostics(planRc, { nodeId: "n2", toolName: "edit_file", abs: file, ensureProposal: () => proposalId })).toBeNull();
    expect(planTouched).toEqual([]);
  });
});

function projectServerSpec(stateDir: string, program: string, extraArgs: string[] = []): LspLaunchSpec {
  const row = serverRow("typescript")!;
  return {
    row,
    resolved: {
      ok: true,
      file: process.execPath,
      args: [program, "--mode=pull", ...extraArgs],
      program,
      version: "7.0.2",
      fromProject: true,
      digest: hashFile(program, MAX_PROJECT_FILE_BYTES * 2),
    },
    stateDir,
  };
}

function makeManager(opts?: Parameters<typeof createLspManager>[0]): LspManager {
  const mgr = createLspManager(opts);
  managers.push(mgr);
  return mgr;
}

describe("project TypeScript start check", () => {
  test("a crash restart with changed bytes does not start and is not a failure", async () => {
    const { root, stateDir, aux, file } = makeTemp();
    const program = join(aux, "fake-lsp.mjs");
    writeFileSync(program, readFileSync(FAKE_SERVER, "utf8"), "utf8");
    const countFile = join(aux, "count.txt");
    const events: LspFailedEvent[] = [];
    const mgr = makeManager({ backoffMs: () => 120, maxRestarts: 3, onEvent: (e) => events.push(e) });
    mgr.touch({ server: projectServerSpec(stateDir, program, ["--crash-after-init", `--count-file=${countFile}`]), root, abs: file });
    await waitFor(() => mgr.status()[0]?.state === "backoff");
    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(1);

    writeFileSync(program, readFileSync(program, "utf8") + "\n// changed\n", "utf8");
    await waitFor(() => mgr.status().length === 0, 3000);
    expect(Number(readFileSync(countFile, "utf8").trim())).toBe(1);
    expect(events).toEqual([]);
  });

  test("a crash restart with the same bytes starts again", async () => {
    const { root, stateDir, aux, file } = makeTemp();
    const program = join(aux, "fake-lsp.mjs");
    writeFileSync(program, readFileSync(FAKE_SERVER, "utf8"), "utf8");
    const countFile = join(aux, "count.txt");
    const mgr = makeManager({ backoffMs: () => 20, maxRestarts: 3 });
    mgr.touch({ server: projectServerSpec(stateDir, program, ["--crash-after-init", `--count-file=${countFile}`]), root, abs: file });
    await waitFor(() => {
      if (!existsSync(countFile)) return false;
      return Number(readFileSync(countFile, "utf8").trim()) >= 2;
    }, 3000);
    expect(Number(readFileSync(countFile, "utf8").trim())).toBeGreaterThanOrEqual(2);
  });

  test("a change between decision and a delayed start does not start it", async () => {
    const { root, stateDir, aux, file } = makeTemp();
    const program = join(aux, "fake-lsp.mjs");
    writeFileSync(program, readFileSync(FAKE_SERVER, "utf8"), "utf8");
    const countFile = join(aux, "count.txt");
    const events: LspFailedEvent[] = [];
    const mgr = makeManager({ shutdownTimeoutMs: 1000, onEvent: (e) => events.push(e) });
    const oldSpec: LspLaunchSpec = {
      row: serverRow("tsgo")!,
      resolved: {
        ok: true,
        file: process.execPath,
        args: [FAKE_SERVER, "--mode=pull", "--slow-shutdown-ms=250"],
        program: FAKE_SERVER,
      },
      stateDir,
    };
    mgr.touch({ server: oldSpec, root, abs: file });
    await waitFor(() => mgr.status().some((s) => s.name === "tsgo" && s.state === "ready"));
    const stopping = mgr.stopServer("tsgo", root, "closed");
    mgr.touch({
      server: projectServerSpec(stateDir, program, [`--count-file=${countFile}`]),
      root,
      abs: file,
    });
    writeFileSync(program, readFileSync(program, "utf8") + "\n// changed while waiting\n", "utf8");
    await stopping;
    await waitFor(() => !mgr.status().some((s) => s.name === "typescript"), 3000);
    expect(existsSync(countFile)).toBe(false);
    expect(events).toEqual([]);
  });
});
