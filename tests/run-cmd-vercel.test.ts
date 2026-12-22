import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { scrubStringWithFlag } from "../src/core/scrub.ts";
import { compilePrefix } from "../src/context/compiler.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { check } from "../src/gateway/chain.ts";
import { argHash, recordGrant } from "../src/gateway/grants.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { auditToolsTierMatrix } from "../src/runtime/cli.ts";
import { toolOutputSource } from "../src/tools/contracts.ts";
import { ghTool } from "../src/tools/gh.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import type { BgReadResult, BgStartResult } from "../src/tools/run_cmd/background.ts";
import type { RunCmdResult } from "../src/tools/run_cmd/exec.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { vercelEnv } from "../src/tools/run_cmd/vercel.ts";
import { webFetchTool } from "../src/tools/web_fetch.ts";

const EXE = process.platform === "win32" ? ".EXE" : "";
const dirs: string[] = [];
let root = "";
let bin = "";
let stateDir = "";
let savedPath: string | undefined;

function writeStubExe(dir: string, name: string, scriptPath: string): void {
  if (process.platform === "win32") {
    writeFileSync(join(dir, `${name}.cmd`), `@"${scriptPath}" %*\n`);
    return;
  }
  const p = join(dir, name);
  writeFileSync(p, `#!/usr/bin/env node\nimport ${JSON.stringify(scriptPath)};\n`);
  chmodSync(p, 0o755);
}

beforeAll(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-vercel-")));
  dirs.push(base);
  root = join(base, "proj");
  bin = join(base, "bin");
  stateDir = join(base, "state");
  for (const d of [root, bin, stateDir]) mkdirSync(d, { recursive: true });
  const nodeLink = join(bin, `node${EXE}`);
  try { linkSync(process.execPath, nodeLink); } catch { copyFileSync(process.execPath, nodeLink); }
  const envDump = join(bin, "dump-env.mjs");
  writeFileSync(envDump, 'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\n');
  const okOut = join(bin, "ok-out.mjs");
  writeFileSync(okOut, 'process.stdout.write("ok:" + process.argv.slice(2).join(" ") + "\\n");\n');
  writeStubExe(bin, "agent-browser", envDump);
  writeStubExe(bin, "agent-desktop", envDump);
  writeStubExe(bin, "rg", okOut);
  savedPath = process.env.PATH;
  process.env.PATH = [bin, savedPath ?? ""].join(delimiter);
});

afterAll(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
});

const c = (cmd: string) => classifyCommand(cmd, { projectRoot: root });

const BROWSER_OBSERVE = ["snapshot", "get", "is", "read", "console", "errors", "a11y", "vitals", "wait", "screenshot", "diff", "skills", "status", "doctor"];
const DESKTOP_OBSERVE = ["snapshot", "find", "get", "is", "screenshot", "list-surfaces", "list-apps", "list-windows", "list-displays", "list-notifications", "wait", "status", "version", "skills", "permissions", "help"];
const ISOLATION_FLAGS = ["--namespace", "--profile", "--state", "--restore", "--cdp", "--auto-connect", "--config", "--proxy", "--proxy-bypass", "--allowed-domains", "--action-policy", "--ignore-https-errors", "--ca-cert", "--agent-id"];
const BROWSER_EXTRA_ISOLATION_VALUED = ["--executable-path", "--extension", "--init-script", "--args", "-p", "--provider", "--cdp-headers", "--restore-check-fn", "--session-name", "--restore-save", "--capture"];

