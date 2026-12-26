import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { appendEvent, openLog, readRun, startRun, sweepOrphans } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph, buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, McpConnectionLost, type McpSet } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lma-mcp-lost-"));
  dirs.push(dir);
  const root = join(dir, "proj");
  const stateDir = join(dir, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(join(dir, "runs.db"));
  return { root, stateDir, db };
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeEnv(onRun: (signal?: AbortSignal) => Promise<unknown>) {
  const search: ToolDef = {
    name: MCP_SEARCH_TOOL,
    description: "Search MCP.",
    inputSchema: z.strictObject({}),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    validate: () => null,
    run: async () => "ok",
  };
  const call: ToolDef = {
    name: MCP_CALL_TOOL,
    description: "Call MCP.",
    inputSchema: z.strictObject({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) }),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    validate: () => null,
    run: async () => "never",
  };
  const registry = createRegistry([...defaultRegistry().tools.values(), search, call]);
  const real: ToolDef = {
    name: "github__create_issue",
    mcp: { server: "github", tool: "create_issue", defHash: "h1" },
    description: "Create issue.",
    inputSchema: z.strictObject({ title: z.string() }),
    schemaVersion: 1,
    tier: "opaque",
    effectClass: "opaque",
    reversibility: "irreversible",
    taintsOutput: true,
    classifyRange: ["opaque"],
    classify: () => ({
      effectClass: "opaque",
      readOnly: false,
      grantKey: "github__create_issue#h1",
      outsideWrite: false,
      runsProjectCode: false,
    }),
    validate: () => null,
    run: async (_args, ctx) => onRun(ctx.signal),
  };
  const mcp: McpSet = {
    promptServers: () => [],
    lookup: (name) => (name === real.name ? real : undefined),
    shownInFull: () => [],
    rewrite: (args) => {
      const rec = args as { tool?: string; arguments?: Record<string, unknown> };
      return { ok: true, tool: rec.tool!, args: rec.arguments ?? {} };
    },
    search: async () => "ok",
    toolState: () => ({
      server: "github",
      state: {
        definition: { name: "create_issue", description: real.description, inputSchema: {} },
        defHash: "h1",
        status: "on",
        textChecked: true,
      },
    }),
    accept: () => true,
    itemNeedingApproval: () => undefined,
    items: () => [],
    stopSession: async () => {},
    close: async () => {},
  };
  return { registry, real, mcp };
}

function toolResultTexts(db: ReturnType<typeof openLog>, runId: string): string[] {
  const rows = projectedTranscript(db, runId).filter((r) => r.item_kind === "tool_result");
  return rows.map((r) => {
    const item = loadTranscriptItem(db, r.blob_ref);
    return item.kind === "tool_result" ? item.content : "";
  });
}

