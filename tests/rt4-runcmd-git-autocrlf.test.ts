import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rtA-crlf-")));
const saved = {
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  KOICHI_USER_CONFIG: process.env.KOICHI_USER_CONFIG,
};
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(base, { recursive: true, force: true });
});

test("run_cmd git diff honours the core.autocrlf the workspace was checked out with", async () => {
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const globalCfg = join(base, "gitconfig");
  writeFileSync(globalCfg, "[core]\n\tautocrlf = true\n[user]\n\tname = t\n\temail = t@example.invalid\n");
  process.env.GIT_CONFIG_GLOBAL = globalCfg;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const git = (...a: string[]) => spawnSync("git", a, { cwd: root, env: process.env, encoding: "utf8" });
  const lines = ["export const a = 1;", "export const b = 2;", "export const c = 3;", "export const d = 4;", "export const e = 5;"];
  writeFileSync(join(root, "x.ts"), lines.join("\r\n") + "\r\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  lines[2] = "export const c = 33;";
  writeFileSync(join(root, "x.ts"), lines.join("\r\n") + "\r\n");
  const direct = git("diff", "--numstat").stdout.trim();
  expect(direct).toBe("1\t1\tx.ts");
  const out = (await runCmdTool.run({ command: "git diff --numstat" }, { projectRoot: root, runId: "rtA-crlf", stateDir })) as { output: string };
  expect(out.output.trim()).toBe("1\t1\tx.ts");
}, 30000);
