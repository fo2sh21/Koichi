import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR } from "../src/core/app-name.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { walkWorkspaceRegularFiles } from "../src/core/checkpoints.ts";
import { check } from "../src/gateway/chain.ts";
import { recordModelWrittenPaths } from "../src/graph/engine/model-written.ts";
import { INSTRUCTION_FILES } from "../src/context/instruction-files.ts";
import { isSelfConfigWritePath } from "../src/tools/contracts.ts";
import { checkDeletePath } from "../src/tools/delete_path.ts";
import { listDirTool } from "../src/tools/list_dir.ts";
import { checkMovePaths } from "../src/tools/move_path.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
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
  const base = mkdtempSync(join(tmpdir(), "lma-selfcfg-split-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(root, "state");
  const harnessRoot = join(root, "harness");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(harnessRoot, { recursive: true });
  return { root, stateDir, harnessRoot };
}

function write(root: string, rel: string, content = "x"): void {
  const parts = rel.split("/");
  mkdirSync(join(root, ...parts.slice(0, -1)), { recursive: true });
  writeFileSync(join(root, ...parts), content);
}

const registry = createRegistry([writeFileTool, readFileTool]);

function chainVerdict(root: string, stateDir: string, tool: string, args: unknown) {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    return check(tool, args, { mode: "build", projectRoot: root, stateDir, db, runId: "r", registry, approvalsAllow: [] });
  } finally {
    db.close();
  }
}

describe("isSelfConfigWritePath", () => {
  test("matches workflows, app dir, and instruction basenames", () => {
    const root = scratch().root;
    expect(isSelfConfigWritePath(join(root, ".github", "workflows", "ci.yml"))).toBe(true);
    expect(isSelfConfigWritePath(join(root, APP_DIR, "policy.json"))).toBe(true);
    expect(isSelfConfigWritePath(join(root, "AGENTS.md"))).toBe(true);
    expect(isSelfConfigWritePath(join(root, "sub", "CLAUDE.md"))).toBe(true);
    expect(INSTRUCTION_FILES).toContain("AGENTS.md");
    expect(INSTRUCTION_FILES).toContain("CLAUDE.md");
  });

  test("leaves ordinary source and package.json alone, and protects bunfig.toml", () => {
    const root = scratch().root;
    expect(isSelfConfigWritePath(join(root, "src", "a.ts"))).toBe(false);
    expect(isSelfConfigWritePath(join(root, "package.json"))).toBe(false);
    expect(isSelfConfigWritePath(join(root, "bunfig.toml"))).toBe(true);
  });
});

describe("chain elevation", () => {
  test("write_file to new paths is self_config, ordinary paths stay file_write", () => {
    const { root, stateDir } = scratch();
    for (const p of [".github/workflows/ci.yml", "AGENTS.md", "sub/CLAUDE.md", "bunfig.toml"]) {
      const v = chainVerdict(root, stateDir, "write_file", { path: p, content: "x" });
      expect(v.effectiveEffectClass).toBe("self_config");
    }
    for (const p of ["src/a.ts", "package.json"]) {
      const v = chainVerdict(root, stateDir, "write_file", { path: p, content: "x" });
      expect(v.effectiveEffectClass).toBe("file_write");
    }
  });

  test("policy file asks with the policy_file scope instead of secret-denying", () => {
    const { root, stateDir } = scratch();
    expect(isSelfConfigWritePath(join(root, APP_DIR, "policy.json"))).toBe(true);
    const v = chainVerdict(root, stateDir, "write_file", { path: `${APP_DIR}/policy.json`, content: "{}" });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("policy_file");
  });
});

describe("reads under harnessRoot", () => {
  test("read_file and list_dir serve a normal harness file; secrets stay refused", () => {
    const { root, stateDir, harnessRoot } = scratch();
    write(root, "harness/ok.ts", "export const ok = 1;\n");
    write(root, ".git/config", "[core]\n");
    write(root, "state/s.txt", "s");
    const ctx = { projectRoot: root, stateDir, harnessRoot };
    const resolve = readFileTool.resolve!;
    const got = resolve({ path: "harness/ok.ts" }, root, ctx);
    expect("reason" in got).toBe(false);
    const runOut = readFileTool.run({ path: "harness/ok.ts" }, ctx) as { content: string };
    expect(runOut.content).toContain("ok");
    expect("reason" in resolve({ path: ".git/config" }, root, ctx)).toBe(true);
    expect("reason" in resolve({ path: "state/s.txt" }, root, ctx)).toBe(true);
    const listed = listDirTool.run({ path: "harness" }, ctx) as { entries: { path: string }[] };
    expect(listed.entries.map((e) => e.path)).toContain("harness/ok.ts");
  });

  test("read_file allows AGENTS.md and workflow files", () => {
    const { root, stateDir } = scratch();
    write(root, "AGENTS.md", "# agents\n");
    write(root, ".github/workflows/ci.yml", "name: ci\n");
    const ctx = { projectRoot: root, stateDir };
    const resolve = readFileTool.resolve!;
    expect("reason" in resolve({ path: "AGENTS.md" }, root, ctx)).toBe(false);
    expect("reason" in resolve({ path: ".github/workflows/ci.yml" }, root, ctx)).toBe(false);
  });
});

describe("delete and move elevation", () => {
  test("delete_path and move_path on AGENTS.md are self_config", () => {
    const { root, stateDir } = scratch();
    write(root, "AGENTS.md", "# agents\n");
    const del = checkDeletePath({ path: "AGENTS.md" }, root, { stateDir });
    expect("reason" in del).toBe(false);
    if (!("reason" in del)) expect(del.effectiveEffectClass).toBe("self_config");
    const mov = checkMovePaths({ from: "AGENTS.md", to: "AGENTS2.md" }, root, { stateDir });
    expect("reason" in mov).toBe(false);
    if (!("reason" in mov)) expect(mov.effectiveEffectClass).toBe("self_config");
  });
});

describe("checkpoint inclusion", () => {
  test("workspace walk still includes AGENTS.md and workflow files", () => {
    const { root, stateDir } = scratch();
    write(root, "AGENTS.md", "# agents\n");
    write(root, ".github/workflows/ci.yml", "name: ci\n");
    write(root, "src/a.ts", "export const a = 1;\n");
    const out: string[] = [];
    walkWorkspaceRegularFiles(root, root, stateDir, undefined, out);
    expect(out).toContain(join(root, "AGENTS.md"));
    expect(out).toContain(join(root, ".github", "workflows", "ci.yml"));
    expect(out).toContain(join(root, "src", "a.ts"));
  });
});

describe("model-written proof", () => {
  test("write_file to package.json lands in model-written; bun install runs project code", () => {
    const { root, stateDir } = scratch();
    const out = writeFileTool.run(
      { path: "package.json", content: '{"name":"p"}\n' },
      { projectRoot: root, stateDir },
    ) as { abs: string };
    expect("reason" in (out as unknown as Record<string, unknown>)).toBe(false);
    const set = new Set<string>();
    recordModelWrittenPaths(set, "write_file", join(root, "package.json"), { abs: out.abs });
    expect(set.has(join(root, "package.json"))).toBe(true);
    expect(classifyCommand("bun install", { projectRoot: root, cwd: undefined }).runsProjectCode).toBe(true);
  });
});
