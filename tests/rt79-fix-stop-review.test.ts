import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet, type McpToolState } from "../src/mcp/types.ts";
import { stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { createRegistry, defaultRegistry, type ToolRegistry } from "../src/tools/registry.ts";
import type { ToolDef } from "../src/tools/contracts.ts";

async function runReview(holdAsks: boolean, mode: "abort" | "fail") {
  const root = mkdtempSync(join(tmpdir(), "rt79-fix-stop-"));
  const db = openLog(join(root, "runs.db"));
  try {
    mkdirSync(join(root, "state"), { recursive: true });
    const calls: unknown[] = [];
    const state: McpToolState = {
      definition: {
        name: "delete_record",
        description: "Delete a record.",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      defHash: "h1",
      status: "on",
      textChecked: true,
    };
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
    const registry: ToolRegistry = createRegistry([...defaultRegistry().tools.values(), search, call]);
    const real: ToolDef = {
      name: "github__delete_record",
      mcp: { server: "github", tool: "delete_record", defHash: "h1" },
      description: "Delete a record.",
      inputSchema: z.strictObject({ id: z.string() }),
      schemaVersion: 1,
      tier: "opaque",
      effectClass: "opaque",
      reversibility: "irreversible",
      taintsOutput: true,
      classifyRange: ["opaque"],
      classify: () => ({
        effectClass: "opaque",
        readOnly: false,
        grantKey: "github__delete_record#h1",
        outsideWrite: false,
        runsProjectCode: false,
      }),
      validate: () => null,
      run: async (args) => {
        calls.push(args);
        return { ok: true };
      },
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
      toolState: () => ({ server: "github", state }),
      accept: () => true,
      itemNeedingApproval: () => undefined,
      items: () => [],
      stopSession: async () => {},
      close: async () => {},
    };
    const ac = new AbortController();
    let requests = 0;
    const provider: Provider = {
      id: "fake",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send(req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
        requests++;
        if (requests === 1) {
          for (const e of stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { id: "42" } } }] })) yield e;
          return;
        }
        void req;
        if (mode === "fail") {
          yield { type: "error", kind: "server", message: "provider failed", fallbackEligible: false, attempts: 1 };
          return;
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 };
      },
    };
    const manifest = buildReActGraph({
      id: "rt79-fix-stop-review",
      prompt: "Delete record 42.",
      planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
    });
    const pending = runGraph(db, "r-stop", manifest, {
      mode: "build",
      smart: true,
      attended: true,
      projectRoot: root,
      stateDir: join(root, "state"),
      provider,
      registry,
      mcp,
      model: "m",
      signal: ac.signal,
      ...(holdAsks ? { holdAsks: () => true } : {}),
    });
    const deadline = Date.now() + 3000;
    if (mode === "abort") {
      while (requests < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      ac.abort();
    }
    const out = await pending;
    return { out, calls, requests };
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

describe("rt79 fix stop during review of an MCP call", () => {
  for (const holdAsks of [false, true]) {
    test(`stopping the run while the reviewer is asked leaves no question or held call (hold=${holdAsks})`, async () => {
      const r = await runReview(holdAsks, "abort");
      const kinds = r.out.events.map((e) => e.kind);
      expect(r.out.status).toBe("interrupted");
      expect(kinds).not.toContain("approval.reviewed");
      expect(kinds).not.toContain("run.paused");
      expect(kinds).not.toContain("action.held");
      expect(r.calls.length).toBe(0);
      expect(r.requests).toBe(2);
    });
  }

  test("a reviewer failure that is not a stop still pauses with an ask", async () => {
    const r = await runReview(false, "fail");
    const kinds = r.out.events.map((e) => e.kind);
    const reviewed = r.out.events
      .filter((e) => e.kind === "approval.reviewed")
      .map((e) => JSON.parse(e.payload) as { verdict?: string; reason?: string });
    expect(r.out.status).toBe("paused");
    expect(r.out.pauseReason).toBe("awaiting-ask");
    expect(kinds).toContain("run.paused");
    expect(reviewed).toEqual([expect.objectContaining({ verdict: "ask", reason: "reviewer-unavailable" })]);
    expect(r.calls.length).toBe(0);
  });
});
