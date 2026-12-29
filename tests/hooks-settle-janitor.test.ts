import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../src/core/lease.ts";
import { findExternalEdits } from "../src/core/store/external-edits.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { hasActiveSettleJanitor, waitSessionNotifies, waitSessionSettling } from "../src/daemon/sessions/hook-turns.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Scope } from "../src/protocol/common.ts";
import { stubTurn, type StubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { openEngineHooksForProject, closeHooks, hookOutsideItemsForProject } from "../src/runtime/hooks-home.ts";
import { settleAndNotifyTurnDone } from "../src/daemon/sessions/hook-turns.ts";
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

function makeDirs(trusted = true) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-settle-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  if (trusted) trustFolder(stateDir, projectRoot);
  return { base, stateDir, projectRoot };
}

function writeAndApproveHooks(
  stateDir: string,
  projectRoot: string,
  defs: Record<string, { job: string; scriptBody: string; on?: string[]; timeoutSeconds?: number }>,
) {
  const cfgPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  const hooks: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(defs)) {
    const scriptPath = join(stateDir, `${name}.mjs`);
    writeFileSync(scriptPath, def.scriptBody, "utf8");
    hooks[name] = {
      job: def.job,
      command: process.execPath,
      args: [scriptPath],
      ...(def.on ? { on: def.on } : {}),
      ...(def.timeoutSeconds !== undefined ? { timeoutSeconds: def.timeoutSeconds } : {}),
    };
  }
  writeFileSync(cfgPath, JSON.stringify({ hooks }, null, 2), "utf8");
  const approvals = new OutsideApprovals(stateDir);
  const cfg = readHookConfig({ projectRoot, stateDir })!;
  for (const h of cfg.hooks) {
    approvals.approve(h.item, inspectItem(h.item, { projectRoot }), humanAdmin);
  }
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

