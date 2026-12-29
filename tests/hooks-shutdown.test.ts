import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { openLog } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Scope } from "../src/protocol/common.ts";
import { stubTurn } from "../src/providers/stub.ts";
import { closeHooks, hookOutsideItemsForProject, openEngineHooksForProject, runWithHooksCleanup } from "../src/runtime/hooks-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const INFO = { name: "test", version: "0", kind: "human" } as const;
const humanAdmin = {
  clientId: "h1",
  name: "owner",
  kind: "human" as const,
  scopes: ["admin"] as Scope[],
  projects: [] as string[],
};

const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-shutdown-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  trustFolder(stateDir, projectRoot);
  return { stateDir, projectRoot };
}

function writeHangingHook(stateDir: string, projectRoot: string, name: string, job: "notify" | "janitor", pidFile: string, on: string[]) {
  const script = join(stateDir, `${name}.mjs`);
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
    "utf8",
  );
  const cfgPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify({
      hooks: {
        [name]: { job, command: process.execPath, args: [script], on, timeoutSeconds: 60 },
      },
    }),
    "utf8",
  );
  const approvals = new OutsideApprovals(stateDir);
  const def = readHookConfig({ projectRoot, stateDir })!.hooks.find((h) => h.item.name === name)!;
  approvals.approve(def.item, inspectItem(def.item, { projectRoot }), humanAdmin);
  return def.item;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitFor(fn: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("closing daemon or session stops running hooks", () => {
  test("daemon.close stops a running settle janitor and leaves no process behind", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const pidFile = join(stateDir, "janitor.pid");
    writeHangingHook(stateDir, projectRoot, "hang-j", "janitor", pidFile, ["settled"]);
    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () => ({
        id: "stub",
        capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
        async *send() {
          for (const e of stubTurn({ text: "done" })) yield e;
        },
      }),
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });
    const client = await connectLocal({ stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
      });
      await client.request("prompt", { sessionId: session.sessionId, text: "go" });
      await waitFor(() => existsSync(pidFile));
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      await daemon.close();
      await waitFor(() => !pidAlive(pid), 4_000);
      expect(pidAlive(pid)).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      db.close();
    }
  });

  test("sessions.delete stops a running settle janitor and leaves no process behind", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const pidFile = join(stateDir, "del-janitor.pid");
    writeHangingHook(stateDir, projectRoot, "hang-del", "janitor", pidFile, ["settled"]);
    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () => ({
        id: "stub",
        capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
        async *send() {
          for (const e of stubTurn({ text: "done" })) yield e;
        },
      }),
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });
    const client = await connectLocal({ stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
      });
      await client.request("prompt", { sessionId: session.sessionId, text: "go" });
      await waitFor(() => existsSync(pidFile));
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await client.request("sessions.delete", { sessionId: session.sessionId });
      await waitFor(() => !pidAlive(pid), 4_000);
      expect(pidAlive(pid)).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      db.close();
    }
  });

  test("runWithHooksCleanup stops owned hook processes on completion", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const pidFile = join(stateDir, "cli-hook.pid");
    const item = writeHangingHook(stateDir, projectRoot, "hang-cli", "notify", pidFile, ["settled"]);
    const hooks = openEngineHooksForProject({ stateDir, projectRoot })!;
    let pid = 0;
    try {
      await runWithHooksCleanup(hooks, async () => {
        const running = hooks.launcher.run(item, { sessionId: "cli-1", projectRoot, limitMs: 60_000, input: "{}" });
        await waitFor(() => existsSync(pidFile));
        pid = Number(readFileSync(pidFile, "utf8").trim());
        void running.catch(() => undefined);
      });
      await waitFor(() => !pidAlive(pid), 4_000);
      expect(pidAlive(pid)).toBe(false);
    } finally {
      await closeHooks(hooks);
    }
  });
});
