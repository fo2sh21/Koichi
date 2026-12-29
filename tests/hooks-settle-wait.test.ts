import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { hasActiveSettleJanitor, settleAndNotifyTurnDone, waitSessionSettling } from "../src/daemon/sessions/hook-turns.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import type { SessionRecord } from "../src/daemon/sessions/store.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Scope } from "../src/protocol/common.ts";
import { closeHooks, openEngineHooksForProject } from "../src/runtime/hooks-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const humanAdmin = {
  clientId: "h1",
  name: "owner",
  kind: "human" as const,
  scopes: ["admin"] as Scope[],
  projects: [] as string[],
};

const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-settle-wait-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  trustFolder(stateDir, projectRoot);
  return { stateDir, projectRoot };
}

function approveJanitors(stateDir: string, projectRoot: string, defs: Record<string, { scriptBody: string }>) {
  const cfgPath = userConfigPathForState(stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  const hooks: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(defs)) {
    const scriptPath = join(stateDir, `${name}.mjs`);
    writeFileSync(scriptPath, def.scriptBody, "utf8");
    hooks[name] = {
      job: "janitor",
      command: process.execPath,
      args: [scriptPath],
      on: ["settled"],
      timeoutSeconds: 1,
    };
  }
  writeFileSync(cfgPath, JSON.stringify({ hooks }, null, 2), "utf8");
  const approvals = new OutsideApprovals(stateDir);
  const cfg = readHookConfig({ projectRoot, stateDir })!;
  for (const h of cfg.hooks) approvals.approve(h.item, inspectItem(h.item, { projectRoot }), humanAdmin);
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

test("waitSessionSettling without a timeout waits for every janitor and snapshot work past the old cap", async () => {
  const { stateDir, projectRoot } = makeDirs();
  const doneA = join(stateDir, "done-a.txt");
  const doneB = join(stateDir, "done-b.txt");
  const script = (done: string) => `
import { writeFileSync } from "node:fs";
const deadline = Date.now() + 300;
while (Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
writeFileSync(${JSON.stringify(done)}, "done");
`;
  approveJanitors(stateDir, projectRoot, {
    "settle-a": { scriptBody: script(doneA) },
    "settle-b": { scriptBody: script(doneB) },
  });
  const db = openLog(":memory:");
  startRun(db, "done-run");
  const rec = { sessionId: "session-1", projectRoot } as unknown as SessionRecord;
  const deps = { db, stateDir, catalog: defaultCatalog() } as unknown as SessionDeps;
  const hooks = openEngineHooksForProject({ stateDir, projectRoot });
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) =>
    realSetTimeout(handler, typeof timeout === "number" && timeout >= 3_000 ? 100 : timeout, ...args)) as typeof setTimeout;
  try {
    settleAndNotifyTurnDone(deps, rec, hooks, "done-run", "succeeded", { mode: "build" });
    await waitSessionSettling(rec);
    expect(readFileSync(doneA, "utf8")).toBe("done");
    expect(readFileSync(doneB, "utf8")).toBe("done");
    expect(hasActiveSettleJanitor(rec)).toBe(false);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    await closeHooks(hooks);
    db.close();
  }
});
