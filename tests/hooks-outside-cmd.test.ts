import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { projectConfigPath } from "../src/config/operator.ts";
import { openLog } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { createDispatcher } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import type { Scope } from "../src/protocol/common.ts";
import { OutsideListResult } from "../src/protocol/outside.ts";
import { hookOutsideItemsForProject } from "../src/runtime/hooks-home.ts";
import { runOutsideCommand, type OutsideIO } from "../src/runtime/outside-cmd.ts";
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-outside-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { base, stateDir, projectRoot };
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

function makeIo(answer: boolean) {
  const out: string[] = [];
  const err: string[] = [];
  const io: OutsideIO = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    confirm: async () => answer,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("koichi outside list, approve, and remove for hooks", () => {
  test("lists job, state (new, approved, changed, broken) and owner for user and project hooks", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const userScript = join(stateDir, "u.mjs");
    const projScript = join(projectRoot, "p.mjs");
    writeFileSync(userScript, "process.exit(0);\n", "utf8");
    writeFileSync(projScript, "process.exit(0);\n", "utf8");
    writeJson(userConfigPathForState(stateDir), {
      hooks: {
        "user-note": { job: "notify", command: "node", args: [userScript] },
      },
    });
    writeJson(projectConfigPath(projectRoot), {
      hooks: {
        "proj-guard": { job: "bodyguard", command: "node", args: ["p.mjs"] },
        "bad-hook": { job: "notify", command: "node", args: ["p.mjs"], bogus: true },
      },
    });

    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });
    try {
      const list1 = makeIo(false);
      expect((await runOutsideCommand(["list"], { stateDir, projectRoot, io: list1.io })).exitCode).toBe(0);
      const text1 = list1.out();
      expect(text1).toContain("[new]");
      expect(text1).toContain("hook user-note");
      expect(text1).toContain("your own settings");
      expect(text1).toContain("Job: notify");
      expect(text1).toContain("hook proj-guard");
      expect(text1).toContain("this project");
      expect(text1).toContain("Job: bodyguard");
      expect(text1).toContain("[broken]");
      expect(text1).toContain("hook bad-hook");

      const approveUser = makeIo(true);
      expect((await runOutsideCommand(["approve", "hook", "user-note"], { stateDir, projectRoot, io: approveUser.io })).exitCode).toBe(0);
      const approveProj = makeIo(true);
      expect((await runOutsideCommand(["approve", "hook", "proj-guard"], { stateDir, projectRoot, io: approveProj.io })).exitCode).toBe(0);
      const approveBad = makeIo(true);
      expect((await runOutsideCommand(["approve", "hook", "bad-hook"], { stateDir, projectRoot, io: approveBad.io })).exitCode).toBe(3);

      const client = await connectLocal({ stateDir }, INFO);
      try {
        const parsed = OutsideListResult.parse(await client.request("outside.list", { projectRoot }));
        const states = Object.fromEntries(parsed.items.map((i) => [i.name, i.state]));
        expect(states).toEqual({ "user-note": "approved", "proj-guard": "approved", "bad-hook": "broken" });

        writeFileSync(projScript, "console.log(JSON.stringify({decision:'allow'}));\n", "utf8");
        const changed = OutsideListResult.parse(await client.request("outside.list", { projectRoot }));
        const changedStates = Object.fromEntries(changed.items.map((i) => [i.name, i.state]));
        expect(changedStates["proj-guard"]).toBe("changed");
      } finally {
        await client.close();
      }

      const rmUser = makeIo(false);
      expect((await runOutsideCommand(["remove", "hook", "user-note"], { stateDir, projectRoot, io: rmUser.io })).exitCode).toBe(0);
      expect(rmUser.out()).toContain("removed the approval of hook user-note");
    } finally {
      await daemon.close();
      db.close();
    }
  });

  test("removing a hook approval via outside.remove stops a running hook at once", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const pidFile = join(stateDir, "running.pid");
    const slowScript = join(stateDir, "slow.mjs");
    writeFileSync(
      slowScript,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
      "utf8",
    );
    writeJson(userConfigPathForState(stateDir), {
      hooks: {
        "slow-note": { job: "notify", command: process.execPath, args: [slowScript], timeoutSeconds: 30 },
      },
    });
    const db = openLog(":memory:");
    const sessions = new SessionStore(db);
    const fanout = new Fanout({ db, sessions, pollMs: 10 });
    const dispatcher = createDispatcher({
      sessions,
      fanout,
      daemonVersion: "0",
      capabilities: [],
      db,
      stateDir,
      catalog: defaultCatalog(),
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 60_000 });
    try {
      const [item] = hookOutsideItemsForProject(stateDir, projectRoot);
      const seen = inspectItem(item!, { projectRoot });
      approvals.approve(item!, seen, humanAdmin);

      // Start the hook via the launcher listening to approvals.remove in the same process.
      const runPromise = launcher.run(item!, {
        sessionId: "s1",
        projectRoot,
        limitMs: 30_000,
        input: "{}",
      });
      const deadline = Date.now() + 5_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(existsSync(pidFile)).toBe(true);

      const started = Date.now();
      approvals.remove("hook", "slow-note");
      const err = await runPromise.then(() => null, (e) => e as Error);
      expect(err).not.toBeNull();
      expect(err!.message).toContain("approval was removed");
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      await launcher.close();
      await dispatcher.close();
      fanout.close();
      db.close();
    }
  });
});
