import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-remembered-refresh-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("remembered definitions follow the file on disk", () => {
  test("a status accepted in another terminal shows up without a fresh search", async () => {
    const root = mkdtempSync(join(base, "t-"));
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    mkdirSync(stateDir);
    mkdirSync(projectRoot);
    const script = join(projectRoot, "server.mjs");
    writeFileSync(script, "// server\n");
    const item = outsideItem(
      "mcp-server",
      "gh",
      { command: "node", args: ["./server.mjs"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot },
    );
    const approvals = new OutsideApprovals(stateDir);
    const seen = inspectItem(item, { projectRoot });
    approvals.approve(item, seen, person);
    const store = openDefinitionStore(stateDir);
    store.remember("gh", seen.hash, {
      protocol: "legacy",
      tools: [{ name: "x", description: "X", inputSchema: { type: "object" } }],
      resources: [],
    });
    const defHash = store.get("gh", seen.hash)!.tools[0]!.defHash;
    store.setStatus("gh", seen.hash, "x", defHash, "off", "flagged earlier");

    const launcher = new OutsideLauncher({ stateDir, approvals });
    const mcp = createMcpSet({
      config: { servers: [{ item }], showInFull: [], errors: [] },
      stateDir,
      projectRoot,
      approvals,
      launcher,
      store,
      allowed: openAllowedTools(stateDir),
    });
    try {
      expect(mcp.toolState("gh__x")?.state.status).toBe("off");

      const otherTerminal = openDefinitionStore(stateDir);
      expect(otherTerminal.setStatus("gh", seen.hash, "x", defHash, "on")).toBe(true);

      expect(mcp.toolState("gh__x")?.state.status).toBe("on");
    } finally {
      await mcp.close();
      await launcher.close();
    }
  });
});
