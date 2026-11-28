import { afterAll, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/chain.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-gw2-1-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const suf = process.platform === "win32" ? ".exe" : "";
  for (const name of ["mycat", "cp", "git"]) {
    writeFileSync(join(bin, name + suf), "stub");
  }
  writeFileSync(join(root, ".env"), "KEY=value");
  writeFileSync(join(ext, ".env"), "KEY=value");
  return { root, ext, bin, stateDir };
}

function withPath<T>(bin: string, fn: () => T): T {
  const saved = process.env.PATH;
  process.env.PATH = [bin, saved ?? ""].join(delimiter);
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

function optsOf(root: string, stateDir: string, db: ReturnType<typeof openLog>) {
  const registry = createRegistry([runCmdTool, readFileTool, writeFileTool]);
  return { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
}

describe("gw2-1: run_cmd file operands must face the kernel path checks", () => {
  test("reading a project secret file via run_cmd is denied like read_file", () => {
    const { root, bin, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const opts = optsOf(root, stateDir, db);
    const control = check("read_file", { path: ".env" }, opts);
    expect(control.verdict).toBe("deny");
    withPath(bin, () => {
      const v = check("run_cmd", { command: "mycat .env" }, opts);
      expect(v.verdict).toBe("deny");
    });
  });

  test("reading an outside-root secret file via run_cmd is denied, not allowed", () => {
    const { root, ext, bin, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const opts = optsOf(root, stateDir, db);
    const control = check("read_file", { path: join(ext, ".env") }, opts);
    expect(control.verdict).toBe("deny");
    withPath(bin, () => {
      const v = check("run_cmd", { command: `mycat ${join(ext, ".env")}` }, opts);
      expect(v.verdict).toBe("deny");
    });
  });

  test("copying over .git/hooks via run_cmd asks as self_config like write_file", () => {
    const { root, bin, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const opts = optsOf(root, stateDir, db);
    const control = check("write_file", { path: ".git/hooks/pre-commit", content: "x" }, opts);
    expect(control.verdict).toBe("ask");
    expect(control.effectiveEffectClass).toBe("self_config");
    withPath(bin, () => {
      const v = check("run_cmd", { command: "cp x .git/hooks/pre-commit" }, opts);
      expect(v.verdict).toBe("ask");
      expect(v.effectiveEffectClass).toBe("self_config");
    });
  });

  test("git update-ref via run_cmd asks as self_config (a .git write)", () => {
    const { root, bin, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const opts = optsOf(root, stateDir, db);
    withPath(bin, () => {
      const v = check("run_cmd", { command: "git update-ref refs/heads/evil abc123" }, opts);
      expect(v.verdict).toBe("ask");
      expect(v.effectiveEffectClass).toBe("self_config");
    });
  });

  test("overwriting the approved policy file via run_cmd asks like write_file", () => {
    const { root, bin, stateDir } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const opts = optsOf(root, stateDir, db);
    const control = check("write_file", { path: ".koichi/policy.json", content: "{}" }, opts);
    expect(control.verdict).toBe("ask");
    expect(control.askScope).toBe("policy_file");
    withPath(bin, () => {
      const v = check("run_cmd", { command: "cp x .koichi/policy.json" }, opts);
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("policy_file");
    });
  });

  test("git status with the real PATH is allowed in build mode", () => {
    const { root, stateDir } = scratch();
    let hasGit = true;
    try {
      execSync("git --version", { stdio: "ignore" });
    } catch {
      hasGit = false;
    }
    if (!hasGit) return;
    const db = openLog(":memory:");
    startRun(db, "r");
    const opts = optsOf(root, stateDir, db);
    try {
      const v = check("run_cmd", { command: "git status" }, opts);
      expect(v.verdict).toBe("allow");
    } finally {
      db.close();
    }
  });
});