describe("settle janitor hooks", () => {
  test("runs before settled notify, queues next prompt until finished, and does not report changes as user edits", async () => {
    const { stateDir, projectRoot } = makeDirs(true);
    const target = join(projectRoot, "a.txt");
    const created = join(projectRoot, "gen.txt");
    writeFileSync(target, "original\n", "utf8");
    const orderFile = join(stateDir, "order.log");
    const startedFile = join(stateDir, "janitor-started.txt");
    const releaseFile = join(stateDir, "janitor-release.txt");

    writeAndApproveHooks(stateDir, projectRoot, {
      "settle-fmt": {
        job: "janitor",
        on: ["settled"],
        timeoutSeconds: 10,
        scriptBody: `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(startedFile)}, "1");
const deadline = Date.now() + 8000;
while (!existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
}
writeFileSync(${JSON.stringify(target)}, "formatted\\n");
writeFileSync(${JSON.stringify(created)}, "generated\\n");
appendFileSync(${JSON.stringify(orderFile)}, "janitor\\n");
`,
      },
      "note-settled": {
        job: "notify",
        on: ["settled"],
        scriptBody: `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(orderFile)}, "settled\\n");
`,
      },
    });

    const providerEvents: string[] = [];
    const provider = scriptProvider([
      () => {
        providerEvents.push("turn1");
        return stubTurn({ text: "done1" });
      },
      () => {
        providerEvents.push("turn2");
        return stubTurn({ text: "done2" });
      },
    ]);

    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () => provider,
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });
    const client = await connectLocal({ stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
      });
      const sid = session.sessionId;
      await client.request("prompt", { sessionId: sid, text: "first" });
      await waitFor(() => existsSync(startedFile));
      expect(hasActiveSettleJanitor(daemon.sessions.get(sid)!)).toBe(true);

      // Start second prompt while the settle janitor is still blocked on releaseFile.
      const secondPrompt = client.request("prompt", { sessionId: sid, text: "second" });
      await new Promise((r) => setTimeout(r, 150));
      expect(providerEvents).toEqual(["turn1"]);

      writeFileSync(releaseFile, "go", "utf8");
      await secondPrompt;
      await waitFor(() => daemon.sessions.get(sid)?.turn === null && daemon.sessions.get(sid)!.runIds.length === 2);
      const rec = daemon.sessions.get(sid)!;
      await waitSessionSettling(rec);
      await waitSessionNotifies(rec);

      const order = readFileSync(orderFile, "utf8").trim().split(/\r?\n/);
      expect(order[0]).toBe("janitor");
      expect(order[1]).toBe("settled");

      const firstRunId = rec.runIds[0]!;
      const nowSnap = snapshotWorkspace({ rootReal: projectRoot, stateDir, watched: true });
      const external = findExternalEdits(db, {
        runIds: [firstRunId],
        projectRoot,
        stateDir,
        nowTree: nowSnap.treeRef,
        registry: defaultCatalog().base,
      });
      expect(external.paths).toEqual([]);

      // Rewind to before turn 1 restores a.txt and removes gen.txt created by the settle janitor.
      const preRun = db
        .query("SELECT id FROM checkpoints WHERE run_id = ? ORDER BY id ASC LIMIT 1")
        .get(firstRunId) as { id: number };
      const rolled = await rollbackToCheckpoint(db, firstRunId, preRun.id, {
        registry: defaultCatalog().base,
        projectRoot,
        stateDir,
      });
      expect(rolled.ok).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("original\n");
      expect(existsSync(created)).toBe(false);
    } finally {
      await client.close();
      await daemon.close();
      db.close();
    }
  });

  test("never runs settle janitor in plan mode, untrusted folder, or after failure", async () => {
    for (const scenario of ["plan", "untrusted", "failed"] as const) {
      const { stateDir, projectRoot } = makeDirs(scenario !== "untrusted");
      const marker = join(stateDir, "ran.txt");
      writeAndApproveHooks(stateDir, projectRoot, {
        "settle-x": {
          job: "janitor",
          on: ["settled"],
          scriptBody: `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1");`,
        },
      });
      const provider: Provider =
        scenario === "failed"
          ? {
              id: "stub",
              capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
              async *send() {
                yield { type: "error", kind: "auth", message: "boom", fallbackEligible: false, attempts: 1 };
              },
            }
          : scriptProvider([() => stubTurn({ text: "ok" })]);
      const db = openLog(":memory:");
      const daemon = await startDaemon({
        catalog: defaultCatalog(),
        stateDir,
        db,
        pollMs: 10,
        providerFactory: () => provider,
        outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
      });
      const client = await connectLocal({ stateDir }, INFO);
      try {
        const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot,
          mode: scenario === "plan" ? "plan" : "build",
        });
        const sid = session.sessionId;
        await client.request("prompt", { sessionId: sid, text: "go" });
        await waitFor(() => daemon.sessions.get(sid)?.turn === null && daemon.sessions.get(sid)!.runIds.length === 1);
        await waitSessionNotifies(daemon.sessions.get(sid)!);
        expect(existsSync(marker), scenario).toBe(false);
      } finally {
        await client.close();
        await daemon.close();
        db.close();
      }
    }
  });

  test("busy workspace lease skips settle janitor with a warning and still fires settled", async () => {
    const { stateDir, projectRoot } = makeDirs(true);
    const marker = join(stateDir, "ran.txt");
    const settledFile = join(stateDir, "settled.txt");
    writeAndApproveHooks(stateDir, projectRoot, {
      "settle-x": {
        job: "janitor",
        on: ["settled"],
        scriptBody: `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1");`,
      },
      "note-s": {
        job: "notify",
        on: ["settled"],
        scriptBody: `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(settledFile)}, "1");`,
      },
    });
    const db = openLog(":memory:");
    startRun(db, "other-run");
    startRun(db, "done-run");
    const heldLease = acquireWorkspaceLease(db, "other-run", [projectRoot], { stateDir });
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () => scriptProvider([() => stubTurn({ text: "ok" })]),
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });
    const client = await connectLocal({ stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
      });
      const sid = session.sessionId;
      const rec = daemon.sessions.get(sid)!;
      const hooks = openEngineHooksForProject({ stateDir, projectRoot });
      try {
        settleAndNotifyTurnDone(
          { db, sessions: daemon.sessions, fanout: null as never, stateDir, catalog: defaultCatalog() },
          rec,
          hooks,
          "done-run",
          "succeeded",
          { mode: "build" },
        );
        await waitSessionSettling(rec);
        await waitSessionNotifies(rec);
        expect(existsSync(marker)).toBe(false);
        expect(existsSync(settledFile)).toBe(true);
        const warns = readRun(db, sid).filter((e) => e.kind === "loop.warn");
        expect(warns.some((e) => e.payload.includes("busy"))).toBe(true);
        // After a synchronous busy-lease skip, a prompt must be accepted at once (no spinning wait).
        const promptRes = await client.request<{ disposition: string }>("prompt", { sessionId: sid, text: "after busy" });
        expect(promptRes.disposition).toBe("started");
        await waitFor(() => daemon.sessions.get(sid)?.turn === null && daemon.sessions.get(sid)!.runIds.length === 1);
      } finally {
        await closeHooks(hooks);
      }
    } finally {
      releaseWorkspaceLease(db, "other-run", heldLease);
      await client.close();
      await daemon.close();
      db.close();
    }
  });

  test("plan turn switched to build mid-turn never runs settle janitor", async () => {
    const { stateDir, projectRoot } = makeDirs(true);
    const marker = join(stateDir, "ran.txt");
    writeAndApproveHooks(stateDir, projectRoot, {
      "settle-plan": {
        job: "janitor",
        on: ["settled"],
        scriptBody: `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1");`,
      },
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const startedP = new Promise<void>((r) => {
      started = r;
    });
    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () =>
        scriptProvider([
          async () => {
            started();
            await gate;
            return stubTurn({ text: "planned" });
          },
        ]),
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });
    const client = await connectLocal({ stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "plan",
      });
      const sid = session.sessionId;
      await client.request("prompt", { sessionId: sid, text: "plan it" });
      await startedP;
      await client.request("sessions.setMode", { sessionId: sid, mode: "build" });
      release();
      await waitFor(() => daemon.sessions.get(sid)?.turn === null && daemon.sessions.get(sid)!.runIds.length === 1);
      await waitSessionSettling(daemon.sessions.get(sid)!);
      await waitSessionNotifies(daemon.sessions.get(sid)!);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await client.close();
      await daemon.close();
      db.close();
    }
  });
});
