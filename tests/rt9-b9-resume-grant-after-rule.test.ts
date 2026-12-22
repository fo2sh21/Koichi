import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { addLedgerEntry, confirmLedgerEntry } from "../src/context/ledger/store.ts";
import { activeGrants } from "../src/gateway/grants.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

function makeProvider(cmd: string): Provider {
  let turn = 0;
  return {
    id: "fake",
    capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
    async *send(): AsyncIterable<StreamEvent> {
      if (turn++ === 0) {
        yield { type: "tool_call", index: 0, id: "tc1", name: "run_cmd", args: { command: cmd } };
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 10 } };
        yield { type: "finish", reason: "tool_calls" };
        return;
      }
      yield { type: "text", delta: "done" };
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 10 } };
      yield { type: "finish", reason: "stop" };
    },
  };
}

async function runPausedAsk(cmd: string) {
  const base = mkdtempSync(join(tmpdir(), "rt9-b9-"));
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(proj, { recursive: true });
  const reg = defaultRegistry();
  const db = openLog(":memory:");
  const runId = "rt9-b9";
  const prov = makeProvider(cmd);
  const manifest = buildReActGraph({ id: runId, tier: "direct", prompt: "run cmd" });
  const paused = await runGraph(db, runId, manifest, {
    projectRoot: proj, stateDir, mode: "build", registry: reg, provider: prov,
  });
  expect(paused.status).toBe("paused");
  expect(paused.pauseReason).toBe("awaiting-amendment");
  return {
    base, stateDir, proj, reg, db, runId, prov,
    cleanup: () => {
      db.close();
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test("rt9 #419: a confirmed rule blocks granting a run grant when the ask is answered", async () => {
  const cmd = "cmd /c echo hi";
  const env = await runPausedAsk(cmd);
  try {
    const { entry } = addLedgerEntry(env.db, env.runId, { runId: env.runId }, {
      kind: "rule", text: `Never run \`${cmd}\`.`, source: "user_message", seq: 1,
    });
    confirmLedgerEntry(env.db, env.runId, { runId: env.runId }, entry.id);

    const propagated: unknown[] = [];
    const resumed = await resumeGraph(env.db, env.runId, {
      projectRoot: env.proj, stateDir: env.stateDir, mode: "build", registry: env.reg, provider: env.prov,
      humanApprovalId: "u1", approveAmendment: true, grantScope: "run",
      onRunGrant: (g) => propagated.push(g),
    });
    const kinds = readRun(env.db, env.runId).map((e) => e.kind);
    expect({
      resumedStatus: resumed.status,
      ruleBlockedCall: kinds.includes("constraint.blocked"),
      activeGrantsRecorded: activeGrants(env.db, env.runId, env.reg.version).length,
      onRunGrantCalled: propagated.length,
    }).toEqual({
      resumedStatus: "succeeded",
      ruleBlockedCall: true,
      activeGrantsRecorded: 0,
      onRunGrantCalled: 0,
    });
  } finally {
    env.cleanup();
  }
});

test("rt9 #419: a rule about another command still lets the answered ask record its run grant", async () => {
  const cmd = "cmd /c echo hi";
  const env = await runPausedAsk(cmd);
  try {
    const { entry } = addLedgerEntry(env.db, env.runId, { runId: env.runId }, {
      kind: "rule", text: "Never run `cmd /c format Z:`.", source: "user_message", seq: 1,
    });
    confirmLedgerEntry(env.db, env.runId, { runId: env.runId }, entry.id);

    const propagated: unknown[] = [];
    const resumed = await resumeGraph(env.db, env.runId, {
      projectRoot: env.proj, stateDir: env.stateDir, mode: "build", registry: env.reg, provider: env.prov,
      humanApprovalId: "u1", approveAmendment: true, grantScope: "run",
      onRunGrant: (g) => propagated.push(g),
    });
    expect({
      resumedStatus: resumed.status,
      activeGrantsRecorded: activeGrants(env.db, env.runId, env.reg.version).length,
      onRunGrantCalled: propagated.length,
    }).toEqual({
      resumedStatus: "succeeded",
      activeGrantsRecorded: 1,
      onRunGrantCalled: 1,
    });
  } finally {
    env.cleanup();
  }
});
