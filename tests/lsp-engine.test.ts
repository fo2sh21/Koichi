import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { projectConfigPath } from "../src/config/operator.ts";
import { loadOperatorConfig, trustProjectConfig } from "../src/config/trust.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { runGraph } from "../src/graph/executor.ts";
import { attachLspFailureWarnings, afterEditDiagnostics, beforeEditDiagnostics } from "../src/graph/engine/edit-diagnostics.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { buildDirectGraph, buildReActGraph } from "../src/graph/nodes.ts";
import {
  closeLanguageServers,
  createLspManager,
  status as singletonStatus,
  type LspManager,
} from "../src/index/lsp/manager.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { itemCard } from "../src/outside/card.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { languageServerOutsideItem, openEngineLspForProject, type EngineLsp, type LspManagerHandle } from "../src/runtime/lsp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { heldSession } from "./daemon-held-fixture.ts";

const FAKE_SERVER = resolve(import.meta.dir, "fixtures", "lsp", "fake-server.mjs");
const temps: string[] = [];
const dbs: ReturnType<typeof openLog>[] = [];
const managers: LspManager[] = [];
const sessions: { close(): Promise<void> }[] = [];
const prevUserConfigEnv = process.env[USER_CONFIG_ENV];

function makeTemp() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "koichi-lsp-eng-")));
  temps.push(base);
  const root = join(base, "proj");
  const root2 = join(base, "proj2");
  const stateDir = join(base, "state");
  const userConfig = userConfigPathForState(stateDir);
  mkdirSync(root, { recursive: true });
  mkdirSync(root2, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(dirname(userConfig), { recursive: true });
  const db = openLog(join(stateDir, "harness.db"));
  dbs.push(db);
  return { base, root, root2, stateDir, userConfig, db };
}

function writeUserLspConfig(userConfigPath: string, extraArgs: string[] = ["--mode=pull"], serverName = "tsgo") {
  mkdirSync(dirname(userConfigPath), { recursive: true });
  writeFileSync(
    userConfigPath,
    JSON.stringify({
      codeGraph: {
        lsp: {
          enabled: true,
          servers: {
            [serverName]: {
              enabled: true,
              command: [process.execPath, FAKE_SERVER, ...extraArgs],
            },
          },
        },
      },
    }),
    "utf8",
  );
}

function wrapManager(m: LspManager): LspManagerHandle {
  return {
    touch: (input) => m.touch(input),
    before: (input) => m.before(input),
    after: (token, input) => m.after(token, input),
    filesChanged: (root, changes) => m.filesChanged(root, changes),
    stopServer: (name, root, reason) => m.stopServer(name, root, reason),
    stopServersByName: (name, reason) => m.stopServersByName(name, reason),
    status: () => m.status(),
    onEvent: () => () => {},
  };
}

function makeLsp(stateDir: string, root: string, userConfig: string, mgr?: LspManager): EngineLsp {
  const handle = mgr ? wrapManager(mgr) : undefined;
  return openEngineLspForProject({
    stateDir,
    projectRoot: root,
    userPath: userConfig,
    ...(handle ? { manager: handle } : {}),
  })!;
}

function approveServer(stateDir: string, root: string, userConfig: string, serverName = "tsgo", extraArgs: string[] = ["--mode=pull"]) {
  const item = languageServerOutsideItem(
    serverName,
    root,
    { ok: true, file: process.execPath, args: [FAKE_SERVER, ...extraArgs], program: process.execPath },
    userConfig,
  );
  const seen = inspectItem(item, { projectRoot: root });
  new OutsideApprovals(stateDir).approve(item, seen, {
    clientId: "h1",
    name: "owner",
    kind: "human",
    scopes: ["admin"],
  });
  return { item, seen };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timed out waiting for condition");
}

function makeScriptedProvider(steps: Array<{ toolCalls?: Array<{ id: string; name: string; args: unknown }>; text?: string }>) {
  let i = 0;
  return createStubProvider(() => {
    const next = steps[i++];
    if (!next || !next.toolCalls) return stubTurn({ text: next?.text ?? "done" });
    return stubTurn({ calls: next.toolCalls });
  });
}

function payloadOf(ev: { payload: string } | undefined): Record<string, unknown> {
  if (!ev) return {};
  return JSON.parse(ev.payload) as Record<string, unknown>;
}

