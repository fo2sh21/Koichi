import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { localConfigPath, projectConfigPath } from "../src/config/operator.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { askGuards } from "../src/hooks/bodyguard.ts";
import { HookSet } from "../src/hooks/set.ts";
import { OutsideApprovals, outsideApprovalsPath, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { closeHooks, openEngineHooksForProject } from "../src/runtime/hooks-home.ts";
import { heldSession } from "./daemon-held-fixture.ts";

const PERSON: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const temps: string[] = [];
const launchers: OutsideLauncher[] = [];
const sessions: { close(): Promise<void> }[] = [];

function setupEnv(prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(root);
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const scriptsDir = join(root, "scripts");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });
  const guardScript = join(scriptsDir, "deny.js");
  writeFileSync(guardScript, `console.log(JSON.stringify({ decision: "refuse", reason: "blocked" }));\n`, "utf8");
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  launchers.push(launcher);
  return { root, stateDir, projectRoot, scriptsDir, guardScript, approvals, launcher };
}

function approveAll(stateDir: string, projectRoot: string, approvals: OutsideApprovals): void {
  const cfg = readHookConfig({ stateDir, projectRoot });
  if (!cfg) throw new Error("expected hook config");
  for (const h of cfg.hooks) {
    approvals.approve(h.item, inspectItem(h.item, { projectRoot }), PERSON);
  }
}

