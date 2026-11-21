import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR } from "../src/core/app-name.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { approvePolicy } from "../src/gateway/policy.ts";
import { runGraph } from "../src/graph/executor.ts";
import { resumeGraph } from "../src/graph/engine/resume.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { runCli } from "../src/runtime/cli.ts";
import { createRegistry } from "../src/tools/registry.ts";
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
  const base = join(tmpdir(), `lma-policyc-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  mkdirSync(join(root, APP_DIR), { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, ext, stateDir, dbPath: join(base, "runs.db") };
}

function writePolicy(root: string, value: unknown): void {
  writeFileSync(join(root, APP_DIR, "policy.json"), typeof value === "string" ? value : JSON.stringify(value));
}

const GRANTS = [{ tool: "write_file", grantKey: "write_file" }];
const common = (s: ReturnType<typeof setup>) => ["--db", s.dbPath, "--state-dir", s.stateDir, "--project-root", s.root];

const loopManifest = (): GraphManifestSpec => ({
  id: "policy-loop",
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

describe("policy CLI", () => {
  test("approve stores the hash and show reports approved, then ignored after an edit", async () => {
    const s = setup("approve-show");
    writePolicy(s.root, { version: 1, grants: GRANTS });
    const approved = await runCli(["policy", "approve", ...common(s)]);
    expect(approved.exitCode).toBe(0);
    const out = approved.output as { sha256: string; grants: unknown[]; stored: boolean; text: string };
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(out.grants).toEqual(GRANTS);
    expect(out.stored).toBe(true);
    expect(out.text).toContain("write_file");
    const shown = await runCli(["policy", "show", ...common(s)]);
    expect(shown.exitCode).toBe(0);
    expect(shown.output).toMatchObject({ sha256: out.sha256, grants: GRANTS, status: "approved" });
    writeFileSync(join(s.root, APP_DIR, "policy.json"), `${JSON.stringify({ version: 1, grants: GRANTS })} `);
    const ignored = await runCli(["policy", "show", ...common(s)]);
    expect(ignored.exitCode).toBe(0);
    expect(ignored.output).toMatchObject({ status: "ignored" });
    expect((ignored.output as { reason: string }).reason).toBe("changed since approval");
  });

  test("approve of a missing file throws", async () => {
    const s = setup("approve-missing");
    await expect(runCli(["policy", "approve", ...common(s)])).rejects.toThrow();
  });

  test("an approved policy lets a CLI run write outside the root", async () => {
    const s = setup("cli-run");
    writePolicy(s.root, { version: 1, grants: GRANTS });
    await runCli(["policy", "approve", ...common(s)]);
    const manifestPath = join(s.base, "m.json");
    writeFileSync(manifestPath, JSON.stringify(buildDirectGraph({ id: "pol", tool: "write_file", args: { path: join(s.ext, "out.txt"), content: "ok" } })));
    const out = await runCli(["run", manifestPath, "--run-id", "pol-run", "--approve-plan", ...common(s), "--allowed-roots", s.ext]);
    expect((out.output as { status: string }).status).toBe("succeeded");
    expect(readFileSync(join(s.ext, "out.txt"), "utf8")).toBe("ok");
  });

  test("an ignored policy warns and the CLI run still pauses", async () => {
    const s = setup("cli-ignored");
    writePolicy(s.root, { version: 1, grants: GRANTS });
    await runCli(["policy", "approve", ...common(s)]);
    writeFileSync(join(s.root, APP_DIR, "policy.json"), `${JSON.stringify({ version: 1, grants: GRANTS })} `);
    const manifestPath = join(s.base, "m.json");
    writeFileSync(manifestPath, JSON.stringify(buildDirectGraph({ id: "pol", tool: "write_file", args: { path: join(s.ext, "out.txt"), content: "ok" } })));
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    };
    try {
      const out = await runCli(["run", manifestPath, "--run-id", "pol-ignored", "--approve-plan", ...common(s), "--allowed-roots", s.ext]);
      expect((out.output as { status: string }).status).toBe("paused");
    } finally {
      console.error = orig;
    }
    expect(errors.some((line) => line.includes("policy .koichi/policy.json ignored: changed since approval"))).toBe(true);
    expect(existsSync(join(s.ext, "out.txt"))).toBe(false);
  });
});

describe("engine run with projectGrants", () => {
  test("an outside-root write proceeds without pausing and tool.approved carries policyGrant", async () => {
    const s = setup("engine");
    writePolicy(s.root, { version: 1, grants: GRANTS });
    const registry = createRegistry([writeFileTool, readFileTool]);
    const approved = approvePolicy(s.stateDir, s.root, registry.version);
    const db = openLog(":memory:");
    try {
      const args = { path: join(s.ext, "a.txt"), content: "a" };
      const provider = createStubProvider([stubTurn({ calls: [{ id: "w1", name: "write_file", args }] }), stubTurn({ text: "done" })]);
      const res = await runGraph(db, "policy-engine", loopManifest(), {
        mode: "build",
        projectRoot: s.root,
        outsideRootPolicy: { allowedRoots: [s.ext] },
        stateDir: s.stateDir,
        provider,
        registry,
        projectGrants: { sha256: approved.sha256, grants: approved.grants },
      });
      expect(res.status).toBe("paused");
      expect(readRun(db, "policy-engine").filter((e) => e.kind === "tool.denied")).toHaveLength(0);
      const done = await resumeGraph(db, "policy-engine", {
        mode: "build",
        projectRoot: s.root,
        stateDir: s.stateDir,
        provider,
        registry,
        humanApprovalId: "pol-human-1",
      });
      expect(done.status).toBe("succeeded");
      expect(readFileSync(join(s.ext, "a.txt"), "utf8")).toBe("a");
      const approvedEvents = readRun(db, "policy-engine")
        .filter((e) => e.kind === "tool.approved")
        .map((e) => JSON.parse(e.payload) as Record<string, unknown>);
      expect(approvedEvents).toHaveLength(1);
      expect(approvedEvents[0]).toMatchObject({ tool: "write_file", policyGrant: { sha256: approved.sha256, index: 0 } });
      expect("grantEventId" in approvedEvents[0]!).toBe(false);
    } finally {
      db.close();
    }
  });
});
