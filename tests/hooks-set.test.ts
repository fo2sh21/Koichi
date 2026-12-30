import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { HOOK_JOBS, type HookJob } from "../src/hooks/types.ts";
import { approvalWasBodyguard, HookSet, type HookUse } from "../src/hooks/set.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };
let base: string;
const launchers: OutsideLauncher[] = [];
let count = 0;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hooks-set-")));
});
afterEach(async () => {
  for (const launcher of launchers.splice(0)) await launcher.close();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

interface Workspace {
  readonly root: string;
  readonly projectRoot: string;
  readonly stateDir: string;
  readonly userPath: string;
  readonly autoScript: string;
  readonly approvals: OutsideApprovals;
  readonly launcher: OutsideLauncher;
}

function makeWorkspace(): Workspace {
  const root = join(base, `t-${++count}`);
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const autoScript = join(root, "auto.js");
  writeFileSync(autoScript, "export function decide(event) { return true; }\n");
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  launchers.push(launcher);
  return { root, projectRoot, stateDir, userPath: join(root, "config.json"), autoScript, approvals, launcher };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), "utf8");
}

function hookRaw(ws: Workspace, job: HookJob, extra: Record<string, unknown> = {}): Record<string, unknown> {
  if (job === "auto-approve") return { job, script: ws.autoScript, ...extra };
  return { job, command: "node", ...extra };
}

function writeUser(ws: Workspace, hooks: Record<string, unknown>, extra: Record<string, unknown> = {}): void {
  writeJson(ws.userPath, { ...extra, hooks });
}

function writeProject(ws: Workspace, hooks: Record<string, unknown>, projectRoot = ws.projectRoot): void {
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  writeJson(join(projectRoot, ".koichi", "config.json"), { hooks });
}

function open(ws: Workspace, trustedFolder = true): HookSet {
  const set = HookSet.open({
    projectRoot: ws.projectRoot,
    stateDir: ws.stateDir,
    launcher: ws.launcher,
    approvals: ws.approvals,
    trustedFolder,
  });
  if (!set) throw new Error("expected a HookSet");
  return set;
}

function approveCurrent(ws: Workspace, name: string, projectRoot = ws.projectRoot): void {
  const cfg = readHookConfig({ projectRoot, stateDir: ws.stateDir });
  const hook = cfg?.hooks.find((entry) => entry.item.name === name);
  if (!hook) throw new Error(`no hook ${name}`);
  ws.approvals.approve(hook.item, inspectItem(hook.item, { projectRoot }), person);
}

describe("HookSet states", () => {
  test("each job goes new, approved, changed", () => {
    for (const job of HOOK_JOBS) {
      const ws = makeWorkspace();
      writeUser(ws, { h: hookRaw(ws, job) });
      const set = open(ws);
      expect(set.warnings).toEqual([]);
      const fresh = set.look(job);
      expect(fresh).toHaveLength(1);
      expect(fresh[0]!.state).toBe("new");
      approveCurrent(ws, "h");
      const approved = set.look(job);
      expect(approved).toHaveLength(1);
      expect(approved[0]!.state).toBe("approved");
      if (approved[0]!.state === "approved") {
        expect(approved[0]!.hash).toBe(approved[0]!.seen.hash);
        expect(approved[0]!.hook.job).toBe(job);
      }
      if (job === "auto-approve") writeFileSync(ws.autoScript, "export function decide(event) { return false; }\n");
      else writeUser(ws, { h: hookRaw(ws, job, { timeoutSeconds: 11 }) });
      const changed = set.look(job);
      expect(changed).toHaveLength(1);
      expect(changed[0]!.state).toBe("changed");
      if (changed[0]!.state === "changed") {
        expect(changed[0]!.name).toBe("h");
        expect(changed[0]!.hook?.job).toBe(job);
        expect(changed[0]!.why.length).toBeGreaterThan(0);
      }
    }
  });

  test("open returns null with no hooks and does not read approvals", () => {
    const ws = makeWorkspace();
    writeJson(ws.userPath, { instructions: "hi" });
    let calls = 0;
    const approvals = {
      list() {
        calls++;
        return [];
      },
    } as unknown as OutsideApprovals;
    const set = HookSet.open({
      projectRoot: ws.projectRoot,
      stateDir: ws.stateDir,
      launcher: ws.launcher,
      approvals,
      trustedFolder: true,
    });
    expect(set).toBeNull();
    expect(calls).toBe(0);
    writeFileSync(join(ws.stateDir, "outside-approvals.json"), "{", "utf8");
    expect(
      HookSet.open({ projectRoot: ws.projectRoot, stateDir: ws.stateDir, launcher: ws.launcher, approvals, trustedFolder: true }),
    ).toBeNull();
    expect(calls).toBe(0);
  });

  test("a hook added after opening is new even with an approval record", () => {
    const ws = makeWorkspace();
    writeUser(ws, { base: hookRaw(ws, "notify") });
    const set = open(ws);
    approveCurrent(ws, "base");
    writeUser(ws, { base: hookRaw(ws, "notify"), extra: hookRaw(ws, "bodyguard") });
    approveCurrent(ws, "extra");
    const guards = set.look("bodyguard", { tool: "anything" });
    expect(guards).toHaveLength(1);
    expect(guards[0]!.state).toBe("new");
  });
});