function openSet(stateDir: string, projectRoot: string, launcher: OutsideLauncher, approvals: OutsideApprovals): HookSet {
  const set = HookSet.open({ stateDir, projectRoot, launcher, approvals, trustedFolder: true });
  if (!set) throw new Error("expected HookSet");
  return set;
}

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.close();
  for (const l of launchers.splice(0)) await l.close().catch(() => undefined);
  for (const d of temps.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("unusable hook config keeps approved bodyguards", () => {
  test("readHookConfig records unusable layers for invalid JSON, bad shape, unreadable file, and rejected path", () => {
    const { root, stateDir, projectRoot } = setupEnv("hooks-unusable-types-");
    const userPath = userConfigPathForState(stateDir);
    const projPath = projectConfigPath(projectRoot);
    mkdirSync(dirname(userPath), { recursive: true });

    writeFileSync(projPath, "{ broken", "utf8");
    const c1 = readHookConfig({ stateDir, projectRoot })!;
    expect(c1.unusable).toEqual([{ layer: "project", path: projPath, reason: "invalid JSON" }]);

    writeFileSync(projPath, "[]", "utf8");
    const c2 = readHookConfig({ stateDir, projectRoot })!;
    expect(c2.unusable).toEqual([{ layer: "project", path: projPath, reason: "must be a JSON object" }]);

    writeFileSync(projPath, JSON.stringify({ hooks: "nope" }), "utf8");
    const c3 = readHookConfig({ stateDir, projectRoot })!;
    expect(c3.unusable).toEqual([{ layer: "project", path: projPath, reason: "hooks must be an object" }]);

    rmSync(projPath);
    mkdirSync(projPath);
    const c4 = readHookConfig({ stateDir, projectRoot })!;
    expect(c4.unusable.length).toBe(1);
    expect(c4.unusable[0]!.layer).toBe("project");
    expect(c4.unusable[0]!.path).toBe(projPath);
    rmSync(projPath, { recursive: true, force: true });

    const outside = join(root, "outside");
    mkdirSync(join(outside, ".koichi"), { recursive: true });
    writeFileSync(join(outside, ".koichi", "config.json"), JSON.stringify({ hooks: {} }), "utf8");
    rmSync(join(projectRoot, ".koichi"), { recursive: true, force: true });
    symlinkSync(join(outside, ".koichi"), join(projectRoot, ".koichi"), process.platform === "win32" ? "junction" : "dir");
    const c5 = readHookConfig({ stateDir, projectRoot })!;
    expect(c5.unusable.length).toBeGreaterThanOrEqual(1);
    expect(c5.unusable.some((u) => u.layer === "project" && u.path === projPath)).toBe(true);
  });

  test("corrupting user, local, or project config blocks on a new run and recovers when repaired", async () => {
    const cases: { name: string; ownerPath: (stateDir: string, projectRoot: string) => string; layer: "user" | "local" | "project" }[] = [
      { name: "user", ownerPath: (s) => userConfigPathForState(s), layer: "user" },
      { name: "local", ownerPath: (_, p) => localConfigPath(p), layer: "local" },
      { name: "project", ownerPath: (_, p) => projectConfigPath(p), layer: "project" },
    ];
    for (const c of cases) {
      const { stateDir, projectRoot, guardScript, approvals, launcher } = setupEnv(`hooks-unusable-${c.name}-`);
      const cfgPath = c.ownerPath(stateDir, projectRoot);
      mkdirSync(dirname(cfgPath), { recursive: true });
      const valid = JSON.stringify({
        hooks: {
          "my-guard": { job: "bodyguard", command: "bun", args: [guardScript] },
        },
      });
      writeFileSync(cfgPath, valid, "utf8");
      approveAll(stateDir, projectRoot, approvals);

      writeFileSync(cfgPath, `{ "hooks": { "my-guard": `, "utf8");
      const set = openSet(stateDir, projectRoot, launcher, approvals);
      const uses = set.look("bodyguard", { tool: "read_file" });
      expect(uses).toHaveLength(1);
      expect(uses[0]!.state).toBe("changed");
      if (uses[0]!.state === "changed") {
        expect(uses[0]!.name).toBe("my-guard");
        expect(uses[0]!.hook).toBeNull();
        expect(uses[0]!.why).toContain(cfgPath);
        expect(uses[0]!.why).toContain("repair");
      }

      const db = openLog(join(stateDir, "harness.db"));
      try {
        writeFileSync(join(projectRoot, "note.txt"), "hello", "utf8");
        const hooks = openEngineHooksForProject({ stateDir, projectRoot });
        try {
          const out = await runGraph(
            db,
            `run-broken-${c.name}`,
            buildDirectGraph({ id: "d1", tool: "read_file", args: { path: "note.txt" } }),
            { mode: "build", projectRoot, stateDir, hooks },
          );
          const events = readRun(db, `run-broken-${c.name}`);
          const denied = events.filter((e) => e.kind === "tool.denied").map((e) => JSON.parse(e.payload) as Record<string, unknown>);
          expect(denied).toHaveLength(1);
          expect(denied[0]!["refusedBy"]).toBe("hook");
          expect(denied[0]!["hook"]).toBe("my-guard");
          expect(denied[0]!["hookKind"]).toBe("changed");
          expect(events.some((e) => e.kind === "tool.result")).toBe(false);
        } finally {
          await closeHooks(hooks);
        }
      } finally {
        db.close();
      }

      writeFileSync(cfgPath, `\uFEFF${valid}`, "utf8");
      const repaired = openSet(stateDir, projectRoot, launcher, approvals);
      expect(repaired.look("bodyguard", { tool: "read_file" })[0]!.state).toBe("approved");
    }
  });

  test("old record without owner counts for both, usable layer of same owner skips, and no-record project is unblocked", async () => {
    const { stateDir, projectRoot, guardScript, approvals, launcher } = setupEnv("hooks-unusable-edges-");
    const projPath = projectConfigPath(projectRoot);
    const localPath = localConfigPath(projectRoot);
    const userPath = userConfigPathForState(stateDir);
    mkdirSync(dirname(userPath), { recursive: true });

    writeFileSync(projPath, "{ bad json", "utf8");
    const noRecordSet = openSet(stateDir, projectRoot, launcher, approvals);
    expect(noRecordSet.look("bodyguard", { tool: "read_file" })).toEqual([]);
    const db = openLog(join(stateDir, "harness.db"));
    try {
      writeFileSync(join(projectRoot, "ok.txt"), "safe", "utf8");
      const hooks = openEngineHooksForProject({ stateDir, projectRoot });
      try {
        const out = await runGraph(
          db,
          "run-no-record",
          buildDirectGraph({ id: "d1", tool: "read_file", args: { path: "ok.txt" } }),
          { mode: "build", projectRoot, stateDir, hooks },
        );
        expect(out.status).toBe("succeeded");
        expect(readRun(db, "run-no-record").some((e) => e.kind === "tool.denied")).toBe(false);
      } finally {
        await closeHooks(hooks);
      }
    } finally {
      db.close();
    }

    writeFileSync(
      projPath,
      JSON.stringify({ hooks: { "proj-ok": { job: "bodyguard", command: "bun", args: [guardScript] } } }),
      "utf8",
    );
    approveAll(stateDir, projectRoot, approvals);
    writeFileSync(localPath, "{ bad local", "utf8");
    const localBroken = openSet(stateDir, projectRoot, launcher, approvals);
    const uses = localBroken.look("bodyguard", { tool: "read_file" });
    expect(uses).toHaveLength(1);
    expect(uses[0]!.state).toBe("approved");

    rmSync(localPath);
    const path = outsideApprovalsPath(stateDir);
    const store = JSON.parse(readFileSync(path, "utf8")) as { version: 1; approvals: Record<string, unknown>[] };
    delete store.approvals[0]!["owner"];
    writeFileSync(path, JSON.stringify(store, null, 2), "utf8");

    writeFileSync(projPath, JSON.stringify({ hooks: {} }), "utf8");
    expect(HookSet.open({ stateDir, projectRoot, launcher, approvals, trustedFolder: true })).toBeNull();
    rmSync(projPath);
    expect(HookSet.open({ stateDir, projectRoot, launcher, approvals, trustedFolder: true })).toBeNull();

    writeFileSync(userPath, "{ bad user", "utf8");
    const ownerlessUser = openSet(stateDir, projectRoot, launcher, approvals);
    expect(ownerlessUser.look("bodyguard", { tool: "read_file" })[0]!.state).toBe("changed");
    rmSync(userPath);

    writeFileSync(projPath, "{ bad project", "utf8");
    const ownerlessProj = openSet(stateDir, projectRoot, launcher, approvals);
    expect(ownerlessProj.look("bodyguard", { tool: "read_file" })[0]!.state).toBe("changed");
  });

  test("unusable config with a damaged approvals file refuses tool calls for user and project layers", async () => {
    for (const layer of ["user", "project"] as const) {
      const { stateDir, projectRoot, guardScript, approvals, launcher } = setupEnv(`hooks-unusable-damaged-${layer}-`);
      const cfgPath = layer === "user" ? userConfigPathForState(stateDir) : projectConfigPath(projectRoot);
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(
        cfgPath,
        JSON.stringify({ hooks: { "my-guard": { job: "bodyguard", command: "bun", args: [guardScript] } } }),
        "utf8",
      );
      approveAll(stateDir, projectRoot, approvals);

      writeFileSync(cfgPath, "{ broken", "utf8");
      writeFileSync(outsideApprovalsPath(stateDir), "{ broken approvals", "utf8");

      const set = openSet(stateDir, projectRoot, launcher, approvals);
      const uses = set.look("bodyguard", { tool: "read_file" });
      expect(uses).toHaveLength(1);
      expect(uses[0]!.state).toBe("changed");
      if (uses[0]!.state === "changed") {
        expect(uses[0]!.why).toContain(cfgPath);
        expect(uses[0]!.why).toContain(outsideApprovalsPath(stateDir));
        expect(uses[0]!.why).toContain("invalid JSON");
      }
      const verdict = await askGuards(
        set,
        launcher,
        { sessionId: "s1", projectRoot, mode: "build", tool: "read_file", args: { path: "note.txt" } },
        { stateDir },
      );
      expect(verdict.allow).toBe(false);
      if (!verdict.allow) expect(verdict.kind).toBe("changed");
    }
  });

  test("a damaged approvals file with no unusable layer and no hooks lets calls through", async () => {
    const { stateDir, projectRoot, guardScript, approvals, launcher } = setupEnv("hooks-unusable-damaged-clean-");
    writeFileSync(outsideApprovalsPath(stateDir), "{ broken approvals", "utf8");
    expect(HookSet.open({ stateDir, projectRoot, launcher, approvals, trustedFolder: true })).toBeNull();

    const db = openLog(join(stateDir, "harness.db"));
    try {
      writeFileSync(join(projectRoot, "ok.txt"), "safe", "utf8");
      const hooks = openEngineHooksForProject({ stateDir, projectRoot });
      expect(hooks).toBeUndefined();
      const out = await runGraph(
        db,
        "run-damaged-no-hooks",
        buildDirectGraph({ id: "d1", tool: "read_file", args: { path: "ok.txt" } }),
        { mode: "build", projectRoot, stateDir, ...(hooks ? { hooks } : {}) },
      );
      expect(out.status).toBe("succeeded");
      expect(readRun(db, "run-damaged-no-hooks").some((e) => e.kind === "tool.denied")).toBe(false);
    } finally {
      db.close();
    }

    const onDisk = new OutsideApprovals(stateDir);
    const launcher2 = new OutsideLauncher({ stateDir, approvals: onDisk });
    launchers.push(launcher2);
    const userPath = userConfigPathForState(stateDir);
    mkdirSync(dirname(userPath), { recursive: true });
    writeFileSync(userPath, JSON.stringify({ hooks: { ping: { job: "notify", command: process.execPath, args: [guardScript] } } }), "utf8");
    const set = openSet(stateDir, projectRoot, launcher2, onDisk);
    expect(set.look("bodyguard", { tool: "read_file" })).toEqual([]);
    const verdict = await askGuards(
      set,
      launcher2,
      { sessionId: "s1", projectRoot, mode: "build", tool: "read_file", args: { path: "ok.txt" } },
      { stateDir },
    );
    expect(verdict.allow).toBe(true);
  });

  test("daemon turn blocks when approved project bodyguard config is corrupt", async () => {
    const s = await heldSession([[{ name: "read_file", args: { path: "secret.txt" } }]], { mode: "auto" });
    sessions.push(s);
    const guardScript = join(s.base, "guard.js");
    writeFileSync(guardScript, `console.log(JSON.stringify({ decision: "allow" }));\n`, "utf8");
    writeFileSync(join(s.root, "secret.txt"), "top secret", "utf8");
    const projPath = projectConfigPath(s.root);
    mkdirSync(dirname(projPath), { recursive: true });
    writeFileSync(
      projPath,
      JSON.stringify({ hooks: { "daemon-guard": { job: "bodyguard", command: "bun", args: [guardScript] } } }),
      "utf8",
    );
    const approvals = new OutsideApprovals(s.stateDir);
    approveAll(s.stateDir, s.root, approvals);

    writeFileSync(projPath, "{ corrupt json", "utf8");
    await s.turn("read secret.txt");
    const denied = s.events("tool.denied");
    expect(denied.length).toBeGreaterThanOrEqual(1);
    expect(denied[0]!["refusedBy"]).toBe("hook");
    expect(denied[0]!["hook"]).toBe("daemon-guard");
    expect(denied[0]!["hookKind"]).toBe("changed");
  });
});
