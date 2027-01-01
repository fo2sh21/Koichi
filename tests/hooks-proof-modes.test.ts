import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { findExternalEdits } from "../src/core/store/external-edits.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { waitSessionNotifies } from "../src/daemon/sessions/hook-turns.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Scope } from "../src/protocol/common.ts";
import { hookOutsideItemsForProject } from "../src/runtime/hooks-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { scripted } from "./scripted-provider.ts";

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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-proof-m-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const scriptsDir = join(base, "scripts");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });
  trustFolder(stateDir, projectRoot);
  return { base, stateDir, projectRoot, scriptsDir };
}

interface HookDef {
  job: string;
  scriptBody: string;
  on?: string[];
  timeoutSeconds?: number;
}

function writeUserHooks(
  dirs: { stateDir: string; projectRoot: string; scriptsDir: string },
  defs: Record<string, HookDef>,
): void {
  const hooks: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(defs)) {
    const scriptPath = join(dirs.scriptsDir, `${name}.js`);
    writeFileSync(scriptPath, def.scriptBody, "utf8");
    hooks[name] = {
      job: def.job,
      command: process.execPath,
      args: [scriptPath],
      ...(def.on ? { on: def.on } : {}),
      ...(def.timeoutSeconds !== undefined ? { timeoutSeconds: def.timeoutSeconds } : {}),
    };
  }
  const cfgPath = userConfigPathForState(dirs.stateDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ hooks }, null, 2), "utf8");
}

function approveAll(dirs: { stateDir: string; projectRoot: string }) {
  const cfg = readHookConfig({ projectRoot: dirs.projectRoot, stateDir: dirs.stateDir });
  if (!cfg) throw new Error("expected hook config");
  const approvals = new OutsideApprovals(dirs.stateDir);
  for (const hook of cfg.hooks) {
    approvals.approve(hook.item, inspectItem(hook.item, { projectRoot: dirs.projectRoot }), humanAdmin);
  }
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

describe("hook proof: janitor changes and plan mode", () => {
  test("an edit janitor change asks for a read, is not a user edit, and rewind restores", async () => {
    const dirs = makeDirs();
    writeUserHooks(dirs, {
      upper: {
        job: "janitor",
        on: ["edit"],
        scriptBody: `const fs = require("node:fs");
const path = require("node:path");
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (part) => { text += part; });
process.stdin.on("end", () => {
  const event = JSON.parse(text);
  for (const file of event.files) {
    const full = path.join(event.project, file);
    if (!fs.existsSync(full)) continue;
    fs.writeFileSync(full, fs.readFileSync(full, "utf8").toUpperCase(), "utf8");
  }
});`,
      },
    });
    approveAll(dirs);
    const db = openLog(":memory:");
    const provider = scripted([
      { proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hello\n" } }] },
      { proposals: [{ tool: "edit_file", args: { path: "a.txt", old_string: "HELLO", new_string: "BYE" } }] },
      { finalAnswer: "first done", stopReason: "completed" },
      { finalAnswer: "second done", stopReason: "completed" },
    ]);
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir: dirs.stateDir,
      db,
      pollMs: 10,
      providerFactory: () => provider,
      outsideItems: (root) => hookOutsideItemsForProject(dirs.stateDir, root),
    });
    const client = await connectLocal({ stateDir: dirs.stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: dirs.projectRoot,
        mode: "build",
      });
      const sid = session.sessionId;
      await client.request("prompt", { sessionId: sid, text: "first" });
      await waitFor(() => {
        const rec = daemon.sessions.get(sid);
        return rec && rec.turn === null && rec.runIds.length === 1;
      });
      await waitSessionNotifies(daemon.sessions.get(sid)!);
      const target = join(dirs.projectRoot, "a.txt");
      expect(readFileSync(target, "utf8")).toBe("HELLO\n");
      const firstRunId = daemon.sessions.get(sid)!.runIds[0]!;
      const events = readRun(db, firstRunId);
      expect(events.some((e) => e.kind === "hook.changed")).toBe(true);
      const denied = events.filter((e) => e.kind === "tool.denied" && JSON.parse(e.payload).tool === "edit_file");
      expect(denied).toHaveLength(1);
      expect(String(JSON.parse(denied[0]!.payload).reason)).toContain("read a.txt before writing it");

      await client.request("prompt", { sessionId: sid, text: "second" });
      await waitFor(() => {
        const rec = daemon.sessions.get(sid);
        return rec && rec.turn === null && rec.runIds.length === 2;
      });
      await waitSessionNotifies(daemon.sessions.get(sid)!);
      const nowSnap = snapshotWorkspace({ rootReal: dirs.projectRoot, stateDir: dirs.stateDir });
      const external = findExternalEdits(db, {
        runIds: daemon.sessions.get(sid)!.runIds,
        projectRoot: dirs.projectRoot,
        stateDir: dirs.stateDir,
        nowTree: nowSnap.treeRef,
        registry: defaultRegistry(),
      });
      expect(external.paths).toEqual([]);

      const preRun = db
        .query("SELECT id FROM checkpoints WHERE run_id = ? ORDER BY id ASC LIMIT 1")
        .get(firstRunId) as { id: number } | null;
      expect(preRun).not.toBeNull();
      const rewound = await client.request<{ sessionId: string }>("rewind.apply", {
        sessionId: sid,
        checkpointId: String(preRun!.id),
        mode: "both",
      });
      expect(rewound.sessionId).toBe(sid);
      expect(existsSync(target)).toBe(false);
    } finally {
      await client.close();
      await daemon.close();
      db.close();
    }
  });

  test("plan mode runs notify and bodyguard hooks and never runs a janitor", async () => {
    const dirs = makeDirs();
    const logFile = join(dirs.base, "hooks.log");
    const logAppend = (label: string) =>
      `const fs = require("node:fs");
let text = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (part) => { text += part; });
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(logFile)}, ${JSON.stringify(label)} + "\\n");
});`;
    writeUserHooks(dirs, {
      "plan-guard": {
        job: "bodyguard",
        scriptBody: `${logAppend("guard").replace(
          "});",
          '  console.log(JSON.stringify({ decision: "allow" }));\n});',
        )}`,
      },
      "plan-note": { job: "notify", on: ["settled"], scriptBody: logAppend("notify") },
      "plan-janitor-edit": { job: "janitor", on: ["edit"], scriptBody: logAppend("edit") },
      "plan-janitor-settled": { job: "janitor", on: ["settled"], scriptBody: logAppend("settled-janitor") },
    });
    approveAll(dirs);
    writeFileSync(join(dirs.projectRoot, "a.txt"), "hello\n", "utf8");
    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir: dirs.stateDir,
      db,
      pollMs: 10,
      providerFactory: () =>
        scripted([
          { proposals: [{ tool: "read_file", args: { path: "a.txt" } }] },
          { finalAnswer: "planned", stopReason: "completed" },
        ]),
      outsideItems: (root) => hookOutsideItemsForProject(dirs.stateDir, root),
    });
    const client = await connectLocal({ stateDir: dirs.stateDir }, INFO);
    try {
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: dirs.projectRoot,
        mode: "plan",
      });
      await client.request("prompt", { sessionId: session.sessionId, text: "plan it" });
      await waitFor(() => {
        const rec = daemon.sessions.get(session.sessionId);
        return rec && rec.turn === null && rec.runIds.length === 1;
      });
      await waitSessionNotifies(daemon.sessions.get(session.sessionId)!);
      const lines = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean) : [];
      expect(lines).toEqual(["guard", "notify"]);
    } finally {
      await client.close();
      await daemon.close();
      db.close();
    }
  });
});