describe("changed guards and broken hooks", () => {
  test("the job of an approved guard changed: it still blocks every tool", () => {
    const ws = makeWorkspace();
    writeUser(ws, { guard: hookRaw(ws, "bodyguard", { tools: ["run_cmd"] }) });
    const set = open(ws);
    approveCurrent(ws, "guard");
    const record = ws.approvals.list()[0]!;
    expect(approvalWasBodyguard(record)).toBe(true);
    expect(set.look("bodyguard", { tool: "run_cmd" })[0]!.state).toBe("approved");
    writeUser(ws, { guard: hookRaw(ws, "notify") });
    for (const tool of ["run_cmd", "write_file"]) {
      const guards = set.look("bodyguard", { tool });
      expect(guards).toHaveLength(1);
      expect(guards[0]!.state).toBe("changed");
      if (guards[0]!.state === "changed") {
        expect(guards[0]!.name).toBe("guard");
        expect(guards[0]!.why).toContain("job");
        expect(guards[0]!.hook?.job).toBe("notify");
      }
    }
    const notify = set.look("notify");
    expect(notify).toHaveLength(1);
    expect(notify[0]!.state).toBe("changed");
  });

  test("a guard broken by a typo key is changed with no hook and matches every tool", () => {
    const ws = makeWorkspace();
    writeUser(ws, { guard: hookRaw(ws, "bodyguard", { tools: ["run_cmd"] }), ping: hookRaw(ws, "notify") });
    const set = open(ws);
    approveCurrent(ws, "guard");
    approveCurrent(ws, "ping");
    writeUser(ws, {
      guard: { job: "bodyguard", command: "node", comand: "typo" },
      ping: { job: "notify", command: "node", extra: true },
    });
    const guards = set.look("bodyguard", { tool: "write_file" });
    expect(guards).toHaveLength(1);
    expect(guards[0]!.state).toBe("changed");
    if (guards[0]!.state === "changed") {
      expect(guards[0]!.name).toBe("guard");
      expect(guards[0]!.hook).toBeNull();
      expect(guards[0]!.why).toContain("broken");
    }
    const pings = set.look("notify");
    expect(pings).toHaveLength(1);
    expect(pings[0]!.state).toBe("changed");
    if (pings[0]!.state === "changed") {
      expect(pings[0]!.name).toBe("ping");
      expect(pings[0]!.hook).toBeNull();
    }
  });

  test("a hook removed after opening is changed, and deleting the config still reports it", () => {
    const ws = makeWorkspace();
    writeUser(ws, { guard: hookRaw(ws, "bodyguard"), ping: hookRaw(ws, "notify") });
    const set = open(ws);
    approveCurrent(ws, "guard");
    approveCurrent(ws, "ping");
    writeUser(ws, { ping: hookRaw(ws, "notify") });
    const guards = set.look("bodyguard", { tool: "write_file" });
    expect(guards).toHaveLength(1);
    expect(guards[0]!.state).toBe("changed");
    if (guards[0]!.state === "changed") {
      expect(guards[0]!.name).toBe("guard");
      expect(guards[0]!.hook).toBeNull();
      expect(guards[0]!.why).toContain("removed");
    }
    expect(set.look("notify")[0]!.state).toBe("approved");
    rmSync(ws.userPath);
    const pings = set.look("notify");
    expect(pings).toHaveLength(1);
    expect(pings[0]!.state).toBe("changed");
    if (pings[0]!.state === "changed") {
      expect(pings[0]!.name).toBe("ping");
      expect(pings[0]!.hook).toBeNull();
    }
  });

  test("a legitimate edit of an unrelated config key changes nothing", () => {
    const ws = makeWorkspace();
    writeUser(ws, { guard: hookRaw(ws, "bodyguard") }, { instructions: "first" });
    const set = open(ws);
    approveCurrent(ws, "guard");
    writeUser(ws, { guard: hookRaw(ws, "bodyguard") }, { instructions: "second", provider: "other" });
    const guards = set.look("bodyguard", { tool: "run_cmd" });
    expect(guards).toHaveLength(1);
    expect(guards[0]!.state).toBe("approved");
  });
});

