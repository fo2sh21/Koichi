import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";
import { runCli } from "../src/runtime/cli.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("direct single-tool outcome", () => {
  test("denied only step ends failed with denial as reason", async () => {
    const db = openLog(":memory:");
    const out = await runGraph(
      db,
      "direct-denied-read",
      buildDirectGraph({ id: "direct-denied-read", tool: "read_file", args: { path: "../outside.txt" } }),
      { mode: "plan", projectRoot: ROOT },
    );
    expect(out.status).toBe("failed");
    expect(out.terminal).toBe(true);
    expect(out.reason).toContain("escapes");
    const denied = out.events.find((e) => e.kind === "tool.denied")!;
    const failed = out.events.find((e) => e.kind === "run.failed")!;
    expect(denied).toBeDefined();
    expect(failed).toBeDefined();
    expect(failed.parent_id).toBe(denied.id);
    expect((JSON.parse(failed.payload) as { reason: string }).reason).toBe(out.reason!);
  });

  test("denied act-node only step ends failed without running verifier or stop", async () => {
    const dir = makeTempDir("lma-direct-act-");
    const db = openLog(":memory:");
    const out = await runGraph(
      db,
      "direct-denied-write",
      buildDirectGraph({ id: "direct-denied-write", tool: "write_file", args: { path: "blocked.txt", content: "hi" } }),
      { mode: "plan", projectRoot: dir },
    );
    expect(out.status).toBe("failed");
    expect(out.terminal).toBe(true);
    expect(out.reason).toContain("plan mode");
    expect(out.events.some((e) => e.kind === "verifier.passed" || e.kind === "verifier.failed")).toBe(false);
    expect(out.events.some((e) => e.kind === "run.completed")).toBe(false);
  });

  test("failing only step ends failed with error as reason", async () => {
    const dir = makeTempDir("lma-direct-fail-");
    writeFileSync(join(dir, "bin.dat"), Buffer.concat([Buffer.from("head"), Buffer.from([0]), Buffer.from("tail")]));
    const db = openLog(":memory:");
    const out = await runGraph(
      db,
      "direct-failing-read",
      buildDirectGraph({ id: "direct-failing-read", tool: "read_file", args: { path: "bin.dat" } }),
      { mode: "build", projectRoot: dir },
    );
    expect(out.status).toBe("failed");
    expect(out.terminal).toBe(true);
    expect(out.reason).toContain("binary file refused");
    const toolResult = out.events.find((e) => e.kind === "tool.result")!;
    const failed = out.events.find((e) => e.kind === "run.failed")!;
    expect(JSON.parse(toolResult.payload)).toMatchObject({ ok: false, error: out.reason });
    expect(failed.parent_id).toBe(toolResult.id);
  });

  test("succeeding only step still ends succeeded", async () => {
    const db = openLog(":memory:");
    const out = await runGraph(
      db,
      "direct-ok-read",
      buildDirectGraph({ id: "direct-ok-read", tool: "read_file", args: { path: "package.json" } }),
      { mode: "plan", projectRoot: ROOT },
    );
    expect(out.status).toBe("succeeded");
    expect(out.terminal).toBe(true);
    expect(out.events.some((e) => e.kind === "run.completed")).toBe(true);
  });

  test("scope exclusion: graph with fail edge or multiple tool nodes keeps existing behavior", async () => {
    const dir = makeTempDir("lma-direct-scope-");
    writeFileSync(join(dir, "ok.txt"), "hello");

    const withFailEdge: GraphManifestSpec = {
      id: "direct-with-fail-edge",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "ret-1",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      nodes: [
        { id: "ret-1", kind: "retrieve", tool: "read_file", args: { path: "../outside.txt" } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "ret-1", to: "stop-1" },
        { from: "ret-1", to: "stop-1", when: "fail" },
      ],
    };
    const outFailEdge = await runGraph(openLog(":memory:"), "scope-fail-edge", withFailEdge, {
      mode: "plan",
      projectRoot: dir,
    });
    expect(outFailEdge.status).toBe("succeeded");

    const twoTools: GraphManifestSpec = {
      id: "direct-two-tools",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "ret-1",
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      nodes: [
        { id: "ret-1", kind: "retrieve", tool: "read_file", args: { path: "../outside.txt" } },
        { id: "ret-2", kind: "retrieve", tool: "read_file", args: { path: "ok.txt" } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "ret-1", to: "ret-2" },
        { from: "ret-2", to: "stop-1" },
      ],
    };
    const outTwoTools = await runGraph(openLog(":memory:"), "scope-two-tools", twoTools, {
      mode: "plan",
      projectRoot: dir,
    });
    expect(outTwoTools.status).toBe("succeeded");
  });

  test("runCli slice returns exitCode 1 on denied read and 0 on allowed read", async () => {
    const stateDir = join(makeTempDir("lma-direct-cli-"), "state");
    mkdirSync(stateDir, { recursive: true });

    const denied = await runCli([
      "slice",
      "--project-root",
      ROOT,
      "--mode",
      "plan",
      "--args",
      '{"path":"../outside.txt"}',
      "--state-dir",
      stateDir,
      "--run-id",
      "cli-slice-denied",
    ]);
    expect(denied.exitCode).toBe(1);
    expect((denied.output as { status: string }).status).toBe("failed");

    const allowed = await runCli([
      "slice",
      "--project-root",
      ROOT,
      "--mode",
      "plan",
      "--args",
      '{"path":"package.json"}',
      "--state-dir",
      stateDir,
      "--run-id",
      "cli-slice-ok",
    ]);
    expect(allowed.exitCode).toBe(0);
    expect((allowed.output as { status: string }).status).toBe("succeeded");
  });
});
