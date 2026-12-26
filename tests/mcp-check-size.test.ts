import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { checkMcpTools, MAX_CHECK_BATCH_CHARS, TOO_LARGE_CHECK_REASON } from "../src/mcp/check.ts";
import { applyMcpCheck } from "../src/mcp/service-ops.ts";
import type { McpConnections } from "../src/mcp/connections.ts";
import type { McpToolState } from "../src/mcp/types.ts";

const made: string[] = [];

afterAll(() => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(prefix: string): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(base);
  return base;
}

function hugeTool(name: string): McpToolState {
  return {
    definition: {
      name,
      description: "x".repeat(4_000),
      inputSchema: { type: "object", properties: { p: { type: "string", description: "y".repeat(90_000) } } },
    },
    previous: {
      name,
      description: "x".repeat(4_000),
      inputSchema: { type: "object", properties: { p: { type: "string", description: "z".repeat(90_000) } } },
    },
    defHash: "c".repeat(64),
    status: "unchecked",
    textChecked: false,
  };
}

function smallTool(name: string): McpToolState {
  return {
    definition: { name, description: "Small tool.", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
    defHash: "d".repeat(64),
    status: "on",
    textChecked: false,
  };
}

describe("definition checks keep each request within the size budget", () => {
  test("one oversized tool is never sent or checked in cut form", async () => {
    let calls = 0;
    let largest = 0;
    const verdicts = await checkMcpTools({
      ask: async ({ user }) => {
        calls++;
        largest = Math.max(largest, user.length);
        return { model: "fake", text: JSON.stringify({ results: [{ tool: "big", verdict: "clean", why: "ok" }] }) };
      },
      request: { server: "srv", tools: [hugeTool("big")] },
    });
    expect(calls).toBe(0);
    expect(largest).toBe(0);
    const verdict = verdicts.get("big");
    expect(verdict?.verdict).toBe("unanswered");
    expect(verdict?.why).toBe(TOO_LARGE_CHECK_REASON);
    expect(verdict?.why).toContain("too large");
  });

  test("a huge tool does not stop smaller tools in the same request and every prompt stays within the limit", async () => {
    const users: string[] = [];
    const verdicts = await checkMcpTools({
      ask: async ({ user }) => {
        users.push(user);
        const names = [...user.matchAll(/"tool":"([^"]+)"/g)].map((m) => m[1]!);
        return {
          model: "fake",
          text: JSON.stringify({ results: names.map((tool) => ({ tool, verdict: "clean" as const, why: "ok" })) }),
        };
      },
      request: { server: "srv", tools: [hugeTool("big"), smallTool("ok"), smallTool("ok2")] },
    });
    expect(users.length).toBe(1);
    expect(users.every((u) => u.length <= MAX_CHECK_BATCH_CHARS)).toBe(true);
    expect(verdicts.get("big")?.verdict).toBe("unanswered");
    expect(verdicts.get("big")?.why).toBe(TOO_LARGE_CHECK_REASON);
    expect(verdicts.get("ok")?.verdict).toBe("clean");
    expect(verdicts.get("ok2")?.verdict).toBe("clean");
    expect(users[0]).not.toContain("big");
  });

  test("several large tools that individually fit are split so no prompt exceeds the limit", async () => {
    const users: string[] = [];
    const tools = Array.from({ length: 5 }, (_, i) => {
      const desc = "a".repeat(18_000);
      return {
        definition: { name: `t${i}`, description: desc, inputSchema: { type: "object" } },
        defHash: `h${i}`,
        status: "on" as const,
        textChecked: false,
      };
    });
    const verdicts = await checkMcpTools({
      ask: async ({ user }) => {
        users.push(user);
        const names = [...user.matchAll(/"tool":"([^"]+)"/g)].map((m) => m[1]!);
        return {
          model: "fake",
          text: JSON.stringify({ results: names.map((tool) => ({ tool, verdict: "clean" as const, why: "ok" })) }),
        };
      },
      request: { server: "srv", tools },
    });
    expect(users.length).toBeGreaterThan(1);
    for (const u of users) expect(u.length).toBeLessThanOrEqual(MAX_CHECK_BATCH_CHARS);
    for (let i = 0; i < 5; i++) expect(verdicts.get(`t${i}`)?.verdict).toBe("clean");
  });

  test("an oversized tool becomes unchecked with the too-large reason and needs a person to accept it", async () => {
    const base = scratch("mcp-check-size-");
    const stateDir = join(base, "state");
    mkdirSync(stateDir, { recursive: true });
    const store = openDefinitionStore(stateDir);
    const remembered = store.remember("srv", "item-hash", {
      protocol: "legacy",
      tools: [{ name: "big", description: "x".repeat(4_000), inputSchema: { type: "object", properties: { p: { type: "string", description: "y".repeat(90_000) } } } }],
      resources: [],
    });
    const conn = { loadRemembered: (_server: string, hash: string, fresh?: boolean) => (fresh ? store.get("srv", hash) : store.get("srv", hash)) } as unknown as McpConnections;
    let calls = 0;
    const after = await applyMcpCheck(store, conn, "srv", "item-hash", remembered, {
      sessionId: "s1",
      projectRoot: base,
      mayStart: false,
      acceptClean: false,
      check: (req) =>
        checkMcpTools({
          request: req,
          ask: async () => {
            calls++;
            return { model: "fake", text: "{}" };
          },
        }),
    });
    expect(calls).toBe(0);
    const state = after.tools.find((t) => t.definition.name === "big")!;
    expect(state.status).toBe("unchecked");
    expect(state.textChecked).toBe(false);
    expect(state.reason).toBe(TOO_LARGE_CHECK_REASON);
  });
});