describe("owners and projects", () => {
  test("a project item with the same name as a user's guard does not inherit its approval", () => {
    const ws = makeWorkspace();
    writeUser(ws, { guard: hookRaw(ws, "bodyguard") });
    writeProject(ws, { guard: hookRaw(ws, "bodyguard") });
    const set = open(ws);
    approveCurrent(ws, "guard");
    const guards = set.look("bodyguard", { tool: "run_cmd" });
    expect(guards).toHaveLength(1);
    expect(guards[0]!.state).toBe("approved");
    if (guards[0]!.state === "approved") expect(guards[0]!.hook.item.layer).toBe("user");

    writeUser(ws, {});
    writeProject(ws, { guard: hookRaw(ws, "bodyguard") });
    const next = open(ws);
    const projectGuard = next.look("bodyguard", { tool: "run_cmd" });
    expect(projectGuard).toHaveLength(1);
    expect(projectGuard[0]!.state).toBe("new");
  });

  test("two projects with the same guard name both count as approved", () => {
    const ws = makeWorkspace();
    const rootA = join(ws.root, "project-a");
    const rootB = join(ws.root, "project-b");
    for (const root of [rootA, rootB]) {
      mkdirSync(join(root, ".koichi"), { recursive: true });
      writeFileSync(join(root, "guard.js"), "process.stdout.write('ok');\n");
      writeJson(join(root, ".koichi", "config.json"), {
        hooks: { guard: { job: "bodyguard", command: "node", args: ["./guard.js"] } },
      });
    }
    const openAt = (projectRoot: string): HookSet =>
      HookSet.open({ projectRoot, stateDir: ws.stateDir, launcher: ws.launcher, approvals: ws.approvals, trustedFolder: true })!;
    const setA = openAt(rootA);
    approveCurrent(ws, "guard", rootA);
    expect(setA.look("bodyguard", { tool: "x" })[0]!.state).toBe("approved");
    const setB = openAt(rootB);
    expect(setB.look("bodyguard", { tool: "x" })[0]!.state).toBe("approved");
    writeFileSync(join(rootB, "guard.js"), "process.stdout.write('changed');\n");
    expect(openAt(rootB).look("bodyguard", { tool: "x" })[0]!.state).toBe("changed");
    approveCurrent(ws, "guard", rootB);
    expect(openAt(rootA).look("bodyguard", { tool: "x" })[0]!.state).toBe("approved");
    expect(openAt(rootB).look("bodyguard", { tool: "x" })[0]!.state).toBe("approved");
  });

  test("janitors return nothing in an untrusted folder", () => {
    const ws = makeWorkspace();
    writeUser(ws, { tidy: hookRaw(ws, "janitor") });
    const untrusted = open(ws, false);
    approveCurrent(ws, "tidy");
    expect(untrusted.look("janitor", { moment: "edit" })).toEqual([]);
    expect(open(ws, true).look("janitor", { moment: "edit" })[0]!.state).toBe("approved");
  });
});

