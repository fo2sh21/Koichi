import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { projectConfigPath } from "../src/config/operator.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import type { Scope } from "../src/protocol/common.ts";
import {
  closeHooks,
  hookOutsideItemsForProject,
  openEngineHooksForProject,
  reportHookWarnings,
  warnUnapprovedHooks,
} from "../src/runtime/hooks-home.ts";
import { resolveGraphRunSetup } from "../src/runtime/graph-run.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const humanAdmin = {
  clientId: "h1",
  name: "owner",
  kind: "human" as const,
  scopes: ["admin"] as Scope[],
  projects: [] as string[],
};

const tempDirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-home-")));
  tempDirs.push(base);
  const projectRoot = join(base, "project");
  const stateDir = join(base, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, projectRoot, stateDir };
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("hooks-home", () => {
  test("returns undefined and does not read approvals when no hooks are defined", () => {
    const { projectRoot, stateDir } = makeDirs();
    writeFileSync(join(stateDir, "outside-approvals.json"), "{not-json", "utf8");
    const warnings: string[] = [];
    const hooks = openEngineHooksForProject({
      stateDir,
      projectRoot,
      onWarning: (w) => warnings.push(w),
    });
    expect(hooks).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  test("opens hooks with folder trust and reports config warnings once", async () => {
    const { projectRoot, stateDir } = makeDirs();
    writeFileSync(join(projectRoot, "guard.mjs"), "console.log(JSON.stringify({decision:'allow'}));\n", "utf8");
    writeJson(projectConfigPath(projectRoot), {
      hooks: {
        guard: { job: "bodyguard", command: "node", args: ["guard.mjs"] },
      },
    });
    writeFileSync(join(projectRoot, ".koichi", "config.local.json"), "{bad json", "utf8");
    const seen = new Set<string>();
    const warnings: string[] = [];
    const first = openEngineHooksForProject({
      stateDir,
      projectRoot,
      seenWarnings: seen,
      onWarning: (w) => warnings.push(w),
    });
    expect(first).toBeDefined();
    expect(first!.trustedFolder).toBe(false);
    expect(warnings.length).toBeGreaterThan(0);
    const countAfterFirst = warnings.length;
    reportHookWarnings(first, (w) => warnings.push(w), seen);
    expect(warnings.length).toBe(countAfterFirst);
    await closeHooks(first);

    trustFolder(stateDir, projectRoot);
    const second = openEngineHooksForProject({
      stateDir,
      projectRoot,
      seenWarnings: seen,
      onWarning: (w) => warnings.push(w),
    });
    expect(second).toBeDefined();
    expect(second!.trustedFolder).toBe(true);
    expect(warnings.length).toBe(countAfterFirst);
    await closeHooks(second);
  });

  test("warnUnapprovedHooks warns once per hook and names the approve command", async () => {
    const { projectRoot, stateDir } = makeDirs();
    writeFileSync(join(projectRoot, "n.mjs"), "process.exit(0);\n", "utf8");
    writeJson(projectConfigPath(projectRoot), {
      hooks: {
        ping: { job: "notify", command: "node", args: ["n.mjs"] },
      },
    });
    const hooks = openEngineHooksForProject({ stateDir, projectRoot });
    expect(hooks).toBeDefined();
    const seen = new Set<string>();
    const warnings: string[] = [];
    warnUnapprovedHooks(hooks, "notify", { moment: "settled", seen, onWarning: (w) => warnings.push(w) });
    warnUnapprovedHooks(hooks, "notify", { moment: "settled", seen, onWarning: (w) => warnings.push(w) });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("koichi outside approve hook ping");
    await closeHooks(hooks);
  });

  test("reads hooks fresh on each open", async () => {
    const { projectRoot, stateDir } = makeDirs();
    writeFileSync(join(projectRoot, "n.mjs"), "process.exit(0);\n", "utf8");
    writeJson(projectConfigPath(projectRoot), {
      hooks: {
        one: { job: "notify", command: "node", args: ["n.mjs"] },
      },
    });
    const first = openEngineHooksForProject({ stateDir, projectRoot });
    expect(first!.set.look("notify").map((u) => (u.state === "changed" ? u.name : u.hook.item.name))).toEqual(["one"]);
    await closeHooks(first);

    writeJson(projectConfigPath(projectRoot), {
      hooks: {
        two: { job: "notify", command: "node", args: ["n.mjs"] },
      },
    });
    const second = openEngineHooksForProject({ stateDir, projectRoot });
    expect(second!.set.look("notify").map((u) => (u.state === "changed" ? u.name : u.hook.item.name))).toEqual(["two"]);
    await closeHooks(second);
  });

  test("project config hooks started as node x.mjs and bun x.ts are approvable", () => {
    const { projectRoot, stateDir } = makeDirs();
    writeFileSync(join(projectRoot, "x.mjs"), "process.exit(0);\n", "utf8");
    writeFileSync(join(projectRoot, "x.ts"), "process.exit(0);\n", "utf8");
    writeJson(projectConfigPath(projectRoot), {
      hooks: {
        "node-hook": { job: "notify", command: "node", args: ["x.mjs"] },
        "bun-hook": { job: "notify", command: "bun", args: ["x.ts"] },
      },
    });
    const items = hookOutsideItemsForProject(stateDir, projectRoot);
    expect(items.map((i) => i.name).sort()).toEqual(["bun-hook", "node-hook"]);
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    try {
      for (const item of items) {
        const seen = inspectItem(item, { projectRoot });
        const approved = approvals.approve(item, seen, humanAdmin);
        expect(approvals.isApproved("hook", item.name, approved.hash)).toBe(true);
        expect(launcher.approvedNow(item, projectRoot).hash).toBe(seen.hash);
      }
    } finally {
      void launcher.close();
    }
  });

  test("hookOutsideItemsForProject returns user, local, and project hooks", () => {
    const { projectRoot, stateDir } = makeDirs();
    writeFileSync(join(projectRoot, "a.mjs"), "process.exit(0);\n", "utf8");
    writeJson(userConfigPathForState(stateDir), {
      hooks: { u: { job: "notify", command: "node", args: [join(projectRoot, "a.mjs")] } },
    });
    writeJson(join(projectRoot, ".koichi", "config.local.json"), {
      hooks: { l: { job: "notify", command: "node", args: ["a.mjs"] } },
    });
    writeJson(projectConfigPath(projectRoot), {
      hooks: { p: { job: "notify", command: "node", args: ["a.mjs"] } },
    });
    expect(hookOutsideItemsForProject(stateDir, projectRoot).map((i) => i.name)).toEqual(["u", "l", "p"]);
  });

  test("resolveGraphRunSetup attaches hooks only when configured", async () => {
    const { projectRoot, stateDir } = makeDirs();
    const fakeProvider = {
      name: "fake",
      complete: async () => ({ content: "ok", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }),
    };
    const without = resolveGraphRunSetup({
      catalog: defaultCatalog(),
      mode: "build",
      projectRoot,
      stateDir,
      providerFactory: () => fakeProvider as never,
    });
    expect(without.ok).toBe(true);
    if (without.ok) expect(without.execOpts.hooks).toBeUndefined();

    writeFileSync(join(projectRoot, "h.mjs"), "process.exit(0);\n", "utf8");
    writeJson(projectConfigPath(projectRoot), {
      hooks: { h: { job: "notify", command: "node", args: ["h.mjs"] } },
    });
    const withHooks = resolveGraphRunSetup({
      catalog: defaultCatalog(),
      mode: "build",
      projectRoot,
      stateDir,
      providerFactory: () => fakeProvider as never,
    });
    expect(withHooks.ok).toBe(true);
    if (withHooks.ok) {
      expect(withHooks.execOpts.hooks).toBeDefined();
      await closeHooks(withHooks.execOpts.hooks);
    }
  });

  test("concurrent closeHooks calls wait for the same close and ignore unowned launchers", async () => {
    const { projectRoot, stateDir } = makeDirs();
    writeFileSync(join(projectRoot, "n.mjs"), "process.exit(0);\n", "utf8");
    writeJson(projectConfigPath(projectRoot), {
      hooks: { ping: { job: "notify", command: "node", args: ["n.mjs"] } },
    });

    const owned = openEngineHooksForProject({ stateDir, projectRoot })!;
    let releaseClose!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const realClose = owned.launcher.close.bind(owned.launcher);
    let closeCalls = 0;
    let finished = false;
    owned.launcher.close = async () => {
      closeCalls++;
      await gate;
      await realClose();
      finished = true;
    };
    const first = closeHooks(owned);
    const second = closeHooks(owned);
    await new Promise((r) => setTimeout(r, 20));
    expect(closeCalls).toBe(1);
    expect(finished).toBe(false);
    releaseClose();
    await Promise.all([first, second]);
    expect(finished).toBe(true);
    await closeHooks(owned);
    expect(closeCalls).toBe(1);

    const approvals = new OutsideApprovals(stateDir);
    const externalLauncher = new OutsideLauncher({ stateDir, approvals });
    let externalCloseCalls = 0;
    const realExternalClose = externalLauncher.close.bind(externalLauncher);
    externalLauncher.close = async () => {
      externalCloseCalls++;
      await realExternalClose();
    };
    const unowned = openEngineHooksForProject({ stateDir, projectRoot, approvals, launcher: externalLauncher })!;
    await closeHooks(unowned);
    expect(externalCloseCalls).toBe(0);
    await realExternalClose();
  });
});