describe("lost MCP calls", () => {
  test("McpConnectionLost logs unconfirmed_effect, warns the model, and sends only once", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let sends = 0;
      const { registry, real, mcp } = makeEnv(async () => {
        sends++;
        throw new McpConnectionLost("socket closed");
      });
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { title: "hi" } } }] }),
        stubTurn({ text: "I will check before retrying.", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "lost-conn",
        tier: "auto",
        prompt: "create issue",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-lost-conn", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(sends).toBe(1);
      const unc = out.events.filter((e) => e.kind === "unconfirmed_effect");
      expect(unc).toHaveLength(1);
      expect(JSON.parse(unc[0]!.payload).reason).toBe("mcp_connection_lost");
      const texts = toolResultTexts(db, "r-lost-conn");
      expect(texts[0]!.toLowerCase()).toContain("this may have happened; check before doing it again");
      expect(JSON.stringify(provider.requests[1]!.body).toLowerCase()).toContain(
        "this may have happened; check before doing it again",
      );
    } finally {
      db.close();
    }
  });

  test("watchdog timeout during MCP call logs unconfirmed_effect and warns model without repeating", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let sends = 0;
      const { registry, real, mcp } = makeEnv(
        (signal) =>
          new Promise((_, reject) => {
            sends++;
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      );
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { title: "slow" } } }] }),
      ]);
      const manifest = buildReActGraph({
        id: "lost-wd",
        tier: "auto",
        prompt: "create issue",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-lost-wd", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        inactivityWatchdogMs: 120,
      });
      expect(sends).toBe(1);
      expect(out.status).toBe("failed");
      expect(out.events.some((e) => e.kind === "unconfirmed_effect")).toBe(true);
      expect(toolResultTexts(db, "r-lost-wd")[0]!.toLowerCase()).toContain(
        "this may have happened; check before doing it again",
      );
    } finally {
      db.close();
    }
  });

  test("cancel during MCP call logs unconfirmed_effect and warns model without repeating", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let sends = 0;
      const ctrl = new AbortController();
      const { registry, real, mcp } = makeEnv(
        (signal) =>
          new Promise((_, reject) => {
            sends++;
            setTimeout(() => ctrl.abort(), 20);
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      );
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { title: "cancel" } } }] }),
      ]);
      const manifest = buildReActGraph({
        id: "lost-cancel",
        tier: "auto",
        prompt: "create issue",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-lost-cancel", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        signal: ctrl.signal,
      });
      expect(sends).toBe(1);
      expect(out.status).toBe("interrupted");
      expect(out.events.some((e) => e.kind === "unconfirmed_effect")).toBe(true);
      expect(toolResultTexts(db, "r-lost-cancel")[0]!.toLowerCase()).toContain(
        "this may have happened; check before doing it again",
      );
    } finally {
      db.close();
    }
  });

  test("crash between approval and result marks unconfirmed_effect and resume refuses to resend", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const { registry, real, mcp } = makeEnv(async () => "should never resend");
      startRun(db, "r-crash", { tier: "direct" });
      const prop = appendEvent(
        db,
        "r-crash",
        "tool.proposed",
        { nodeId: "loop-1", tool: real.name, args: { title: "once" } },
        { actor: "model" },
      );
      appendEvent(
        db,
        "r-crash",
        "tool.approved",
        {
          nodeId: "loop-1",
          proposalId: prop.id,
          tool: real.name,
          tier: "opaque",
          effectClass: "opaque",
          reversibility: "irreversible",
          args: { title: "once" },
        },
        { parentId: prop.id, actor: "kernel" },
      );

      // Simulate restart sweep seeing no live process lock.
      sweepOrphans(db, "r-other", { stateDir });
      const events = readRun(db, "r-crash");
      const unc = events.filter((e) => e.kind === "unconfirmed_effect");
      expect(unc).toHaveLength(1);
      expect(JSON.parse(unc[0]!.payload).reason).toBe("orphan_sweep_in_flight_mutation");

      let err: unknown;
      try {
        await resumeGraph(db, "r-crash", {
          mode: "build",
          projectRoot: root,
          stateDir,
          registry,
          mcp,
        });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("interrupted");
    } finally {
      db.close();
    }
  });

  test("direct-graph MCP call that times out does not repeat on resume", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let sends = 0;
      const { registry, real, mcp } = makeEnv(
        (signal) =>
          new Promise((_, reject) => {
            sends++;
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      );
      const manifest = buildDirectGraph({
        id: "lost-direct-wd",
        tool: real.name,
        args: { title: "once" },
        declaredEffectClass: "opaque",
        planEnvelope: { allowedTools: [...registry.tools.keys(), real.name], maxEffectClass: "opaque" },
      });
      const paused = await runGraph(db, "r-direct-wd", manifest, {
        mode: "build",
        attended: true,
        approvePlan: true,
        projectRoot: root,
        stateDir,
        registry: Object.freeze({ ...registry, hidden: (name: string) => mcp.lookup(name) }),
        mcp,
        approvalsAllow: [real.name],
        inactivityWatchdogMs: 100,
      });
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("no_progress");
      expect(sends).toBe(1);
      expect(paused.events.some((e) => e.kind === "unconfirmed_effect")).toBe(true);

      const resumed = await resumeGraph(db, "r-direct-wd", {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry: Object.freeze({ ...registry, hidden: (name: string) => mcp.lookup(name) }),
        mcp,
        answer: "continue",
      });
      expect(sends).toBe(1);
      expect(resumed.status).not.toBe("succeeded");
      expect(resumed.events.some((e) => e.kind === "unconfirmed_effect")).toBe(true);
    } finally {
      db.close();
    }
  });
});