describe("approvals file damage and filters", () => {
  test("a damaged approvals file approves nothing, changes every bodyguard, and warns once", () => {
    const ws = makeWorkspace();
    writeUser(ws, {
      guard: hookRaw(ws, "bodyguard"),
      fresh: hookRaw(ws, "bodyguard"),
      ping: hookRaw(ws, "notify"),
    });
    const set = open(ws);
    approveCurrent(ws, "guard");
    approveCurrent(ws, "ping");
    writeFileSync(join(ws.stateDir, "outside-approvals.json"), "{", "utf8");
    const guards = set.look("bodyguard", { tool: "run_cmd" });
    expect(guards.map((g) => g.state)).toEqual(["changed", "changed"]);
    const pings = set.look("notify");
    expect(pings).toHaveLength(1);
    expect(pings[0]!.state).toBe("new");
    expect(set.warnings).toHaveLength(1);
    expect(set.warnings[0]).toContain("damaged");

    const before = makeWorkspace();
    writeUser(before, { guard: hookRaw(before, "bodyguard") });
    writeFileSync(join(before.stateDir, "outside-approvals.json"), "not json", "utf8");
    const damaged = open(before);
    expect(damaged.warnings).toHaveLength(1);
    expect(damaged.look("bodyguard", { tool: "run_cmd" })[0]!.state).toBe("changed");
    expect(damaged.look("bodyguard", { tool: "run_cmd" })[0]!.state).toBe("changed");
    expect(damaged.warnings).toHaveLength(1);
  });

  test("filters pick matching moments and tools for approved hooks and keep changed ones", () => {
    const ws = makeWorkspace();
    writeUser(ws, {
      ping: hookRaw(ws, "notify", { on: ["failed"] }),
      guard: hookRaw(ws, "bodyguard", { tools: ["run_cmd"] }),
      every: hookRaw(ws, "bodyguard"),
    });
    const set = open(ws);
    for (const name of ["ping", "guard", "every"]) approveCurrent(ws, name);
    const names = (entries: readonly HookUse[]) =>
      entries.map((entry) => (entry.state === "changed" ? entry.name : entry.hook.item.name));
    expect(names(set.look("notify", { moment: "failed" }))).toEqual(["ping"]);
    expect(set.look("notify", { moment: "settled" })).toEqual([]);
    expect(names(set.look("bodyguard", { tool: "run_cmd" }))).toEqual(["guard", "every"]);
    expect(names(set.look("bodyguard", { tool: "read_file" }))).toEqual(["every"]);
  });

  test("an approved exact notify hook works even when another project approved a bodyguard of the same name", () => {
    const ws = makeWorkspace();
    const rootA = join(ws.root, "project-a");
    const rootB = join(ws.root, "project-b");
    mkdirSync(join(rootA, ".koichi"), { recursive: true });
    mkdirSync(join(rootB, ".koichi"), { recursive: true });
    writeFileSync(join(rootA, "guard.js"), "console.log('{\"decision\":\"allow\"}');\n");
    writeFileSync(join(rootB, "notify.js"), "process.exit(0);\n");
    writeJson(join(rootA, ".koichi", "config.json"), {
      hooks: { shared: { job: "bodyguard", command: "node", args: ["./guard.js"] } },
    });
    writeJson(join(rootB, ".koichi", "config.json"), {
      hooks: { shared: { job: "notify", command: "node", args: ["./notify.js"] } },
    });
    approveCurrent(ws, "shared", rootA);
    approveCurrent(ws, "shared", rootB);

    const openAt = (projectRoot: string): HookSet =>
      HookSet.open({ projectRoot, stateDir: ws.stateDir, launcher: ws.launcher, approvals: ws.approvals, trustedFolder: true })!;

    const setB = openAt(rootB);
    expect(setB.look("bodyguard", { tool: "write_file" })).toEqual([]);
    const notifyUses = setB.look("notify");
    expect(notifyUses).toHaveLength(1);
    expect(notifyUses[0]!.state).toBe("approved");

    writeJson(join(rootA, ".koichi", "config.json"), {
      hooks: { shared: { job: "notify", command: "node", args: ["./guard.js"] } },
    });
    const unapprovedSwitch = openAt(rootA).look("bodyguard", { tool: "write_file" });
    expect(unapprovedSwitch).toHaveLength(1);
    expect(unapprovedSwitch[0]!.state).toBe("changed");
  });
});
