import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { runCli } from "../src/runtime/cli.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { recordGrant } from "../src/gateway/grants.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-grantsresume-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  return { base, root, ext, stateDir, db };
}

const loopManifest = (): GraphManifestSpec => ({
  id: "grant-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  planEnvelope: {
    allowedTools: ["read_file", "write_file"],
    maxEffectClass: "persistent_effect",
    allowOutsideRoot: true,
  },
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "file_write", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const registry = createRegistry([writeFileTool, readFileTool]);

const evts = (db: ReturnType<typeof openLog>, runId: string, kind: string) =>
  readRun(db, runId).filter((e) => e.kind === kind);
const payloads = (db: ReturnType<typeof openLog>, runId: string, kind: string) =>
  evts(db, runId, kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);

describe("grants resume: deny on resume", () => {
  test("denyAsk records the denial, denies the pending call, and denies a repeat without pausing", async () => {
    const { root, ext, stateDir, db } = setup("deny-ask");
    try {
      const args = { path: join(ext, "a.txt"), content: "no" };
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "w1", name: "write_file", args }] }),
        stubTurn({ calls: [{ id: "w2", name: "write_file", args }] }),
        stubTurn({ text: "done" }),
      ]);
      const common = { mode: "build" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, stateDir, provider, registry };
      const paused = await runGraph(db, "deny-ask", loopManifest(), common);
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-ask");
      const res = await resumeGraph(db, "deny-ask", { ...common, denyAsk: true });
      expect(res.status).toBe("succeeded");
      expect(evts(db, "deny-ask", "grant.denied")).toHaveLength(1);
      expect(payloads(db, "deny-ask", "ask.resolved")).toEqual([{ denied: true }]);
      expect(evts(db, "deny-ask", "tool.denied")).toHaveLength(2);
      expect(existsSync(join(ext, "a.txt"))).toBe(false);
      expect(evts(db, "deny-ask", "run.paused")).toHaveLength(1);
      expect(verifyProjections(db, "deny-ask").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("denyAsk together with an approval, and grantScope without an approval, both throw", async () => {
    const { root, ext, stateDir, db } = setup("deny-throws");
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: join(ext, "a.txt"), content: "no" } }] }),
        stubTurn({ text: "done" }),
      ]);
      const common = { mode: "build" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, stateDir, provider, registry };
      const paused = await runGraph(db, "deny-throws", loopManifest(), common);
      expect(paused.status).toBe("paused");
      await expect(resumeGraph(db, "deny-throws", { ...common, denyAsk: true, humanApprovalId: "a1" })).rejects.toThrow();
      await expect(resumeGraph(db, "deny-throws", { ...common, grantScope: "run" })).rejects.toThrow();
      expect(evts(db, "deny-throws", "grant.denied")).toHaveLength(0);
      expect(evts(db, "deny-throws", "grant.recorded")).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});

