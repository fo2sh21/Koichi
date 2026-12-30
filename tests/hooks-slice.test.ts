import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHookConfig } from "../src/config/hooks.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runCli } from "../src/runtime/cli.ts";

const temps: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const HUMAN_ADMIN = {
  clientId: "human-1",
  name: "owner",
  kind: "human" as const,
  scopes: ["admin"],
};

function setupEnv(prefix: string) {
  const root = makeTmp(prefix);
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const scriptsDir = join(root, "scripts");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });
  return { root, stateDir, projectRoot, scriptsDir };
}

function writeUserConfig(stateDir: string, config: unknown): string {
  const cfgPath = join(stateDir, "config.json");
  writeFileSync(cfgPath, JSON.stringify(config, null, 2));
  return cfgPath;
}

function approveAllHooks(stateDir: string, projectRoot: string): void {
  const cfg = readHookConfig({ stateDir, projectRoot });
  if (!cfg) return;
  const approvals = new OutsideApprovals(stateDir);
  for (const h of cfg.hooks) {
    const seen = inspectItem(h.item, { projectRoot });
    approvals.approve(h.item, seen, HUMAN_ADMIN);
  }
}

afterEach(() => {
  for (const d of temps.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("koichi slice hooks", () => {
  test("refusing approved bodyguard blocks slice tool execution", async () => {
    const { stateDir, projectRoot, scriptsDir } = setupEnv("hooks-slice-refuse-");
    const guardScript = join(scriptsDir, "deny-all.js");
    const marker = join(stateDir, "guard-ran.marker");
    writeFileSync(
      guardScript,
      `const fs = require("node:fs");\n` +
        `fs.writeFileSync(${JSON.stringify(marker)}, "ran");\n` +
        `console.log(JSON.stringify({ decision: "refuse", reason: "blocked by guard" }));\n`,
    );
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = writeUserConfig(stateDir, {
      hooks: {
        "deny-all": { job: "bodyguard", command: "bun", args: [guardScript] },
      },
    });
    try {
      approveAllHooks(stateDir, projectRoot);
      const target = join(projectRoot, "blocked.txt");
      const res = await runCli([
        "slice",
        "--state-dir",
        stateDir,
        "--project-root",
        projectRoot,
        "--run-id",
        "slice-refuse-1",
        "--mode",
        "build",
        "--tool",
        "write_file",
        "--args",
        JSON.stringify({ path: "blocked.txt", content: "should not write" }),
        "--allow-all",
      ]);
      expect(existsSync(marker)).toBe(true);
      expect(existsSync(target)).toBe(false);
      expect(res.exitCode).toBe(1);

      writeFileSync(join(projectRoot, "read.txt"), "hello\n");
      const read = await runCli([
        "slice",
        "--state-dir",
        stateDir,
        "--project-root",
        projectRoot,
        "--run-id",
        "slice-refuse-read",
        "--mode",
        "build",
        "--tool",
        "read_file",
        "--args",
        JSON.stringify({ path: "read.txt" }),
      ]);
      expect(read.exitCode).toBe(1);
      expect((read.output as { status: string }).status).toBe("failed");
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
    }
  });

  test("allowing approved bodyguard permits slice tool execution", async () => {
    const { stateDir, projectRoot, scriptsDir } = setupEnv("hooks-slice-allow-");
    const guardScript = join(scriptsDir, "allow-all.js");
    const marker = join(stateDir, "guard-ran.marker");
    writeFileSync(
      guardScript,
      `const fs = require("node:fs");\n` +
        `fs.writeFileSync(${JSON.stringify(marker)}, "ran");\n` +
        `console.log(JSON.stringify({ decision: "allow" }));\n`,
    );
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = writeUserConfig(stateDir, {
      hooks: {
        "allow-all": { job: "bodyguard", command: "bun", args: [guardScript] },
      },
    });
    try {
      approveAllHooks(stateDir, projectRoot);
      const target = join(projectRoot, "allowed.txt");
      const res = await runCli([
        "slice",
        "--state-dir",
        stateDir,
        "--project-root",
        projectRoot,
        "--run-id",
        "slice-allow-1",
        "--mode",
        "build",
        "--tool",
        "write_file",
        "--args",
        JSON.stringify({ path: "allowed.txt", content: "ok" }),
        "--allow-all",
      ]);
      expect(existsSync(marker)).toBe(true);
      expect(existsSync(target)).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("ok");
      expect(res.exitCode).toBe(0);
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
    }
  });

  test("hook config warnings are written to stderr and no-hook slice still succeeds without approvals file", async () => {
    const { stateDir, projectRoot } = setupEnv("hooks-slice-warn-");
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    const cfgPath = join(stateDir, "config.json");
    process.env.KOICHI_USER_CONFIG = cfgPath;
    const target = join(projectRoot, "plain.txt");
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const cleanRes = await runCli([
        "slice",
        "--state-dir",
        stateDir,
        "--project-root",
        projectRoot,
        "--run-id",
        "slice-clean-1",
        "--mode",
        "build",
        "--tool",
        "write_file",
        "--args",
        JSON.stringify({ path: "plain.txt", content: "hi" }),
        "--allow-all",
      ]);
      expect(cleanRes.exitCode).toBe(0);
      expect(existsSync(target)).toBe(true);
      expect(existsSync(join(stateDir, "outside-approvals.json"))).toBe(false);

      writeFileSync(cfgPath, "{ broken json");
      await runCli([
        "slice",
        "--state-dir",
        stateDir,
        "--project-root",
        projectRoot,
        "--run-id",
        "slice-warn-1",
        "--mode",
        "build",
        "--tool",
        "write_file",
        "--args",
        JSON.stringify({ path: "after-broken.txt", content: "hi" }),
        "--allow-all",
      ]);
      const warned = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(warned).toContain("invalid JSON");
    } finally {
      errSpy.mockRestore();
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
    }
  });
});
