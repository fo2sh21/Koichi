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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-steer-blank-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  trustFolder(stateDir, projectRoot);
  return { stateDir, projectRoot };
}

function writeAndApproveHooks(
  stateDir: string,
  projectRoot: string,
  defs: Record<string, { job: string; scriptBody: string; on?: string[] }>,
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
    };
  }
  writeFileSync(cfgPath, JSON.stringify({ hooks }, null, 2), "utf8");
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

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (e) {
    return e;
  }
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("turn.steer with blank text", () => {
  test("ignores blank steer while a turn runs so settled hooks fire, and rejects when idle", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const settledLog = join(stateDir, "settled.log");
    const janitorRan = join(stateDir, "janitor-ran");

    writeAndApproveHooks(stateDir, projectRoot, {
      "n-settled": {
        job: "notify",
        on: ["settled"],
        scriptBody: `
import { appendFileSync } from "node:fs";
let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
  appendFileSync(${JSON.stringify(settledLog)}, s + "\\n", "utf8");
});`,
      },
      "j-settled": {
        job: "janitor",
        on: ["settled"],
        scriptBody: `
import { writeFileSync } from "node:fs";
let s = ""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
  writeFileSync(${JSON.stringify(janitorRan)}, "ran", "utf8");
});`,
      },
    });

    const t1Start = join(stateDir, "t1-start");
    const t1Release = join(stateDir, "t1-release");
    const db = openLog(join(stateDir, "harness.db"));
    const provider = scriptProvider([
      async () => {
        writeFileSync(t1Start, "1", "utf8");
        await waitFor(() => existsSync(t1Release), 5000);
        return stubTurn({ text: "first done" });
      },
      () => stubTurn({ text: "follow-up done" }),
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
        const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
          projectRoot,
          mode: "build",
        });
        const sid = session.sessionId;

        const idleErr = await captureError(() => client.request("turn.steer", { sessionId: sid, text: "   \n\t  " }));
        expect(idleErr).toBeInstanceOf(Error);
        expect((idleErr as Error).message).toContain("steer produced no turn");

        await client.request("prompt", { sessionId: sid, text: "hello" });
        await waitFor(() => existsSync(t1Start));
        await client.request("turn.steer", { sessionId: sid, text: "   \n\t  " });
        writeFileSync(t1Release, "go", "utf8");

        await waitFor(() => db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'session.turn_ended'").all(sid).length >= 1);
        await waitFor(() => existsSync(settledLog) && existsSync(janitorRan));
        await client.request("hooks.waitNotify", { sessionId: sid, timeoutMs: 3000 });

        const notifyLines = readFileSync(settledLog, "utf8").trim().split("\n").filter(Boolean);
        expect(notifyLines.length).toBe(1);
        expect(existsSync(janitorRan)).toBe(true);
        expect(db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'session.turn_ended'").all(sid).length).toBe(1);

        await client.request("turn.steer", { sessionId: sid, text: "follow-up" });
        await waitFor(() => db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'session.turn_ended'").all(sid).length >= 2);
      } finally {
        client.close();
      }
    } finally {
      await daemon.close();
      db.close();
    }
  });
});