describe("grants resume: run grant on resume", () => {
  test("grantScope run approves the pending call and the next outside-root call asks again", async () => {
    const { root, ext, stateDir, db } = setup("run-grant");
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: join(ext, "a.txt"), content: "a" } }] }),
        stubTurn({ calls: [{ id: "w2", name: "write_file", args: { path: join(ext, "b.txt"), content: "b" } }] }),
        stubTurn({ text: "done" }),
      ]);
      const common = { mode: "build" as const, projectRoot: root, outsideRootPolicy: { allowedRoots: [ext] }, stateDir, provider, registry };
      const paused = await runGraph(db, "run-grant", loopManifest(), common);
      expect(paused.status).toBe("paused");
      const res = await resumeGraph(db, "run-grant", { ...common, humanApprovalId: "a1", grantScope: "run" });
      expect(res.status).toBe("paused");
      expect(readFileSync(join(ext, "a.txt"), "utf8")).toBe("a");
      const again = await resumeGraph(db, "run-grant", { ...common, humanApprovalId: "a2" });
      expect(again.status).toBe("paused");
      expect(evts(db, "run-grant", "grant.denied")).toHaveLength(0);
      const done = await resumeGraph(db, "run-grant", { ...common, humanApprovalId: "a3" });
      expect(done.status).toBe("succeeded");
      expect(readFileSync(join(ext, "b.txt"), "utf8")).toBe("b");
      expect(evts(db, "run-grant", "grant.recorded")).toHaveLength(1);
      expect(payloads(db, "run-grant", "ask.resolved")[0]).toEqual({ humanApprovalId: "a1" });
      const approved = payloads(db, "run-grant", "tool.approved");
      expect(approved).toHaveLength(2);
      expect("grantEventId" in approved[0]!).toBe(false);
      expect("grantEventId" in approved[1]!).toBe(false);
      expect(payloads(db, "run-grant", "run.paused").map((p) => p.reason)).toEqual(["awaiting-ask", "awaiting-ask", "awaiting-ask"]);
      expect(verifyProjections(db, "run-grant").ok).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("grants CLI", () => {
  test("grants list prints one JSON row per grant and revoke marks it revoked", async () => {
    const { base, stateDir } = setup("cli-grants");
    const dbPath = join(base, "runs.db");
    const db = openLog(dbPath);
    let g1EventId = 0;
    try {
      startRun(db, "g1");
      g1EventId = recordGrant(db, "g1", { scope: "run", tool: "write_file", grantKey: "write_file", taint: false, registryVersion: "v-test" }, "user").id;
      recordGrant(db, "g1", { scope: "project", tool: "read_file", grantKey: "read_file", taint: false, registryVersion: "v-test" }, "user");
    } finally {
      db.close();
    }
    const common = ["--db", dbPath, "--state-dir", stateDir, "--project-root", base];
    const listed = await runCli(["grants", "list", "g1", ...common]);
    expect(listed.exitCode).toBe(0);
    const rows = String(listed.output).split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: "grant", scope: "run", grantKey: "write_file", revoked: false, used: false });
    expect(rows[1]).toMatchObject({ kind: "grant", scope: "project", grantKey: "read_file" });
    const revoked = await runCli(["grants", "revoke", "g1", String(g1EventId), ...common]);
    expect(revoked.exitCode).toBe(0);
    expect(revoked.output).toMatchObject({ kind: "grant.revoked" });
    const relisted = await runCli(["grants", "list", "g1", ...common]);
    const rowsAfter = String(relisted.output).split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rowsAfter[0]).toMatchObject({ revoked: true });
    expect(rowsAfter[1]).toMatchObject({ revoked: false });
  });

  test("resume --deny-ask denies the paused write and --grant-scope run rides the grant", async () => {
    const { base, root, ext, stateDir } = setup("cli-resume");
    const dbPath = join(base, "runs.db");
    const common = ["--db", dbPath, "--state-dir", stateDir, "--project-root", root, "--allowed-roots", ext];
    writeFileSync(join(base, "deny.json"), JSON.stringify(buildDirectGraph({ id: "cli-deny", tool: "write_file", args: { path: join(ext, "x.txt"), content: "x" } })));
    const paused = await runCli(["run", join(base, "deny.json"), "--run-id", "cli-deny", "--approve-plan", ...common]);
    expect((paused.output as { status: string }).status).toBe("paused");
    const denied = await runCli(["resume", "cli-deny", "--deny-ask", ...common]);
    expect((denied.output as { status: string }).status).toBe("failed");
    const db = openLog(dbPath);
    try {
      const kinds = readRun(db, "cli-deny").map((e) => e.kind);
      expect(kinds).toContain("grant.denied");
      expect(kinds).toContain("tool.denied");
      expect(existsSync(join(ext, "x.txt"))).toBe(false);
    } finally {
      db.close();
    }
    writeFileSync(join(base, "grant.json"), JSON.stringify(buildDirectGraph({ id: "cli-grant", tool: "write_file", args: { path: join(ext, "y.txt"), content: "y" } })));
    const paused2 = await runCli(["run", join(base, "grant.json"), "--run-id", "cli-grant", "--approve-plan", ...common]);
    expect((paused2.output as { status: string }).status).toBe("paused");
    const granted = await runCli(["resume", "cli-grant", "--approve-ask", "--grant-scope", "run", ...common]);
    expect((granted.output as { status: string }).status).toBe("succeeded");
    expect(readFileSync(join(ext, "y.txt"), "utf8")).toBe("y");
  });
});
