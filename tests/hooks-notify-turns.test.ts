import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { openLog } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { waitSessionNotifies } from "../src/daemon/sessions/hook-turns.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Scope } from "../src/protocol/common.ts";
import { stubTurn, type StubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { hookOutsideItemsForProject } from "../src/runtime/hooks-home.ts";
import { runExec } from "../src/runtime/exec/exec.ts";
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-notify-turns-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  trustFolder(stateDir, projectRoot);
  return { base, stateDir, projectRoot };
}

function writeNotifyHook(stateDir: string, projectRoot: string, opts: {
  name: string;
  scriptBody: string;
  on?: string[];
  timeoutSeconds?: number;
  approve?: boolean;
}) {
  const scriptPath = join(stateDir, `${opts.name}.mjs`);
  writeFileSync(scriptPath, opts.scriptBody, "utf8");
  const cfgPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  const existing = existsSync(cfgPath) ? (JSON.parse(readFileSync(cfgPath, "utf8")) as { hooks?: Record<string, unknown> }) : {};
  const hooks = existing.hooks ?? {};
  hooks[opts.name] = {
    job: "notify",
    command: process.execPath,
    args: [scriptPath],
    ...(opts.on ? { on: opts.on } : {}),
    ...(opts.timeoutSeconds !== undefined ? { timeoutSeconds: opts.timeoutSeconds } : {}),
  };
  writeFileSync(cfgPath, JSON.stringify({ hooks }, null, 2), "utf8");
  if (opts.approve !== false) {
    const approvals = new OutsideApprovals(stateDir);
    const cfg = readHookConfig({ projectRoot, stateDir })!;
    const def = cfg.hooks.find((h) => h.item.name === opts.name)!;
    approvals.approve(def.item, inspectItem(def.item, { projectRoot }), humanAdmin);
  }
}

