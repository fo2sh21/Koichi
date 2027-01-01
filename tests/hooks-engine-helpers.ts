import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { readHookConfig } from "../src/config/hooks.ts";
import { projectConfigPath } from "../src/config/operator.ts";
import { userConfigPathForState } from "../src/core/user-config-path.ts";
import { dirname } from "node:path";
import { HookSet } from "../src/hooks/set.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import type { Scope } from "../src/protocol/common.ts";
import type { EngineHooks } from "../src/graph/engine/hook-guard.ts";

export const humanAdmin = {
  clientId: "h1",
  name: "owner",
  kind: "human" as const,
  scopes: ["admin"] as Scope[],
  projects: [] as string[],
};

export interface HookHarness {
  base: string;
  projectRoot: string;
  stateDir: string;
  hooksDir: string;
  approvals: OutsideApprovals;
  launcher: OutsideLauncher;
  writeScript(fileName: string, body: string): string;
  writeConfig(hooks: Record<string, unknown>, where?: "project" | "user"): void;
  approveAll(where?: "project" | "user"): void;
  openHooks(trustedFolder?: boolean): EngineHooks;
  cleanup(): Promise<void>;
}

export function makeHookHarness(prefix = "lma-hooks-eng-"): HookHarness {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const projectRoot = join(base, "project");
  const stateDir = join(base, "state");
  const hooksDir = join(base, "scripts");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(hooksDir, { recursive: true });
  trustFolder(stateDir, projectRoot);
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals });

  const writeScript = (fileName: string, body: string): string => {
    const abs = join(hooksDir, fileName);
    writeFileSync(abs, body, "utf8");
    return abs;
  };

  const writeConfig = (hooks: Record<string, unknown>, where: "project" | "user" = "user"): void => {
    const filePath = where === "user" ? userConfigPathForState(stateDir) : projectConfigPath(projectRoot);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify({ hooks }, null, 2), "utf8");
  };

  const approveAll = (where?: "project" | "user"): void => {
    const cfg = readHookConfig({ projectRoot, stateDir });
    if (!cfg) return;
    for (const h of cfg.hooks) {
      if (where && h.item.layer !== where) continue;
      const seen = inspectItem(h.item, { projectRoot });
      approvals.approve(h.item, seen, humanAdmin);
    }
  };

  const openHooks = (trustedFolder = true): EngineHooks => {
    const set = HookSet.open({ projectRoot, stateDir, launcher, approvals, trustedFolder });
    if (!set) throw new Error("expected HookSet to open");
    return { set, launcher, trustedFolder };
  };

  return {
    base,
    projectRoot,
    stateDir,
    hooksDir,
    approvals,
    launcher,
    writeScript,
    writeConfig,
    approveAll,
    openHooks,
    cleanup: async () => {
      await launcher.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}
