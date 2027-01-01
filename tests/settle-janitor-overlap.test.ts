import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { stubTurn, type StubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { hookOutsideItemsForProject } from "../src/runtime/hooks-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const INFO = { name: "test", version: "0", kind: "human" } as const;
const humanAdmin = {
  clientId: "h1",
  name: "owner",
  kind: "human" as const,
  scopes: ["admin", "approve"] as Scope[],
  projects: [] as string[],
};
const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-settle-ov-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const otherRoot = join(base, "other");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(otherRoot, { recursive: true });
  trustFolder(stateDir, projectRoot);
  trustFolder(stateDir, otherRoot);
  return { base, stateDir, projectRoot, otherRoot };
}

function writeAndApproveJanitor(
  stateDir: string,
  projectRoot: string,
  started: string,
  release: string,
  gate: string,
  finished: string,
) {
  const cfgPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  const scriptPath = join(stateDir, "settle-hold.mjs");
  writeFileSync(
    scriptPath,
    `
import { existsSync, writeFileSync } from "node:fs";
let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
  if (!existsSync(${JSON.stringify(gate)})) {
    writeFileSync(${JSON.stringify(started)}, "1", "utf8");
    const deadline = Date.now() + 8000;
    while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    writeFileSync(${JSON.stringify(finished)}, "1", "utf8");
  }
});`,
    "utf8",
  );
  writeFileSync(
    cfgPath,
    JSON.stringify({
      hooks: {
        "settle-hold": {
          job: "janitor",
          on: ["settled"],
          command: process.execPath,
          args: [scriptPath],
          timeoutSeconds: 10,
        },
      },
    }),
    "utf8",
  );
  const approvals = new OutsideApprovals(stateDir);
  const cfg = readHookConfig({ projectRoot, stateDir })!;
  for (const h of cfg.hooks) approvals.approve(h.item, inspectItem(h.item, { projectRoot }), humanAdmin);
}

