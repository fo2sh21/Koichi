import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { afterEditDiagnostics, beforeEditDiagnostics, reportLspFileChanges } from "../src/graph/engine/edit-diagnostics.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { createChooseServerCache } from "../src/index/lsp/choose-cache.ts";
import type { LspServerStatus } from "../src/index/lsp/manager-docs.ts";
import { serverRow } from "../src/index/lsp/registry.ts";
import type { ChosenServer } from "../src/index/lsp/resolve.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { languageServerOutsideItem, type EngineLsp, type LspManagerHandle } from "../src/runtime/lsp-home.ts";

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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-lsp-cache-")));
  temps.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const fileA = join(root, "a.ts");
  writeFileSync(fileA, "export const a = 1;\n");
  const db = openLog(join(stateDir, "harness.db"));
  dbs.push(db);
  startRun(db, "r1");
  return { base, root, stateDir, fileA, db };
}

function makeRc(
  db: ReturnType<typeof openLog>,
  root: string,
  stateDir: string | undefined,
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
      ...(stateDir !== undefined ? { stateDir } : {}),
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

function makeManagerHandle(statuses: () => LspServerStatus[]) {
  const touched: string[] = [];
  const stopped: string[] = [];
  const handle: LspManagerHandle = {
    touch: (input) => {
      touched.push(`${input.server.resolved.file} ${input.server.resolved.args.join(" ")}`);
    },
    before: async () => null,
    after: async () => null,
    filesChanged: () => {},
    stopServer: async (name) => {
      stopped.push(name);
    },
    stopServersByName: async (name) => {
      stopped.push(name);
    },
    status: statuses,
    onEvent: () => () => {},
  };
  return { handle, touched, stopped };
}

function chosenFor(file: string, args: string[], name = "tsgo"): ChosenServer {
  return {
    row: serverRow(name)!,
    server: { ok: true, file, args, program: file },
  };
}

describe("chooseServer cache", () => {
  test("caches hits and nulls for 30s, keys on ext/root/PATH/PATHEXT/config, and caps at 64 entries", () => {
    let nowMs = 1_000;
    let calls = 0;
    let next: ChosenServer | null = null;
    const cache = createChooseServerCache({
      now: () => nowMs,
      resolve: () => {
        calls++;
        return next;
      },
    });
    const cfgA = { enabled: true, servers: { a: { enabled: true }, b: { enabled: false } } };
    const cfgB = { servers: { b: { enabled: false }, a: { enabled: true } }, enabled: true };
    const ctx = { projectRoot: "/proj", env: { PATH: "/bin", PATHEXT: ".EXE" } };

    // Null result is cached for 30s.
    expect(cache.get(".ts", cfgA, ctx)).toEqual({ chosen: null, fromCache: false });
    expect(cache.get("TS", cfgB, ctx)).toEqual({ chosen: null, fromCache: true });
    expect(calls).toBe(1);

    // Changing PATH, PATHEXT, root, or config misses.
    expect(cache.get(".ts", cfgA, { projectRoot: "/proj", env: { PATH: "/usr/bin", PATHEXT: ".EXE" } }).fromCache).toBe(false);
    expect(cache.get(".ts", cfgA, { projectRoot: "/proj", env: { PATH: "/bin", PATHEXT: ".COM" } }).fromCache).toBe(false);
    expect(cache.get(".ts", cfgA, { projectRoot: "/other", env: { PATH: "/bin", PATHEXT: ".EXE" } }).fromCache).toBe(false);
    expect(cache.get(".ts", { enabled: false, servers: {} }, ctx).fromCache).toBe(false);
    expect(calls).toBe(5);

    // Expires after 30s.
    nowMs += 30_000;
    next = chosenFor("/bin/tsgo", ["--lsp", "--stdio"]);
    expect(cache.get(".ts", cfgA, ctx)).toEqual({ chosen: next, fromCache: false });
    expect(calls).toBe(6);

    // Bounded to 64 entries.
    cache.clear();
    for (let i = 0; i < 65; i++) {
      cache.get(".ts", cfgA, { projectRoot: `/p-${i}`, env: { PATH: "/bin" } });
    }
    expect(cache.size).toBe(64);
    const beforeEvict = calls;
    expect(cache.get(".ts", cfgA, { projectRoot: "/p-0", env: { PATH: "/bin" } }).fromCache).toBe(false);
    expect(calls).toBe(beforeEvict + 1);
  });

  test("cheap never reasons skip lookup completely", async () => {
    const { root, stateDir, fileA, db } = makeEnv();
    let calls = 0;
    const cache = createChooseServerCache({
      resolve: () => {
        calls++;
        return chosenFor("/bin/tsgo", ["--lsp", "--stdio"]);
      },
    });
    const { handle } = makeManagerHandle(() => []);
    const baseLsp: EngineLsp = { config: { enabled: true, servers: {} }, trustedFolder: true, definedIn: "cfg", manager: handle };

    const cases: RunContext[] = [
      makeRc(db, root, undefined, baseLsp),
      makeRc(db, root, stateDir, { ...baseLsp, trustedFolder: false }),
      makeRc(db, root, stateDir, baseLsp, { mode: "plan" }),
      makeRc(db, root, stateDir, { ...baseLsp, config: { enabled: false, servers: {} } }),
      makeRc(db, root, stateDir, baseLsp, { permissions: effectivePermissions({ permissions: { build: { cmd: "deny" } } }, undefined) }),
    ];
    const scriptRc = makeRc(db, root, stateDir, baseLsp);
    scriptRc.currentCaller = { kind: "script", callId: "sc1" };
    cases.push(scriptRc);

    for (const rc of cases) {
      expect(await beforeEditDiagnostics(rc, { nodeId: "n1", toolName: "edit_file", abs: fileA, ensureProposal: () => 1, cache })).toBeNull();
      await afterEditDiagnostics(rc, null, { nodeId: "n1", toolName: "read_file", abs: fileA, output: {}, ensureProposal: () => 1, cache });
    }
    expect(calls).toBe(0);
  });

  test("turning the setting off stops a running server at the next read or edit", async () => {
    const { root, stateDir, fileA, db } = makeEnv();
    const { handle, touched, stopped } = makeManagerHandle(() => [
      { name: "tsgo", root, state: "ready", restarts: 0, consecutiveTimeouts: 0, openDocs: 1, inFlight: 0, lastUsedAt: 1 },
    ]);
    const lsp: EngineLsp = { config: { enabled: false, servers: {} }, trustedFolder: true, definedIn: "cfg", manager: handle };
    const rc = makeRc(db, root, stateDir, lsp);
    await beforeEditDiagnostics(rc, { nodeId: "n1", toolName: "edit_file", abs: fileA, ensureProposal: () => 1 });
    expect(stopped).toEqual(["tsgo"]);
    await afterEditDiagnostics(rc, null, { nodeId: "n1", toolName: "read_file", abs: fileA, output: {}, ensureProposal: () => 1 });
    expect(stopped).toEqual(["tsgo", "tsgo"]);
    expect(touched).toEqual([]);
  });

  test("an unapproved or failed server does not repeat the lookup on every read", async () => {
    const { root, stateDir, fileA, db } = makeEnv();
    const chosen = chosenFor("/bin/tsgo", ["--lsp", "--stdio"]);
    let calls = 0;
    const cache = createChooseServerCache({
      resolve: () => {
        calls++;
        return chosen;
      },
    });
    let statuses: LspServerStatus[] = [];
    const { handle, touched } = makeManagerHandle(() => statuses);
    const lsp: EngineLsp = { config: { enabled: true, servers: {} }, trustedFolder: true, definedIn: "cfg", env: { PATH: "/bin" }, manager: handle };
    const { id: proposalId } = appendEvent(db, "r1", "tool.proposed", { tool: "read_file" }, { actor: "model" });
    const read = (rc: RunContext) =>
      afterEditDiagnostics(rc, null, { nodeId: "n1", toolName: "read_file", abs: fileA, output: {}, ensureProposal: () => proposalId, cache });

    const waiting = makeRc(db, root, stateDir, lsp);
    await read(waiting);
    await read(waiting);
    expect(calls).toBe(1);
    expect(touched).toEqual([]);

    const item = languageServerOutsideItem("tsgo", root, chosen.server, "cfg");
    new OutsideApprovals(stateDir).approve(item, inspectItem(item, { projectRoot: root }), {
      clientId: "h1",
      name: "owner",
      kind: "human",
      scopes: ["admin"],
    });
    statuses = [
      {
        name: "tsgo",
        root,
        state: "failed",
        restarts: 3,
        consecutiveTimeouts: 0,
        openDocs: 0,
        inFlight: 0,
        file: chosen.server.file,
        args: chosen.server.args,
        lastUsedAt: 1,
      },
    ];
    await read(makeRc(db, root, stateDir, lsp, { sessionId: "s2" }));
    expect(touched).toHaveLength(1);
    expect(calls).toBe(1);
  });

  test("cached hit refreshes before touch when no live matching server exists, and decides on fresh program", async () => {
    const { root, stateDir, fileA, db } = makeEnv();
    const oldProg = "/bin/tsgo-old";
    const newProg = "/bin/tsgo-new";
    const args = ["--lsp", "--stdio"];
    let current: ChosenServer | null = chosenFor(oldProg, args);
    let calls = 0;
    const cache = createChooseServerCache({
      resolve: () => {
        calls++;
        return current;
      },
    });

    // Record approval ONLY for oldProg.
    const item = languageServerOutsideItem("tsgo", root, current!.server, "cfg");
    new OutsideApprovals(stateDir).approve(item, inspectItem(item, { projectRoot: root }), {
      clientId: "h1",
      name: "owner",
      kind: "human",
      scopes: ["admin"],
    });

    let statuses: LspServerStatus[] = [];
    const { handle, touched } = makeManagerHandle(() => statuses);
    const lsp: EngineLsp = { config: { enabled: true, servers: {} }, trustedFolder: true, definedIn: "cfg", env: { PATH: "/bin" }, manager: handle };
    const rc = makeRc(db, root, stateDir, lsp);

    // Prime cache and live server with oldProg.
    await afterEditDiagnostics(rc, null, { nodeId: "n1", toolName: "read_file", abs: fileA, output: {}, ensureProposal: () => 1, cache });
    expect(calls).toBe(1);
    expect(touched).toEqual([`${oldProg} --lsp --stdio`]);

    // While live matching server exists, cached hit skips fresh lookup.
    statuses = [
      {
        name: "tsgo",
        root,
        state: "ready",
        restarts: 0,
        consecutiveTimeouts: 0,
        openDocs: 1,
        inFlight: 0,
        file: oldProg,
        args,
        lastUsedAt: 1,
      },
    ];
    await afterEditDiagnostics(rc, null, { nodeId: "n2", toolName: "read_file", abs: fileA, output: {}, ensureProposal: () => 1, cache });
    expect(calls).toBe(1);

    // Server gone and binary on PATH changed: cached hit MUST refresh before touch and NOT start unapproved newProg.
    statuses = [];
    current = chosenFor(newProg, args);
    await afterEditDiagnostics(rc, null, { nodeId: "n3", toolName: "read_file", abs: fileA, output: {}, ensureProposal: () => 1, cache });
    expect(calls).toBe(2);
    expect(touched).toEqual([`${oldProg} --lsp --stdio`, `${oldProg} --lsp --stdio`]);
  });

  test("an unattended warning does not stop a later edit in the same run after approval", async () => {
    const { root, stateDir, fileA, db } = makeEnv();
    const chosen = chosenFor("/bin/tsgo", ["--lsp", "--stdio"]);
    let calls = 0;
    const cache = createChooseServerCache({
      resolve: () => {
        calls++;
        return chosen;
      },
    });
    const { handle, touched } = makeManagerHandle(() => []);
    const lsp: EngineLsp = { config: { enabled: true, servers: {} }, trustedFolder: true, definedIn: "cfg", env: { PATH: "/bin" }, manager: handle };
    const rc = makeRc(db, root, stateDir, lsp, { attended: false });
    const edit = (nodeId: string) =>
      beforeEditDiagnostics(rc, { nodeId, toolName: "edit_file", abs: fileA, ensureProposal: () => 1, cache });

    await edit("n1");
    const warns = db.query("SELECT payload FROM events WHERE kind = 'loop.warn'").all() as { payload: string }[];
    expect(warns).toHaveLength(1);
    expect(touched).toEqual([]);

    const item = languageServerOutsideItem("tsgo", root, chosen.server, "cfg");
    new OutsideApprovals(stateDir).approve(item, inspectItem(item, { projectRoot: root }), {
      clientId: "h1",
      name: "owner",
      kind: "human",
      scopes: ["admin"],
    });
    await edit("n2");
    expect(touched).toEqual(["/bin/tsgo --lsp --stdio"]);
    expect(calls).toBe(2);
  });

  test("afterEditDiagnostics does not perform a second lookup", async () => {
    const { root, stateDir, fileA, db } = makeEnv();
    let calls = 0;
    const cache = createChooseServerCache({
      resolve: () => {
        calls++;
        return chosenFor("/bin/tsgo", ["--lsp", "--stdio"]);
      },
    });
    const { handle, stopped } = makeManagerHandle(() => [
      {
        name: "tsgo",
        root,
        state: "ready",
        restarts: 0,
        consecutiveTimeouts: 0,
        openDocs: 1,
        inFlight: 0,
        file: "/bin/tsgo",
        args: ["--lsp", "--stdio"],
        lastUsedAt: 1,
      },
    ]);
    const lsp: EngineLsp = { config: { enabled: true, servers: {} }, trustedFolder: true, definedIn: "cfg", env: { PATH: "/bin" }, manager: handle };
    const rc = makeRc(db, root, stateDir, lsp);
    const snap = {
      serverName: "tsgo",
      rootReal: root,
      abs: fileA,
      token: {
        id: 1,
        serverKey: `tsgo\n${root}`,
        entryId: 1,
        root,
        editedRel: "a.ts",
        editedContent: "",
        scope: ["a.ts"],
        byFile: new Map(),
        docVersions: new Map(),
        createdAt: 0,
      },
    };
    const fakeOut = { existedBefore: true, preSha256: "abc" };
    await afterEditDiagnostics(rc, snap, { nodeId: "n1", toolName: "edit_file", abs: fileA, output: fakeOut, ensureProposal: () => 1, cache });
    expect(calls).toBe(0);

    // If disabled in config, still stops server without calling lookup.
    const disabledRc = makeRc(db, root, stateDir, { ...lsp, config: { enabled: false, servers: {} } });
    await afterEditDiagnostics(disabledRc, snap, { nodeId: "n2", toolName: "edit_file", abs: fileA, output: fakeOut, ensureProposal: () => 1, cache });
    expect(calls).toBe(0);
    expect(stopped).toEqual(["tsgo"]);
  });

  test("reportLspFileChanges forwards changes while a server is starting", () => {
    const { root, stateDir, fileA, db } = makeEnv();
    const sent: Array<{ abs: string; type: string }> = [];
    const { handle: baseHandle } = makeManagerHandle(() => [
      {
        name: "tsgo",
        root,
        state: "starting",
        restarts: 0,
        consecutiveTimeouts: 0,
        openDocs: 0,
        inFlight: 0,
        lastUsedAt: 1,
      },
    ]);
    const handle: LspManagerHandle = {
      ...baseHandle,
      filesChanged: (_root, changes) => {
        sent.push(...changes);
      },
    };
    const lsp: EngineLsp = { config: { enabled: true, servers: {} }, trustedFolder: true, definedIn: "cfg", manager: handle };
    const rc = makeRc(db, root, stateDir, lsp);
    reportLspFileChanges(rc, [{ abs: fileA, type: "created" }]);
    expect(sent).toEqual([{ abs: fileA, type: "created" }]);
  });
});