describe("vercel run_cmd classification", () => {
  test("every observe subcommand of both exes is read-only process_spawn", () => {
    for (const sub of BROWSER_OBSERVE) {
      expect([sub, c(`agent-browser ${sub}`)]).toEqual([sub, { effectClass: "process_spawn", readOnly: true, grantKey: `run_cmd:agent-browser ${sub}`, outsideWrite: false, runsProjectCode: false }]);
    }
    for (const sub of DESKTOP_OBSERVE) {
      expect([sub, c(`agent-desktop ${sub}`)]).toEqual([sub, { effectClass: "process_spawn", readOnly: true, grantKey: `run_cmd:agent-desktop ${sub}`, outsideWrite: false, runsProjectCode: false }]);
    }
    for (const cmd of [
      "agent-browser --version", "agent-browser --help", "agent-browser -h", "agent-browser network requests",
      "agent-desktop --version", "agent-desktop --help", "agent-desktop -V", "agent-desktop -h", "agent-desktop help",
      "agent-browser skills get dogfood", "agent-desktop skills get desktop",
      "agent-browser --user-agent myua --json snapshot", "agent-browser --user-agent=myua snapshot",
      "agent-desktop --wait-timeout 5000 -w 100 --trace-strict snapshot", "agent-desktop --wait-for=#ok snapshot",
      "agent-browser snapshot --some-subcmd-flag",
    ]) {
      expect([cmd, c(cmd).effectClass, c(cmd).readOnly]).toEqual([cmd, "process_spawn", true]);
    }
  });

  test("act, navigate except open, sensitive reads, and launch", () => {
    for (const cmd of [
      "agent-browser click @e1", "agent-browser dblclick @e1", "agent-browser fill @e1 hello", "agent-browser type @e1 hello",
      "agent-browser press Enter", "agent-browser back", "agent-browser forward", "agent-browser reload",
      "agent-browser pushstate /next", "agent-browser tab", "agent-browser tab new", "agent-browser frame main",
      "agent-browser find role button", "agent-browser cookies", "agent-browser storage",
      "agent-browser scrollintoview @e1", "agent-browser removeinitscript id1", "agent-browser inspect",
      "agent-browser network route https://example.com --abort", "agent-browser network unroute", "agent-browser network har start",
      "agent-desktop click @e1", "agent-desktop double-click @e1", "agent-desktop type @e1 hi",
      "agent-desktop focus-window 1", "agent-desktop close-app Notes", "agent-desktop clipboard-get", "agent-desktop clipboard-set abc",
    ]) {
      expect([cmd, c(cmd).effectClass, c(cmd).readOnly]).toEqual([cmd, "gui_action", false]);
    }
    expect(c("agent-desktop launch Safari")).toEqual({ effectClass: "process_spawn", readOnly: false, grantKey: "run_cmd:agent-desktop launch", outsideWrite: false, runsProjectCode: false });
  });

  test("open, tab new <url>, and URL-taking subcommands are network_call", () => {
    for (const cmd of [
      "agent-browser open http://127.0.0.1:5173", "agent-browser open https://example.com",
      "agent-browser tab new https://example.com", "agent-browser tab new http://127.0.0.1:5173",
      "agent-browser read https://example.com", "agent-browser vitals https://example.com",
      "agent-browser a11y https://example.com", "agent-browser diff url https://a.com https://b.com",
      "agent-browser record start out.webm https://example.com",
    ]) {
      expect([cmd, c(cmd).effectClass, c(cmd).readOnly]).toEqual([cmd, "network_call", false]);
    }
    expect(c("agent-browser record start ../../out.webm https://example.com")).toMatchObject({ effectClass: "network_call", readOnly: false, outsideWrite: true });
    expect(c("agent-browser record start out.webm")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: false });
    expect(c("agent-browser diff snapshot")).toMatchObject({ effectClass: "process_spawn", readOnly: true });
  });

  test("opaque subcommands, unknown subcommands, and unknown flags before subcommand", () => {
    for (const cmd of [
      "agent-browser eval 1+1", "agent-browser upload @e1 a.txt", "agent-browser auth login", "agent-browser connect ws://x",
      "agent-browser mcp", "agent-browser webmcp", "agent-browser flow", "agent-browser chat", "agent-browser batch",
      "agent-browser plugin", "agent-browser install", "agent-browser upgrade", "agent-browser profiles", "agent-browser state save s.json",
      "agent-browser stream", "agent-browser dashboard", "agent-browser react", "agent-browser bogus-cmd",
      "agent-browser network", "agent-browser network bogus",
      "agent-browser --user-agent snapshot eval \"x\"", "agent-browser --unknown-flag snapshot",
      "agent-browser --wait-timeout 5000 snapshot", "agent-browser --json=true snapshot", "agent-browser --headed=true snapshot",
      "agent-desktop sandbox exec x", "agent-desktop batch", "agent-desktop mcp", "agent-desktop session",
      "agent-desktop trace start", "agent-desktop cursor-overlay", "agent-desktop bogus-cmd",
      "agent-desktop --unknown snapshot", "agent-desktop --headed=true snapshot", "agent-desktop -v",
      "agent-browser", "agent-desktop",
    ]) {
      expect([cmd, c(cmd).effectClass, c(cmd).readOnly]).toEqual([cmd, "opaque", false]);
    }
  });

  test("each isolation flag in both forms makes the stage opaque", () => {
    for (const flag of ISOLATION_FLAGS) {
      const spaced = `agent-browser ${flag} val snapshot`;
      const eq = `agent-browser ${flag}=val snapshot`;
      expect([spaced, c(spaced).effectClass, c(spaced).readOnly]).toEqual([spaced, "opaque", false]);
      expect([eq, c(eq).effectClass, c(eq).readOnly]).toEqual([eq, "opaque", false]);
    }
    for (const flag of BROWSER_EXTRA_ISOLATION_VALUED) {
      for (const cmd of [`agent-browser ${flag} val snapshot`, `agent-browser ${flag}=val snapshot`, `agent-browser snapshot ${flag} val`]) {
        expect([cmd, c(cmd).effectClass, c(cmd).readOnly]).toEqual([cmd, "opaque", false]);
      }
    }
    for (const cmd of ["agent-browser --allow-file-access snapshot", "agent-browser snapshot --allow-file-access", "agent-browser --restore snapshot", "agent-browser --restore mysave snapshot"]) {
      expect([cmd, c(cmd).effectClass, c(cmd).grantKey]).toEqual([cmd, "opaque", "run_cmd:agent-browser snapshot"]);
    }
    const cdp = c("agent-browser --cdp 9222 snapshot");
    expect(cdp.effectClass).toBe("opaque");
    expect(cdp.grantKey).toBe("run_cmd:agent-browser snapshot");
    expect(c("agent-desktop --agent-id=a1 click @e1").effectClass).toBe("opaque");
    expect(c("agent-browser open https://example.com --ignore-https-errors").effectClass).toBe("opaque");
  });

  test("--headed enforces at least gui_action and appends --headed to grantKey", () => {
    expect(c("agent-browser click @e1").grantKey).toBe("run_cmd:agent-browser click");
    expect(c("agent-browser --headed click @e1")).toEqual({ effectClass: "gui_action", readOnly: false, grantKey: "run_cmd:agent-browser click --headed", outsideWrite: false, runsProjectCode: false });
    expect(c("agent-desktop --headed click @e1")).toEqual({ effectClass: "gui_action", readOnly: false, grantKey: "run_cmd:agent-desktop click --headed", outsideWrite: false, runsProjectCode: false });
    expect(c("agent-browser --headed snapshot")).toEqual({ effectClass: "gui_action", readOnly: false, grantKey: "run_cmd:agent-browser snapshot --headed", outsideWrite: false, runsProjectCode: false });
    expect(c("agent-browser --headed open https://example.com")).toEqual({ effectClass: "network_call", readOnly: false, grantKey: "run_cmd:agent-browser open --headed", outsideWrite: false, runsProjectCode: false });
    expect(c("agent-desktop --headed launch Safari")).toEqual({ effectClass: "gui_action", readOnly: false, grantKey: "run_cmd:agent-desktop launch --headed", outsideWrite: false, runsProjectCode: false });
  });

  test("a grant for agent-desktop click does not cover agent-desktop --headed click", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "g-headed");
      const registry = createRegistry([runCmdTool]);
      const opts = { mode: "build" as const, projectRoot: root, db, runId: "g-headed", registry };
      const plain = { command: "agent-desktop click @e1 --screenshot ../../out.png" };
      const headed = { command: "agent-desktop --headed click @e1 --screenshot ../../out.png" };
      expect(check("run_cmd", plain, opts).verdict).toBe("ask");
      recordGrant(db, "g-headed", { scope: "run", tool: "run_cmd", grantKey: "run_cmd:agent-desktop click", argHash: argHash("run_cmd", plain), taint: false, registryVersion: registry.version }, "user");
      expect(check("run_cmd", plain, opts).verdict).toBe("allow");
      expect(check("run_cmd", headed, opts).verdict).toBe("ask");
      expect(check("run_cmd", { command: "agent-browser click @e1" }, opts).verdict).toBe("allow");
    } finally {
      db.close();
    }
  });

  test("file-writing subcommands and flags set readOnly false and outsideWrite", () => {
    expect(c("agent-browser screenshot")).toMatchObject({ effectClass: "process_spawn", readOnly: true, outsideWrite: false });
    expect(c("agent-desktop screenshot")).toMatchObject({ effectClass: "process_spawn", readOnly: true, outsideWrite: false });
    expect(c("agent-browser screenshot --full")).toMatchObject({ effectClass: "process_spawn", readOnly: true, outsideWrite: false });
    expect(c("agent-browser screenshot ../../out.png")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: true });
    expect(c("agent-desktop screenshot ../../out.png")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: true });
    expect(c("agent-browser pdf out.pdf")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: false });
    expect(c("agent-browser pdf ../../out.pdf")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: true });
    expect(c("agent-browser download @e1 ../../dl.zip")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: true });
    expect(c("agent-browser record start rec.webm")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: false });
    expect(c("agent-browser trace stop ../../trace.zip")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: true });
    expect(c("agent-browser profiler stop prof.json")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: false });
    expect(c("agent-desktop --trace out.json snapshot")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: false });
    expect(c("agent-desktop --trace ../../out.json snapshot")).toMatchObject({ effectClass: "process_spawn", readOnly: false, outsideWrite: true });
    expect(c("agent-desktop --screenshot=../../shot.png click @e1")).toMatchObject({ effectClass: "gui_action", readOnly: false, outsideWrite: true });
    expect(c("agent-browser network har stop out.har")).toMatchObject({ effectClass: "gui_action", readOnly: false, outsideWrite: false });
    expect(c("agent-browser network har stop ../../out.har")).toMatchObject({ effectClass: "gui_action", readOnly: false, outsideWrite: true });
  });

  test("pipeline agent-browser snapshot | rg button stays read-only", () => {
    expect(c("agent-browser snapshot | rg button")).toEqual({ effectClass: "process_spawn", readOnly: true, grantKey: "run_cmd:agent-browser snapshot", outsideWrite: false, runsProjectCode: false });
  });
});