function scriptProvider(steps: Array<(req: CompiledRequest, signal: AbortSignal) => StubTurn | Promise<StubTurn>>): Provider {
  let i = 0;
  return {
    id: "stub",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      const step = steps[i++];
      const events = step ? await step(req, signal) : stubTurn({ text: "done" });
      for (const e of events) {
        if (signal.aborted) {
          yield { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 };
          return;
        }
        yield e;
      }
    },
  };
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = fn();
    if (val) return val;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("waiting for overlapping settle janitors", () => {
  test("prompt on the same folder waits for another session's settle janitor", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const started = join(stateDir, "j-started");
    const release = join(stateDir, "j-release");
    const gate = join(stateDir, "j-gate");
    const finished = join(stateDir, "j-finished");
    writeAndApproveJanitor(stateDir, projectRoot, started, release, gate, finished);

    const db = openLog(join(stateDir, "harness.db"));
    const provider = scriptProvider([
      () => stubTurn({ text: "A done" }),
      () => stubTurn({ text: "B done" }),
    ]);

    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });

    try {
      const client = await connectLocal({ stateDir }, INFO);
      try {
        const { session: sessA } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot,
          mode: "build",
        });
        const { session: sessB } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot,
          mode: "build",
        });
        await client.request("prompt", { sessionId: sessA.sessionId, text: "turn A" });
        await waitFor(() => existsSync(started));

        const promptPromise = client.request("prompt", { sessionId: sessB.sessionId, text: "turn B" });
        await new Promise((r) => setTimeout(r, 150));
        expect(existsSync(finished)).toBe(false);

        writeFileSync(gate, "1", "utf8");
        writeFileSync(release, "go", "utf8");
        await promptPromise;
        expect(existsSync(finished)).toBe(true);

        await waitFor(() => db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'session.turn_ended'").all(sessB.sessionId).length >= 1);
        const bWarn = db
          .query("SELECT payload FROM events WHERE run_id = ? AND kind IN ('loop.warn', 'run.paused', 'run.failed')")
          .all(`${sessB.sessionId}-t1`) as { payload: string }[];
        expect(bWarn.some((w) => w.payload.includes("awaiting-lease"))).toBe(false);
        const bStatus = db.query("SELECT status FROM runs WHERE id = ?").get(`${sessB.sessionId}-t1`) as { status: string } | null;
        expect(bStatus?.status).toBe("succeeded");
      } finally {
        writeFileSync(gate, "1", "utf8");
        writeFileSync(release, "go", "utf8");
        client.close();
      }
    } finally {
      await daemon.close();
      db.close();
    }
  });

  test("files.write on a subdirectory waits while an unrelated folder does not", async () => {
    const { stateDir, projectRoot, otherRoot } = makeDirs();
    const subDir = join(projectRoot, "sub");
    mkdirSync(subDir, { recursive: true });
    trustFolder(stateDir, subDir);

    const started = join(stateDir, "sub-started");
    const release = join(stateDir, "sub-release");
    const gate = join(stateDir, "sub-gate");
    const finished = join(stateDir, "sub-finished");
    writeAndApproveJanitor(stateDir, projectRoot, started, release, gate, finished);

    const db = openLog(join(stateDir, "harness.db"));
    const provider = scriptProvider([() => stubTurn({ text: "done" })]);

    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });

    try {
      const client = await connectLocal({ stateDir }, INFO);
      try {
        const { session: sessParent } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot,
          mode: "build",
        });
        const { session: sessSub } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot: subDir,
          mode: "build",
        });
        const { session: sessOther } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot: otherRoot,
          mode: "build",
        });

        await client.request("prompt", { sessionId: sessParent.sessionId, text: "parent turn" });
        await waitFor(() => existsSync(started));

        await client.request("files.write", {
          sessionId: sessOther.sessionId,
          path: "free.txt",
          content: "no wait\n",
        });
        expect(existsSync(finished)).toBe(false);

        const subWrite = client.request("files.write", {
          sessionId: sessSub.sessionId,
          path: "child.txt",
          content: "from sub\n",
        });
        await new Promise((r) => setTimeout(r, 150));
        expect(existsSync(finished)).toBe(false);

        writeFileSync(gate, "1", "utf8");
        writeFileSync(release, "go", "utf8");
        await subWrite;
        expect(existsSync(finished)).toBe(true);
        expect(existsSync(join(subDir, "child.txt"))).toBe(true);
        await client.request("hooks.waitNotify", { sessionId: sessSub.sessionId, timeoutMs: 3000 });
        await client.request("hooks.waitNotify", { sessionId: sessOther.sessionId, timeoutMs: 3000 });
      } finally {
        writeFileSync(gate, "1", "utf8");
        writeFileSync(release, "go", "utf8");
        client.close();
      }
    } finally {
      await daemon.close();
      db.close();
    }
  });

  test("files.write on a symlink to the project waits for the parent's settle janitor", async () => {
    const { base, stateDir, projectRoot } = makeDirs();
    const linkDir = join(base, "project-link");
    symlinkSync(projectRoot, linkDir, process.platform === "win32" ? "junction" : "dir");
    trustFolder(stateDir, linkDir);

    const started = join(stateDir, "lnk-started");
    const release = join(stateDir, "lnk-release");
    const gate = join(stateDir, "lnk-gate");
    const finished = join(stateDir, "lnk-finished");
    writeAndApproveJanitor(stateDir, projectRoot, started, release, gate, finished);

    const db = openLog(join(stateDir, "harness.db"));
    const provider = scriptProvider([() => stubTurn({ text: "done" })]);

    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      providerFactory: () => provider,
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });

    try {
      const client = await connectLocal({ stateDir }, INFO);
      try {
        const { session: sessParent } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot,
          mode: "build",
        });
        const { session: sessLink } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot: linkDir,
          mode: "build",
        });

        await client.request("prompt", { sessionId: sessParent.sessionId, text: "parent turn" });
        await waitFor(() => existsSync(started));

        const linkWrite = client.request("files.write", {
          sessionId: sessLink.sessionId,
          path: "linked.txt",
          content: "from link\n",
        });
        await new Promise((r) => setTimeout(r, 150));
        expect(existsSync(finished)).toBe(false);

        writeFileSync(gate, "1", "utf8");
        writeFileSync(release, "go", "utf8");
        await linkWrite;
        expect(existsSync(finished)).toBe(true);
        expect(existsSync(join(projectRoot, "linked.txt"))).toBe(true);
        await client.request("hooks.waitNotify", { sessionId: sessLink.sessionId, timeoutMs: 3000 });
      } finally {
        writeFileSync(gate, "1", "utf8");
        writeFileSync(release, "go", "utf8");
        client.close();
      }
    } finally {
      await daemon.close();
      db.close();
    }
  });
});