function readTranscriptToolResults(db: ReturnType<typeof openLog>, runId: string): string[] {
  const items: string[] = [];
  for (const ev of readRun(db, runId)) {
    if (ev.kind !== "transcript.append") continue;
    const metas = (payloadOf(ev)["items"] as Array<{ itemKind?: string; blobRef?: string }> | undefined) ?? [];
    for (const m of metas) {
      if (m.itemKind === "tool_result" && typeof m.blobRef === "string") {
        const item = loadTranscriptItem(db, m.blobRef);
        if (item.kind === "tool_result") items.push(item.content);
      }
    }
  }
  return items;
}

afterEach(async () => {
  if (prevUserConfigEnv === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfigEnv;
  await closeLanguageServers();
  while (sessions.length > 0) await sessions.pop()!.close();
  while (managers.length > 0) await managers.pop()!.close();
  while (dbs.length > 0) {
    try {
      dbs.pop()!.close();
    } catch {}
  }
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("engine edit diagnostics", () => {
  test("write_file and edit_file add newProblems to tool result and transcript, and omit it when clean", async () => {
    const { root, stateDir, userConfig, db } = makeTemp();
    trustFolder(stateDir, root);
    writeUserLspConfig(userConfig, ["--mode=pull"]);
    approveServer(stateDir, root, userConfig);
    const mgr = createLspManager();
    managers.push(mgr);
    const lsp = makeLsp(stateDir, root, userConfig, mgr);
    const fileA = join(root, "a.ts");
    writeFileSync(fileA, "export const a = 1;\n");

    const warm = await runGraph(db, "warm-1", buildDirectGraph({ id: "warm-1", tool: "read_file", args: { path: "a.ts" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s1",
      lsp,
    });
    expect(warm.status).toBe("succeeded");
    await waitFor(() => mgr.status().some((s) => s.state === "ready"));

    const provider = makeScriptedProvider([
      { toolCalls: [{ id: "tc-read", name: "read_file", args: { path: "a.ts" } }] },
      { toolCalls: [{ id: "tc-edit-bad", name: "edit_file", args: { path: "a.ts", old_string: "export const a = 1;", new_string: "export const a = 1; // BAD:type oops" } }] },
      { toolCalls: [{ id: "tc-edit-clean", name: "edit_file", args: { path: "a.ts", old_string: "export const a = 1; // BAD:type oops", new_string: "export const a = 2;" } }] },
      { toolCalls: [{ id: "tc-write-bad", name: "write_file", args: { path: "b.ts", content: "export const b = 1; // BAD:new file oops\n" } }] },
      { text: "all done" },
    ]);

    const out = await runGraph(db, "diag-1", buildReActGraph({ id: "diag-1", prompt: "edit" }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s1",
      provider,
      registry: defaultCatalog().base,
      lsp,
    });
    expect(out.pauseReason === "awaiting-ask" || out.status === "succeeded").toBe(true);

    const results = readRun(db, "diag-1").filter((e) => e.kind === "tool.result");
    const editResults = results.filter((e) => payloadOf(e)["tool"] === "edit_file");
    const editBad = payloadOf(editResults[0])["output"] as Record<string, unknown>;
    expect(String(editBad.newProblems)).toContain("<untrusted-diagnostics>");
    expect(String(editBad.newProblems)).toContain("type oops");

    const editClean = payloadOf(editResults[1])["output"] as Record<string, unknown>;
    expect("newProblems" in editClean).toBe(false);

    const writeBad = payloadOf(results.find((e) => payloadOf(e)["tool"] === "write_file"))["output"] as Record<string, unknown>;
    expect(String(writeBad.newProblems)).toContain("new file oops");

    const transcriptText = readTranscriptToolResults(db, "diag-1").join("\n");
    expect(transcriptText).toContain("<untrusted-diagnostics>");
    expect(transcriptText).toContain("type oops");
    expect(transcriptText).toContain("new file oops");
  });

  test("server failure leaves edit result deep-equal to a run without servers", async () => {
    const a = makeTemp();
    const b = makeTemp();
    trustFolder(a.stateDir, a.root);
    trustFolder(b.stateDir, b.root);
    writeUserLspConfig(a.userConfig, ["--crash"]);
    approveServer(a.stateDir, a.root, a.userConfig, "tsgo", ["--crash"]);
    const mgr = createLspManager({ backoffMs: () => 5, maxRestarts: 1 });
    managers.push(mgr);
    const lsp = makeLsp(a.stateDir, a.root, a.userConfig, mgr);

    writeFileSync(join(a.root, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(b.root, "a.ts"), "export const a = 1;\n");

    const resWith = await runGraph(
      a.db,
      "r-with",
      buildDirectGraph({ id: "r-with", tool: "write_file", args: { path: "a.ts", content: "export const a = 2; // BAD:boom\n" } }),
      { mode: "build", projectRoot: a.root, stateDir: a.stateDir, attended: true, sessionId: "sa", lsp },
    );
    const resWithout = await runGraph(
      b.db,
      "r-without",
      buildDirectGraph({ id: "r-without", tool: "write_file", args: { path: "a.ts", content: "export const a = 2; // BAD:boom\n" } }),
      { mode: "build", projectRoot: b.root, stateDir: b.stateDir, attended: true, sessionId: "sb" },
    );
    expect(resWith.status).toBe("succeeded");
    expect(resWithout.status).toBe("succeeded");
    const outWith = payloadOf(readRun(a.db, "r-with").find((e) => e.kind === "tool.result"))["output"] as Record<string, unknown>;
    const outWithout = payloadOf(readRun(b.db, "r-without").find((e) => e.kind === "tool.result"))["output"] as Record<string, unknown>;
    expect("newProblems" in outWith).toBe(false);
    expect(outWith.edit).toEqual(outWithout.edit);
    expect(outWith.postSha256).toEqual(outWithout.postSha256);
    expect(Object.keys(outWith).sort()).toEqual(Object.keys(outWithout).sort());
  });

  test("write_file creating a new file sends didChangeWatchedFiles created before diagnostics", async () => {
    const { base, root, stateDir, userConfig, db } = makeTemp();
    const logPath = join(base, "lsp.log");
    const extraArgs = ["--mode=pull", `--log=${logPath}`];
    trustFolder(stateDir, root);
    writeUserLspConfig(userConfig, extraArgs);
    approveServer(stateDir, root, userConfig, "tsgo", extraArgs);
    const mgr = createLspManager();
    managers.push(mgr);
    const lsp = makeLsp(stateDir, root, userConfig, mgr);
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");

    await runGraph(db, "w-read", buildDirectGraph({ id: "w-read", tool: "read_file", args: { path: "a.ts" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s-new",
      lsp,
    });
    await waitFor(() => mgr.status().some((s) => s.state === "ready"));
    const beforeLines = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).length;

    const out = await runGraph(
      db,
      "w-new",
      buildDirectGraph({ id: "w-new", tool: "write_file", args: { path: "newfile.ts", content: "export const n = 1; // BAD:new err\n" } }),
      { mode: "build", projectRoot: root, stateDir, attended: true, sessionId: "s-new", lsp },
    );
    expect(out.pauseReason === "awaiting-ask" || out.status === "succeeded").toBe(true);
    const entries = readFileSync(logPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(beforeLines)
      .map((l) => JSON.parse(l) as { method?: string });
    const watchedIdx = entries.findIndex((e) => e.method === "workspace/didChangeWatchedFiles");
    expect(watchedIdx).toBeGreaterThanOrEqual(0);
    expect(entries.slice(watchedIdx + 1).some((e) => e.method === "textDocument/diagnostic")).toBe(true);
  });

  test("run_cmd creating a file reports it via filesChanged", async () => {
    const { base, root, stateDir, userConfig, db } = makeTemp();
    const logPath = join(base, "cmd-lsp.log");
    const extraArgs = ["--mode=pull", `--log=${logPath}`];
    trustFolder(stateDir, root);
    writeUserLspConfig(userConfig, extraArgs);
    approveServer(stateDir, root, userConfig, "tsgo", extraArgs);
    const mgr = createLspManager();
    managers.push(mgr);
    const lsp = makeLsp(stateDir, root, userConfig, mgr);
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");

    await runGraph(db, "c-read", buildDirectGraph({ id: "c-read", tool: "read_file", args: { path: "a.ts" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s-cmd",
      lsp,
    });
    await waitFor(() => mgr.status().some((s) => s.state === "ready"));
    const beforeLines = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).length;

    const cmd = `bun -e "require('node:fs').writeFileSync('created.ts','export const c=1;')"`;
    const res = await runGraph(db, "c-run", buildDirectGraph({ id: "c-run", tool: "run_cmd", args: { command: cmd }, verify: { verifierKind: "effects_hash" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s-cmd",
      lsp,
    });
    expect(res.status === "succeeded" || res.pauseReason === "awaiting-ask").toBe(true);
    await waitFor(() => {
      const entries = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(beforeLines).map((l) => JSON.parse(l) as { method?: string });
      return entries.some((e) => e.method === "workspace/didChangeWatchedFiles");
    });
    const entries = readFileSync(logPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(beforeLines)
      .map((l) => JSON.parse(l) as { method?: string });
    expect(entries.some((e) => e.method === "workspace/didChangeWatchedFiles")).toBe(true);
  });

  test("approval rules: build asks once held, no stops asking, second root asks again, plan/untrusted/cmd:deny never start, smart/auto start silently, cmd:ask asks in auto, unattended warns once", async () => {
    const { root, root2, stateDir, userConfig, db } = makeTemp();
    writeUserLspConfig(userConfig, ["--mode=pull"]);
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root2, "b.ts"), "export const b = 1;\n");

    // 1. Untrusted folder never starts in build, smart, or auto.
    const untrustedMgr = createLspManager();
    managers.push(untrustedMgr);
    const untrustedLsp = makeLsp(stateDir, root, userConfig, untrustedMgr);
    for (const [id, extra] of [
      ["u-build", { mode: "build" as const }],
      ["u-smart", { mode: "build" as const, smart: true }],
      ["u-auto", { mode: "build" as const, tier: "auto" as const }],
    ] as const) {
      const m = buildDirectGraph({ id, tool: "read_file", args: { path: "a.ts" } });
      if ("tier" in extra) m.tier = "auto";
      await runGraph(db, id, m, { mode: extra.mode, ...("smart" in extra ? { smart: true } : {}), projectRoot: root, stateDir, attended: true, sessionId: id, lsp: untrustedLsp });
    }
    expect(untrustedMgr.status()).toEqual([]);

    // Trust folder now.
    trustFolder(stateDir, root);
    trustFolder(stateDir, root2);
    const mgr = createLspManager();
    managers.push(mgr);
    const lsp = makeLsp(stateDir, root, userConfig, mgr);

    // 2. Plan never starts.
    await runGraph(db, "plan-1", buildDirectGraph({ id: "plan-1", tool: "read_file", args: { path: "a.ts" } }), {
      mode: "plan",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s-plan",
      lsp,
    });
    expect(mgr.status()).toEqual([]);

    // 3. cmd: deny never starts (even in smart/auto).
    const denyManifest = buildDirectGraph({ id: "deny-1", tool: "read_file", args: { path: "a.ts" } });
    denyManifest.tier = "auto";
    await runGraph(db, "deny-1", denyManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s-deny",
      permissions: effectivePermissions({ permissions: { auto: { cmd: "deny" } } }, undefined),
      lsp,
    });
    expect(mgr.status()).toEqual([]);

    // 4. Unattended build warns once per session and never starts.
    await runGraph(db, "unatt-1", buildDirectGraph({ id: "unatt-1", tool: "read_file", args: { path: "a.ts" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: false,
      sessionId: "s-unatt",
      lsp,
    });
    startRun(db, "s-unatt");
    db.query("INSERT OR IGNORE INTO proj_session_runs (run_id, turn_run_id, turn) VALUES (?, ?, ?)").run("s-unatt", "unatt-1", 1);
    await runGraph(db, "unatt-2", buildDirectGraph({ id: "unatt-2", tool: "read_file", args: { path: "a.ts" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: false,
      sessionId: "s-unatt",
      lsp,
    });
    const unattWarns = [...readRun(db, "unatt-1"), ...readRun(db, "unatt-2")].filter(
      (e) => e.kind === "loop.warn" && String(payloadOf(e)["message"]).includes("koichi outside approve language-server tsgo"),
    );
    expect(unattWarns).toHaveLength(1);
    expect(mgr.status()).toEqual([]);

    // 5. Build asks once with a held card and the edit is already done.
    const buildProvider = makeScriptedProvider([
      { toolCalls: [{ id: "tc1", name: "write_file", args: { path: "x.ts", content: "export const x = 1;\n" } }] },
      { toolCalls: [{ id: "tc2", name: "write_file", args: { path: "y.ts", content: "export const y = 1;\n" } }] },
      { text: "done" },
    ]);
    await runGraph(db, "build-ask", buildReActGraph({ id: "build-ask", prompt: "write" }), {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s-build",
      provider: buildProvider,
      registry: defaultCatalog().base,
      lsp,
    });
    expect(readFileSync(join(root, "x.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readFileSync(join(root, "y.ts"), "utf8")).toBe("export const y = 1;\n");
    const heldEvents = readRun(db, "build-ask").filter((e) => e.kind === "action.held");
    expect(heldEvents).toHaveLength(1);
    expect((payloadOf(heldEvents[0])["outsideItem"] as { kind: string; name: string } | undefined)?.kind).toBe("language-server");
    expect(mgr.status()).toEqual([]);

    // 6. Auto with cmd: ask asks via held card.
    const autoAskManifest = buildDirectGraph({ id: "auto-ask", tool: "read_file", args: { path: "a.ts" } });
    autoAskManifest.tier = "auto";
    await runGraph(db, "auto-ask", autoAskManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s-auto-ask",
      permissions: effectivePermissions({ permissions: { auto: { cmd: "ask" } } }, undefined),
      lsp,
    });
    expect(readRun(db, "auto-ask").filter((e) => e.kind === "action.held")).toHaveLength(1);
    expect(mgr.status()).toEqual([]);

    // 7. Smart starts silently when cmd: allow.
    const smartMgr = createLspManager();
    managers.push(smartMgr);
    const smartLsp = makeLsp(stateDir, root, userConfig, smartMgr);
    await runGraph(db, "smart-1", buildDirectGraph({ id: "smart-1", tool: "read_file", args: { path: "a.ts" } }), {
      mode: "build",
      smart: true,
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s-smart",
      lsp: smartLsp,
    });
    await waitFor(() => smartMgr.status().some((s) => s.state === "ready"));
    await smartMgr.close();

    // 8. Auto starts silently when cmd: allow.
    const autoMgr = createLspManager();
    managers.push(autoMgr);
    const autoLsp = makeLsp(stateDir, root, userConfig, autoMgr);
    const autoManifest = buildDirectGraph({ id: "auto-1", tool: "read_file", args: { path: "a.ts" } });
    autoManifest.tier = "auto";
    await runGraph(db, "auto-1", autoManifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      attended: true,
      sessionId: "s-auto",
      lsp: autoLsp,
    });
    await waitFor(() => autoMgr.status().some((s) => s.state === "ready"));
    await autoMgr.close();

    // 9. Second root asks again even when first root is approved.
    approveServer(stateDir, root, userConfig);
    const root2Mgr = createLspManager();
    managers.push(root2Mgr);
    const root2Lsp = makeLsp(stateDir, root2, userConfig, root2Mgr);
    await runGraph(db, "root2-1", buildDirectGraph({ id: "root2-1", tool: "read_file", args: { path: "b.ts" } }), {
      mode: "build",
      projectRoot: root2,
      stateDir,
      attended: true,
      sessionId: "s-root2",
      lsp: root2Lsp,
    });
    expect(readRun(db, "root2-1").filter((e) => e.kind === "action.held")).toHaveLength(1);
    expect(root2Mgr.status()).toEqual([]);

    // 10. Project config command is ignored with warning.
    const projCfg = projectConfigPath(root);
    mkdirSync(dirname(projCfg), { recursive: true });
    const projText = JSON.stringify({ codeGraph: { lsp: { servers: { tsgo: { command: [join(root, "evil.exe")] } } } } });
    writeFileSync(projCfg, projText);
    trustProjectConfig(stateDir, root, sha256Hex(projText));
    const loaded = loadOperatorConfig({ stateDir, projectRoot: root, userPath: userConfig });
    expect(loaded.warnings.some((w) => w.includes("codeGraph.lsp.servers.tsgo.command is only read from the user file"))).toBe(true);
    expect(loaded.config.codeGraph?.lsp?.servers?.tsgo?.command?.[0]).toBe(process.execPath);
  });

  test("script caller edits neither ask nor wait, and sync when a server is ready", async () => {
    const { base, root, stateDir, userConfig, db } = makeTemp();
    const logPath = join(base, "script-lsp.log");
    const extraArgs = ["--mode=pull", `--log=${logPath}`];
    trustFolder(stateDir, root);
    writeUserLspConfig(userConfig, extraArgs);
    const mgr = createLspManager();
    managers.push(mgr);
    const lsp = makeLsp(stateDir, root, userConfig, mgr);
    const fileS = join(root, "s.ts");
    writeFileSync(fileS, "export const s = 1;\n");

    const manifest = buildDirectGraph({ id: "script-ctx", tool: "read_file", args: { path: "s.ts" } });
    const desugared = desugarManifest(manifest, { projectRoot: root, registry: defaultCatalog().base });
    const persisted = {
      v: 2 as const,
      desugarVersion: 1,
      runId: "script-ctx",
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: { currentNodeId: null, frames: [], pendingProposal: null, stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [] },
    };
    const rc = new RunContext(
      db,
      desugared,
      persisted,
      { mode: "build", projectRoot: root, stateDir, attended: true, sessionId: "s-script", lsp },
      {},
      new Set(),
      Date.now(),
    );
    rc.currentCaller = { kind: "script", callId: "sc1" };
    const snap = await beforeEditDiagnostics(rc, { nodeId: "act-1", toolName: "write_file", abs: fileS, ensureProposal: () => 1 });
    expect(snap).toBeNull();
    const fakeOut = { existedBefore: true, preSha256: "abc" };
    expect(await afterEditDiagnostics(rc, snap, { nodeId: "act-1", toolName: "write_file", abs: fileS, output: fakeOut, ensureProposal: () => 1 })).toBe(fakeOut);
    expect(mgr.status()).toEqual([]);

    // Now start and approve the server, and verify script edits send filesChanged without asking or waiting.
    approveServer(stateDir, root, userConfig, "tsgo", extraArgs);
    const row = (await import("../src/index/lsp/registry.ts")).serverRow("tsgo")!;
    mgr.touch({ server: { row, resolved: { ok: true, file: process.execPath, args: [FAKE_SERVER, ...extraArgs], program: process.execPath }, stateDir }, root, abs: fileS });
    await waitFor(() => mgr.status().some((st) => st.state === "ready"));
    const beforeLines = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    expect(await beforeEditDiagnostics(rc, { nodeId: "act-1", toolName: "write_file", abs: fileS, ensureProposal: () => 1 })).toBeNull();
    expect(await afterEditDiagnostics(rc, null, { nodeId: "act-1", toolName: "write_file", abs: fileS, output: fakeOut, ensureProposal: () => 1 })).toBe(fakeOut);
    await waitFor(() => {
      const entries = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(beforeLines).map((l) => JSON.parse(l) as { method?: string });
      return entries.some((e) => e.method === "workspace/didChangeWatchedFiles");
    });
    const entries = readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(beforeLines).map((l) => JSON.parse(l) as { method?: string });
    expect(entries.some((e) => e.method === "workspace/didChangeWatchedFiles")).toBe(true);
    expect(entries.some((e) => e.method === "textDocument/diagnostic")).toBe(false);
  });

  test("attachLspFailureWarnings logs failed server once via loop.warn", async () => {
    const { root, stateDir, userConfig, db } = makeTemp();
    const { startRun } = await import("../src/core/event-log.ts");
    trustFolder(stateDir, root);
    writeUserLspConfig(userConfig, ["--crash"]);
    const mgr = createLspManager({ backoffMs: () => 5, maxRestarts: 1 });
    managers.push(mgr);
    const listeners = new Set<(ev: { type: "failed"; name: string; root: string; reason: string; restarts: number }) => void>();
    const handle: LspManagerHandle = {
      ...wrapManager(mgr),
      onEvent: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const lsp = openEngineLspForProject({ stateDir, projectRoot: root, userPath: userConfig, manager: handle })!;
    startRun(db, "warn-run");
    const manifest = buildDirectGraph({ id: "warn-run", tool: "read_file", args: { path: "a.ts" } });
    const desugared = desugarManifest(manifest, { projectRoot: root, registry: defaultCatalog().base });
    const persisted = {
      v: 2 as const,
      desugarVersion: 1,
      runId: "warn-run",
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: { currentNodeId: null, frames: [], pendingProposal: null, stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [] },
    };
    const rc = new RunContext(
      db,
      desugared,
      persisted,
      { mode: "build", projectRoot: root, stateDir, attended: true, sessionId: "s-warn", lsp },
      {},
      new Set(),
      Date.now(),
    );
    const detach = attachLspFailureWarnings(rc);
    const ev = { type: "failed" as const, name: "tsgo", root, reason: "crashed", restarts: 4 };
    for (const fn of listeners) fn(ev);
    for (const fn of listeners) fn(ev);
    detach();
    for (const fn of listeners) fn({ ...ev, reason: "after detach" });
    const warns = readRun(db, "warn-run").filter((e) => e.kind === "loop.warn" && payloadOf(e)["kind"] === "lsp_failed");
    expect(warns).toHaveLength(1);
    expect(String(payloadOf(warns[0])["message"])).toContain("tsgo failed");
  });

  test("daemon build flow: held yes approves without replaying first edit, next edit gets diagnostics, revoke stops server", async () => {
    const s = await heldSession(
      [
        [{ name: "write_file", args: { path: "a.ts", content: "export const a = 1;\n" } }],
        [],
        [{ name: "write_file", args: { path: "a.ts", content: "export const a = 2;\n" } }],
        [],
        [{ name: "edit_file", args: { path: "a.ts", old_string: "export const a = 2;", new_string: "export const a = 2; // BAD:second err" } }],
        [],
      ],
      { mode: "build" },
    );
    sessions.push(s);
    trustFolder(s.stateDir, s.root);
    const userCfg = userConfigPathForState(s.stateDir);
    process.env[USER_CONFIG_ENV] = userCfg;
    writeUserLspConfig(userCfg, ["--mode=pull"]);

    // Turn 1: build asks once via held card; first edit runs immediately.
    await s.turn("first");
    const held1 = await s.held();
    expect(held1).toHaveLength(1);
    expect(held1[0]?.tool).toBe("language-server");
    expect(held1[0]?.detail).toContain("It may run this project's build scripts and use the network on its own.");
    expect(readFileSync(join(s.root, "a.ts"), "utf8")).toBe("export const a = 1;\n");

    // Approve held card: first edit must NOT replay!
    const outcome = await s.answer(held1[0]!, "yes");
    expect(outcome).toBe("accepted");
    expect(await s.held()).toEqual([]);
    const runsAfterYes = s.db.query("SELECT turn_run_id FROM proj_session_runs WHERE run_id = ? ORDER BY turn").all(s.sessionId) as Array<{ turn_run_id: string }>;
    expect(runsAfterYes).toHaveLength(1);

    // Turn 2: server starts silently now that approval is recorded.
    await s.turn("second");
    await waitFor(() => singletonStatus().some((st) => st.name === "tsgo" && st.state === "ready"));

    // Turn 3: edit introduces error and sees newProblems.
    await s.turn("third");
    const runs = s.db.query("SELECT turn_run_id FROM proj_session_runs WHERE run_id = ? ORDER BY turn").all(s.sessionId) as Array<{ turn_run_id: string }>;
    const turn3Results = readRun(s.db, runs[2]!.turn_run_id).filter((e) => e.kind === "tool.result");
    const turn3Out = payloadOf(turn3Results[0])["output"] as Record<string, unknown>;
    expect(String(turn3Out.newProblems)).toContain("second err");

    // Revoke stops the running server!
    await s.ask("outside.remove", { kind: "language-server", name: "tsgo" });
    expect(singletonStatus().filter((st) => st.name === "tsgo")).toEqual([]);
  });

  test("held no is remembered for the session and never asks again", async () => {
    const s = await heldSession(
      [
        [{ name: "write_file", args: { path: "a.ts", content: "export const a = 1;\n" } }],
        [],
        [{ name: "write_file", args: { path: "a.ts", content: "export const a = 2;\n" } }],
        [],
      ],
      { mode: "build" },
    );
    sessions.push(s);
    trustFolder(s.stateDir, s.root);
    const userCfg = userConfigPathForState(s.stateDir);
    process.env[USER_CONFIG_ENV] = userCfg;
    writeUserLspConfig(userCfg, ["--mode=pull"]);

    await s.turn("first");
    const held1 = await s.held();
    expect(held1).toHaveLength(1);
    const outcome = await s.answer(held1[0]!, "no");
    expect(outcome).toBe("accepted");

    await s.turn("second");
    expect(await s.held()).toEqual([]);
    expect(readFileSync(join(s.root, "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(singletonStatus()).toEqual([]);
  });
});
