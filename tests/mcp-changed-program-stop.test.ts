import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { createMcpConnections } from "../src/mcp/connections.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-changed-program-")));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

async function gone(pid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(25);
  return !isPidAlive(pid);
}

describe("changed program file stops warm servers", () => {
  test("stops the process at once in every session that uses the server", async () => {
    const root = mkdtempSync(join(base, "t-"));
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    mkdirSync(stateDir);
    mkdirSync(projectRoot);
    const serverFile = join(projectRoot, "server.mjs");
    copyFileSync(FIXTURE, serverFile);

    const item = outsideItem(
      "mcp-server",
      "alpha",
      { command: "node", args: ["./server.mjs"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot },
    );
    const approvals = new OutsideApprovals(stateDir);
    approvals.approve(item, inspectItem(item, { projectRoot }), person);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const conn = createMcpConnections({
      projectRoot,
      approvals,
      launcher,
      store: openDefinitionStore(stateDir),
    });
    const entry = { item };
    const callPid = async (sessionId: string): Promise<number> => {
      const { client } = await conn.ensureClient(entry, { sessionId, projectRoot, mayStart: true, acceptClean: false });
      const res = await client.call("echo", { text: "hi" });
      const match = /"pid":(\d+)/.exec(res.text);
      expect(match).not.toBeNull();
      return Number(match![1]);
    };

    try {
      const pid1 = await callPid("s1");
      const pid2 = await callPid("s2");
      expect(pid1).not.toBe(pid2);
      expect(isPidAlive(pid1)).toBe(true);
      expect(isPidAlive(pid2)).toBe(true);

      appendFileSync(serverFile, "\n// changed on disk\n");
      expect(conn.refreshApproval(entry)).toBeNull();
      const started = Date.now();
      expect(await gone(pid1, 1_500)).toBe(true);
      expect(await gone(pid2, 1_500)).toBe(true);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      await conn.close();
      await launcher.close();
    }
  }, 15_000);
});