describe("vercelEnv and child env", () => {
  test("vercelEnv sets exactly the six vars with sanitized session and creates dirs", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-venv-")));
    dirs.push(base);
    const sDir = join(base, "state");
    expect(vercelEnv([["rg", "foo"]], { stateDir: sDir, runId: "r1" })).toEqual({});
    expect(existsSync(join(sDir, "vercel"))).toBe(false);
    expect(vercelEnv([["agent-browser", "snapshot"]], { stateDir: sDir })).toEqual({});
    expect(vercelEnv([["agent-browser", "snapshot"]], { runId: "r1" })).toEqual({});

    const env = vercelEnv([["agent-browser", "snapshot"]], { stateDir: sDir, runId: "r/1:2?3_a-Z" });
    const vercelRoot = join(resolve(sDir), "vercel");
    expect(Object.keys(env).sort()).toEqual(["AGENT_BROWSER_DOWNLOAD_PATH", "AGENT_BROWSER_SCREENSHOT_DIR", "AGENT_BROWSER_SESSION", "AGENT_BROWSER_SOCKET_DIR", "AGENT_DESKTOP_HOME", "AGENT_DESKTOP_SESSION"]);
    expect(env).toEqual({
      AGENT_DESKTOP_HOME: join(vercelRoot, "desktop"),
      AGENT_DESKTOP_SESSION: "run-r-1-2-3_a-Z",
      AGENT_BROWSER_SESSION: "run-r-1-2-3_a-Z",
      AGENT_BROWSER_SOCKET_DIR: join(vercelRoot, "browser"),
      AGENT_BROWSER_SCREENSHOT_DIR: join(vercelRoot, "screenshots"),
      AGENT_BROWSER_DOWNLOAD_PATH: join(vercelRoot, "downloads"),
    });
    for (const k of ["AGENT_DESKTOP_HOME", "AGENT_BROWSER_SOCKET_DIR", "AGENT_BROWSER_SCREENSHOT_DIR", "AGENT_BROWSER_DOWNLOAD_PATH"] as const) {
      expect(isAbsolute(env[k])).toBe(true);
      expect(existsSync(env[k])).toBe(true);
    }
  });

  test("foreground and background run_cmd spawns receive vercel env only for vercel exes", async () => {
    const fg = (await runCmdTool.run({ command: "agent-browser snapshot" }, { projectRoot: root, stateDir, runId: "fg/run:1" })) as RunCmdResult;
    expect(fg.exitCode).toBe(0);
    const fgEnv = (JSON.parse(fg.output) as { env: Record<string, string> }).env;
    expect(fgEnv.AGENT_BROWSER_SESSION).toBe("run-fg-run-1");
    expect(fgEnv.AGENT_DESKTOP_SESSION).toBe("run-fg-run-1");
    expect(fgEnv.AGENT_DESKTOP_HOME).toBe(scrubStringWithFlag(join(resolve(stateDir), "vercel", "desktop")).out);

    const started = (await runCmdTool.run({ command: "agent-desktop snapshot", background: "run" }, { projectRoot: root, stateDir, runId: "bg/run:2" })) as BgStartResult;
    const deadline = Date.now() + 10_000;
    let readRes: BgReadResult;
    for (;;) {
      readRes = (await runCmdTool.run({ readHandle: started.handle }, { projectRoot: root, stateDir, runId: "bg/run:2" })) as BgReadResult;
      if (!readRes.alive) break;
      if (Date.now() > deadline) throw new Error("background stub did not exit");
      await Bun.sleep(20);
    }
    const bgEnv = (JSON.parse(readRes.output) as { env: Record<string, string> }).env;
    expect(bgEnv.AGENT_DESKTOP_SESSION).toBe("run-bg-run-2");
    expect(bgEnv.AGENT_BROWSER_DOWNLOAD_PATH).toBe(scrubStringWithFlag(join(resolve(stateDir), "vercel", "downloads")).out);
  });
});

