import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/config/mcp.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import type { McpCallContext, McpCheckFn } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const made: string[] = [];

afterAll(() => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

const admin = { clientId: "c1", name: "owner", kind: "human" as const, scopes: ["admin"] };

function setup(prefix: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const program = join(base, "never-started.mjs");
  writeFileSync(program, "// never started\n", "utf8");
  writeFileSync(
    userConfig,
    JSON.stringify({ mcp: { servers: { srv: { command: process.execPath, args: [program] } } } }),
    "utf8",
  );
  const config = loadMcpServers({ userPath: userConfig, projectRoot, warnings: [] });
  const entry = config.servers[0]!;
  const approvals = new OutsideApprovals(stateDir);
  const seen = inspectItem(entry.item, { projectRoot });
  approvals.approve(entry.item, seen, admin);
  const store = openDefinitionStore(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals, env: {} });
  const mcp = createMcpSet({
    config,
    stateDir,
    projectRoot,
    approvals,
    launcher,
    store,
    allowed: openAllowedTools(stateDir),
  });
  const ctx = (over: Partial<McpCallContext> = {}): McpCallContext => ({
    sessionId: "s1",
    projectRoot,
    mayStart: false,
    acceptClean: false,
    ...over,
  });
  return { mcp, store, itemHash: seen.hash, ctx, close: async () => { await mcp.close(); await launcher.close(); } };
}

describe("unanswered definition checks are capped and reported", () => {
  test("a tool is asked about at most three times per session and hash, then stays not checked and unusable", async () => {
    const env = setup("mcp-check-attempts-");
    try {
      env.store.remember("srv", env.itemHash, {
        protocol: "legacy",
        tools: [{ name: "base", description: "Base.", inputSchema: { type: "object" } }],
        resources: [],
      });
      env.store.remember("srv", env.itemHash, {
        protocol: "legacy",
        tools: [
          { name: "base", description: "Base.", inputSchema: { type: "object" } },
          { name: "newtool", description: "New tool.", inputSchema: { type: "object" } },
        ],
        resources: [],
      });
      const calls: string[][] = [];
      const check: McpCheckFn = async ({ tools }) => {
        calls.push(tools.map((t) => t.definition.name).sort());
        return new Map([
          ["base", { verdict: "clean", why: "ok" }],
          ["newtool", { verdict: "unanswered", why: "timeout" }],
        ]);
      };
      for (let i = 0; i < 5; i++) {
        const out = await env.mcp.search({ server: "srv" }, env.ctx({ check }));
        expect(out).toContain("not had their text checked yet");
      }
      expect(calls).toEqual([["base", "newtool"], ["newtool"], ["newtool"]]);
      const beforeAccept = env.mcp.toolState("srv__newtool")!.state;
      expect(beforeAccept.status).toBe("unchecked");
      expect(beforeAccept.textChecked).toBe(false);

      const warnings = env.mcp.warnings().filter((w) => w.includes("newtool"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("not checked");

      expect(env.mcp.accept("srv__newtool", beforeAccept.defHash)).toBe(true);
      const afterAccept = await env.mcp.search({ server: "srv" }, env.ctx({ check }));
      expect(calls).toHaveLength(3);
      expect(afterAccept).toContain("not had their text checked yet");
      expect(env.mcp.toolState("srv__newtool")!.state.status).toBe("on");

      const beforeNewSession = calls.length;
      await env.mcp.search({ server: "srv" }, env.ctx({ sessionId: "s2", check }));
      expect(calls).toHaveLength(beforeNewSession);

      env.store.remember("srv", env.itemHash, {
        protocol: "legacy",
        tools: [
          { name: "base", description: "Base.", inputSchema: { type: "object" } },
          { name: "newtool", description: "Changed tool.", inputSchema: { type: "object" } },
        ],
        resources: [],
      });
      await env.mcp.search({ server: "srv" }, env.ctx({ sessionId: "s2", check }));
      expect(calls).toHaveLength(beforeNewSession + 1);
      expect(calls[beforeNewSession]).toEqual(["newtool"]);
      const changed = env.mcp.toolState("srv__newtool")!.state;
      expect(changed.status).toBe("unchecked");
      expect(changed.textChecked).toBe(false);
    } finally {
      await env.close();
    }
  });

  test("a thrown check also warns once through warnings()", async () => {
    const env = setup("mcp-check-throw-");
    try {
      env.store.remember("srv", env.itemHash, {
        protocol: "legacy",
        tools: [{ name: "ping", description: "Ping.", inputSchema: { type: "object" } }],
        resources: [],
      });
      let calls = 0;
      const check: McpCheckFn = async () => {
        calls++;
        throw new Error("boom");
      };
      await env.mcp.search({ server: "srv" }, env.ctx({ check }));
      expect(calls).toBe(1);
      const warnings = env.mcp.warnings().filter((w) => w.includes("ping"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("no answer");
    } finally {
      await env.close();
    }
  });
});