function readLogLines(logFile: string): Record<string, unknown>[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = fn();
    if (val) return val;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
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

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("notify hooks around turns", () => {
  test("two queued follow-ups fire settled only once", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const logFile = join(stateDir, "events.jsonl");
    writeNotifyHook(stateDir, projectRoot, {
      name: "note",
      on: ["settled", "failed", "question"],
      scriptBody: `import { appendFileSync, readFileSync } from "node:fs";\nconst input = readFileSync(0, "utf8");\nappendFileSync(${JSON.stringify(logFile)}, input.trim() + "\\n");\n`,
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>((r) => {
      firstStarted = r;
    });
    const provider = scriptProvider([
      async () => {
        firstStarted();
        await firstGate;
        return stubTurn({ text: "first" });
      },
      () => stubTurn({ text: "second" }),
      () => stubTurn({ text: "third" }),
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
      await client.request("prompt", { sessionId: sid, text: "turn 1" });
      await firstStartedP;
      await client.request("turn.steer", { sessionId: sid, text: "follow up 1" });
      await client.request("turn.steer", { sessionId: sid, text: "follow up 2" });
      releaseFirst();

      await waitFor(() => {
        const rec = daemon.sessions.get(sid);
        return rec && rec.turn === null && rec.steerQueue.length === 0 && rec.runIds.length === 2;
      }, 10_000);
      await waitSessionNotifies(daemon.sessions.get(sid)!);
      const events = readLogLines(logFile);
      expect(events.filter((e) => e["event"] === "settled")).toHaveLength(1);
      expect(events.filter((e) => e["event"] === "failed")).toHaveLength(0);
    } finally {
      await client.close();
      await daemon.close();
      db.close();
    }
  });

  test("failed fires once when the last run fails, and interrupt fires nothing", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const logFile = join(stateDir, "events.jsonl");
    writeNotifyHook(stateDir, projectRoot, {
      name: "note",
      on: ["settled", "failed"],
      scriptBody: `import { appendFileSync, readFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(logFile)}, readFileSync(0, "utf8").trim() + "\\n");\n`,
    });
    let interruptStarted!: () => void;
    const interruptStartedP = new Promise<void>((r) => {
      interruptStarted = r;
    });
    let step = 0;
    const provider: Provider = {
      id: "stub",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      async *send(_req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
        const cur = step++;
        if (cur === 0) {
          yield { type: "error", kind: "auth", message: "boom", fallbackEligible: false, attempts: 1 };
          return;
        }
        interruptStarted();
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 };
      },
    };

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
      await client.request("prompt", { sessionId: sid, text: "fail me" });
      await waitFor(() => daemon.sessions.get(sid)?.turn === null && daemon.sessions.get(sid)!.runIds.length === 1);
      await waitSessionNotifies(daemon.sessions.get(sid)!);
      expect(readLogLines(logFile).map((e) => e["event"])).toEqual(["failed"]);

      await client.request("prompt", { sessionId: sid, text: "cancel me" });
      await interruptStartedP;
      await client.request("turn.interrupt", { sessionId: sid });
      await waitFor(() => daemon.sessions.get(sid)?.turn === null && daemon.sessions.get(sid)!.runIds.length === 2);
      await waitSessionNotifies(daemon.sessions.get(sid)!);
      expect(readLogLines(logFile).map((e) => e["event"])).toEqual(["failed"]);
    } finally {
      await client.close();
      await daemon.close();
      db.close();
    }
  });

  test("question fires once with tool name and scrubbed title without file contents", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const logFile = join(stateDir, "events.jsonl");
    writeNotifyHook(stateDir, projectRoot, {
      name: "qnote",
      on: ["question"],
      scriptBody: `import { appendFileSync, readFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(logFile)}, readFileSync(0, "utf8").trim() + "\\n");\n`,
    });
    const secretContent = ["NEVER", "LEAK", "THIS", "BODY"].join("-");
    const provider = scriptProvider([
      () => stubTurn({ calls: [{ id: "c1", name: "write_file", args: { path: ".koichi/policy.json", content: secretContent } }] }),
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
      await client.request("prompt", { sessionId: sid, text: "write note" });
      await waitFor(() => {
        const rec = daemon.sessions.get(sid);
        return rec && (rec.turn?.phase === "waiting" || (rec.turn === null && rec.runIds.length === 1));
      }, 10_000);
      expect(daemon.sessions.get(sid)?.turn?.phase).toBe("waiting");
      await waitSessionNotifies(daemon.sessions.get(sid)!);
      const events = readLogLines(logFile);
      expect(events).toHaveLength(1);
      expect(events[0]!["event"]).toBe("question");
      expect(String(events[0]!["title"])).toContain("policy.json");
      expect(String(events[0]!["title"])).not.toContain(secretContent);
    } finally {
      await client.close();
      await daemon.close();
      db.close();
    }
  });

  test("exec waits for a slow notify but not past its limit", async () => {
    const { stateDir, projectRoot } = makeDirs();
    const slowDone = join(stateDir, "slow-done.txt");
    writeNotifyHook(stateDir, projectRoot, {
      name: "slow-ok",
      on: ["settled"],
      timeoutSeconds: 5,
      scriptBody: `import { writeFileSync } from "node:fs";\nsetTimeout(() => { writeFileSync(${JSON.stringify(slowDone)}, "ok"); process.exit(0); }, 450);\n`,
    });
    const provider = scriptProvider([() => stubTurn({ text: "hi" })]);

    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () => provider,
      outsideItems: (root) => hookOutsideItemsForProject(stateDir, root),
    });
    try {
      const code = await runExec(["--state-dir", stateDir, "--project-root", projectRoot, "say hi"], {
        stdout: () => {},
        stderr: () => {},
      });
      expect(code).toBe(0);
      expect(existsSync(slowDone)).toBe(true);
    } finally {
      await daemon.close();
      db.close();
    }

    const { stateDir: state2, projectRoot: proj2 } = makeDirs();
    writeNotifyHook(state2, proj2, {
      name: "too-slow",
      on: ["settled"],
      timeoutSeconds: 1,
      scriptBody: `setInterval(() => {}, 1000);\n`,
    });
    const db2 = openLog(":memory:");
    const daemon2 = await startDaemon({
      catalog: defaultCatalog(),
      stateDir: state2,
      db: db2,
      pollMs: 10,
      providerFactory: () => scriptProvider([() => stubTurn({ text: "hi" })]),
      outsideItems: (root) => hookOutsideItemsForProject(state2, root),
    });
    try {
      const start = Date.now();
      const code = await runExec(["--state-dir", state2, "--project-root", proj2, "say hi"], {
        stdout: () => {},
        stderr: () => {},
      });
      expect(code).toBe(0);
      expect(Date.now() - start).toBeLessThan(6_000);
    } finally {
      await daemon2.close();
      db2.close();
    }
  });
});