describe("vercel taint and profile instructions", () => {
  const loopFor = (profile?: GraphManifestSpec["profile"], planEnvelope?: GraphManifestSpec["planEnvelope"]): GraphManifestSpec => ({
    id: `vercel-loop-${profile ?? "default"}`,
    version: "1.0.0",
    tier: "direct",
    ...(profile ? { profile } : {}),
    ...(planEnvelope ? { planEnvelope } : {}),
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  });

  test("stub-provider run marks agent-browser run_cmd external and plain rg tool", async () => {
    expect(webFetchTool.taintsOutput).toBe(true);
    expect(ghTool.taintsOutput).toBe(true);
    expect(toolOutputSource(runCmdTool, { command: "agent-browser snapshot" })).toBe("external");
    expect(toolOutputSource(runCmdTool, { command: "agent-desktop snapshot" })).toBe("external");
    expect(toolOutputSource(runCmdTool, { command: "rg button" })).toBe("tool");

    const db = openLog(":memory:");
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c-browser", name: "run_cmd", args: { command: "agent-browser snapshot" } }, { id: "c-desktop", name: "run_cmd", args: { command: "agent-desktop snapshot" } }, { id: "c-rg", name: "run_cmd", args: { command: "rg button" } }] }),
        stubTurn({ text: "done" }),
      ]);
      const out = await runGraph(db, "taint-vercel", loopFor(undefined, { allowedTools: ["run_cmd"], maxEffectClass: "process_spawn", allowOutsideRoot: false }), { mode: "build", projectRoot: root, stateDir, provider, registry: createRegistry([runCmdTool]) });
      expect(out.status).toBe("paused");
      const finalOut = await resumeGraph(db, "taint-vercel", { mode: "build", projectRoot: root, stateDir, provider, registry: createRegistry([runCmdTool]), humanApprovalId: "ack-vercel" });
      expect(finalOut.status).toBe("succeeded");
      const rows = projectedTranscript(db, "taint-vercel");
      expect(rows.find((r) => r.tool_call_id === "c-browser")?.source).toBe("external");
      expect(rows.find((r) => r.tool_call_id === "c-desktop")?.source).toBe("external");
      expect(rows.find((r) => r.tool_call_id === "c-rg")?.source).toBe("tool");
    } finally { db.close(); }
  });

  test("plan/build gateway verdicts and tier matrix audit handle gui_action and vercel commands", () => {
    expect(auditToolsTierMatrix(defaultRegistry())).toEqual(expect.objectContaining({ ok: true, findings: [] }));
    const db = openLog(":memory:");
    try {
      startRun(db, "gw-vercel");
      const registry = createRegistry([runCmdTool]);
      const build = { mode: "build" as const, projectRoot: root, db, runId: "gw-vercel", registry };
      const plan = { ...build, mode: "plan" as const };
      expect(check("run_cmd", { command: "agent-browser snapshot" }, plan).verdict).toBe("allow");
      expect(check("run_cmd", { command: "agent-browser click @e1" }, plan).verdict).toBe("deny");
      expect(check("run_cmd", { command: "agent-browser open https://example.com" }, build).verdict).toBe("ask");
      expect(check("run_cmd", { command: "agent-browser eval 1" }, build).verdict).toBe("ask");
      expect(check("run_cmd", { command: "agent-browser tab new" }, build)).toMatchObject({ verdict: "allow", effectiveEffectClass: "gui_action" });
      expect(check("run_cmd", { command: "agent-browser tab new --json" }, build)).toMatchObject({ verdict: "allow", effectiveEffectClass: "gui_action" });
      expect(check("run_cmd", { command: "agent-desktop --trace ../../t.json trace start" }, build)).toMatchObject({ verdict: "ask", effectiveEffectClass: "opaque", classification: expect.objectContaining({ outsideWrite: true }) });
    } finally { db.close(); }
  });

  test("taintsOutput function also marks failed tool calls external when tainted", async () => {
    const db = openLog(":memory:");
    try {
      const throwTool = { name: "taint_fn_stub", description: "throws on taint", inputSchema: z.strictObject({ taint: z.boolean() }), schemaVersion: 1, tier: "read" as const, taintsOutput: (args: unknown) => Boolean((args as { taint?: boolean })?.taint), validate: () => null, run: () => { throw new Error("boom"); } };
      const provider = createStubProvider([stubTurn({ calls: [{ id: "c-ext-err", name: "taint_fn_stub", args: { taint: true } }, { id: "c-tool-err", name: "taint_fn_stub", args: { taint: false } }] }), stubTurn({ text: "done" })]);
      const out = await runGraph(db, "taint-err", loopFor(), { mode: "build", projectRoot: root, stateDir, provider, registry: createRegistry([throwTool]) });
      expect(out.status).toBe("succeeded");
      const rows = projectedTranscript(db, "taint-err");
      expect(rows.find((r) => r.tool_call_id === "c-ext-err")?.source).toBe("external");
      expect(rows.find((r) => r.tool_call_id === "c-tool-err")?.source).toBe("tool");
    } finally { db.close(); }
  });

  test("tester and desktop instruction line appears only for those profiles", async () => {
    const testerLine = "To test, run `agent-browser skills get dogfood` with run_cmd and follow it.";
    const desktopLine = "For desktop tasks, run `agent-desktop skills get desktop` with run_cmd and follow it.";
    const sys = (p: ReturnType<typeof createStubProvider>) => (p.requests[0]!.body.messages as { role: string; content: string }[])[0]!.content;

    const db = openLog(":memory:");
    try {
      const runWith = async (id: string, profile?: GraphManifestSpec["profile"], operatorInstructions?: string) => {
        const provider = createStubProvider([stubTurn({ text: "done" })]);
        const out = await runGraph(db, id, loopFor(profile), { mode: "build", projectRoot: root, stateDir, provider, ...(operatorInstructions ? { operatorInstructions } : {}) });
        expect(out.status).toBe("succeeded");
        return sys(provider);
      };
      const base = await runWith("p-default");
      const coding = await runWith("p-coding", "coding");
      const research = await runWith("p-research", "file-research");
      expect(coding).toBe(base);
      expect(research).toBe(base);
      expect(base).not.toContain(testerLine);
      expect(base).not.toContain(desktopLine);

      const codingWithOp = await runWith("p-coding-op", "coding", "keep brief");
      const researchWithOp = await runWith("p-research-op", "file-research", "keep brief");
      expect(codingWithOp).toBe(researchWithOp);
      expect(codingWithOp).not.toContain(testerLine);
      expect(codingWithOp).not.toContain(desktopLine);

      const tester = await runWith("p-tester", "tester");
      expect(tester).toContain(`## Operator instructions\n${testerLine}`);
      expect(tester).not.toContain(desktopLine);
      expect(await runWith("p-tester-op", "tester", "keep brief")).toContain(`## Operator instructions\nkeep brief\n${testerLine}`);

      const desktop = await runWith("p-desktop", "desktop");
      expect(desktop).toContain(`## Operator instructions\n${desktopLine}`);
      expect(desktop).not.toContain(testerLine);

      expect(compilePrefix(defaultRegistry(), { nodeProfile: "coding" })).toBe(compilePrefix(defaultRegistry()));
    } finally {
      db.close();
    }
  });
});
