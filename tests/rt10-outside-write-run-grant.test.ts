import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { DEFAULT_TABLE, mergePermissions } from "../src/gateway/permissions/index.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

function writeOnce(path: string) {
  let turn = 0;
  return {
    id: "fake",
    capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" as const },
    async *send() {
      if (turn++ === 0) {
        yield { type: "tool_call" as const, index: 0, id: "tc1", name: "write_file", args: { path, content: "hi" } };
        yield { type: "usage" as const, usage: { inputTokens: 10, outputTokens: 10 } };
        yield { type: "finish" as const, reason: "tool_calls" as const };
        return;
      }
      yield { type: "text" as const, delta: "done" };
      yield { type: "usage" as const, usage: { inputTokens: 10, outputTokens: 10 } };
      yield { type: "finish" as const, reason: "stop" as const };
    },
  };
}

function makeEnv() {
  const base = mkdtempSync(join(tmpdir(), "rt10-run-grant-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const outside = join(base, "outside");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(proj, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const cleanup = () => {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  };
  return { base, stateDir, proj, outside, cleanup };
}

test("outside-root approval with a run grant does not allow in-project writes under writeProject ask", async () => {
  const { stateDir, proj, outside, cleanup } = makeEnv();
  const db = openLog(":memory:");
  try {
    const reg = defaultRegistry();
    const runId = "rt10-outside-run-grant";
    const target = join(outside, "new1.txt");
    const provider = writeOnce(target);
    const common = {
      projectRoot: proj,
      stateDir,
      mode: "build" as const,
      registry: reg,
      provider,
      outsideRootPolicy: { allowedRoots: [outside], allowReads: true },
    };
    const paused = await runGraph(db, runId, buildReActGraph({ id: runId, tier: "direct", prompt: "write outside" }), common);
    expect(paused.status).toBe("paused");
    await resumeGraph(db, runId, { ...common, humanApprovalId: "appr-1", approveAmendment: true, grantScope: "run" });

    const askWriteProject = mergePermissions(DEFAULT_TABLE, { build: { writeProject: "ask" } }, undefined);
    const inProject = check("write_file", { path: "in_project.txt", content: "x" }, {
      registry: reg,
      mode: "build",
      projectRoot: proj,
      stateDir,
      db,
      runId,
      permissions: askWriteProject,
    });
    const outsideAgain = check("write_file", { path: join(outside, "new2.txt"), content: "x" }, {
      registry: reg,
      mode: "build",
      projectRoot: proj,
      stateDir,
      db,
      runId,
      outsideRootPolicy: { allowedRoots: [outside], allowReads: true },
    });
    const recorded = readRun(db, runId).filter((e) => e.kind === "grant.recorded");
    expect({
      approvedRan: existsSync(target) ? readFileSync(target, "utf8") : null,
      recordedGrants: recorded.length,
      inProjectVerdict: inProject.verdict,
      outsideAgainVerdict: outsideAgain.verdict,
    }).toEqual({
      approvedRan: "hi",
      recordedGrants: 0,
      inProjectVerdict: "ask",
      outsideAgainVerdict: "ask",
    });
  } finally {
    db.close();
    cleanup();
  }
});

test("in-project approval with a run grant still records and allows later in-project writes", async () => {
  const { stateDir, proj, cleanup } = makeEnv();
  const db = openLog(":memory:");
  try {
    const reg = defaultRegistry();
    const runId = "rt10-inside-run-grant";
    const askWriteProject = mergePermissions(DEFAULT_TABLE, { build: { writeProject: "ask" } }, undefined);
    const first = join(proj, "first.txt");
    const provider = writeOnce(first);
    const common = {
      projectRoot: proj,
      stateDir,
      mode: "build" as const,
      registry: reg,
      provider,
      permissions: askWriteProject,
    };
    const paused = await runGraph(db, runId, buildReActGraph({ id: runId, tier: "direct", prompt: "write inside" }), common);
    expect(paused.status).toBe("paused");
    expect(existsSync(first)).toBe(false);
    await resumeGraph(db, runId, { ...common, humanApprovalId: "appr-1", grantScope: "run" });

    const recorded = readRun(db, runId).filter((e) => e.kind === "grant.recorded");
    const payload = recorded[0] ? (JSON.parse(recorded[0].payload) as Record<string, unknown>) : null;
    const second = check("write_file", { path: join(proj, "second.txt"), content: "x" }, {
      registry: reg,
      mode: "build",
      projectRoot: proj,
      stateDir,
      db,
      runId,
      permissions: askWriteProject,
    });
    expect({
      firstWritten: existsSync(first) ? readFileSync(first, "utf8") : null,
      recordedGrants: recorded.length,
      grant: payload ? { scope: payload.scope, tool: payload.tool, grantKey: payload.grantKey } : null,
      bareGrant: payload !== null && !("argHash" in payload),
      secondVerdict: second.verdict,
    }).toEqual({
      firstWritten: "hi",
      recordedGrants: 1,
      grant: { scope: "run", tool: "write_file", grantKey: "write_file" },
      bareGrant: true,
      secondVerdict: "allow",
    });
  } finally {
    db.close();
    cleanup();
  }
});
