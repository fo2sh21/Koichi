import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { matchApprovalRule } from "../src/gateway/approvals.ts";
import { check } from "../src/gateway/chain.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { askUserTool } from "../src/tools/ask_user.ts";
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-scrules-")));
  dirs.push(base);
  const root = join(base, "proj");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  const harness = join(base, "harness");
  for (const d of [join(root, ".git", "info"), join(root, ".git", "hooks"), bin, stateDir, harness]) mkdirSync(d, { recursive: true });
  for (const name of ["git", "bun"]) {
    writeFileSync(join(bin, process.platform === "win32" ? `${name}.exe` : name), "stub");
  }
  return { root, bin, stateDir, harness };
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

const registry = createRegistry([writeFileTool, askUserTool, runCmdTool, readFileTool]);
const profile = { ...OPENCODE_GO, passBack: "none" as const };

function opts(root: string, stateDir: string, db: ReturnType<typeof openLog>, allow: string[], harnessRoot?: string) {
  return { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry, approvalsAllow: allow, ...(harnessRoot ? { harnessRoot } : {}) };
}

function verdictOf(tool: string, args: unknown, allow: string[], extra?: { harness?: boolean }) {
  const s = scratch();
  const db = openLog(":memory:");
  startRun(db, "r");
  const v = withPath(s.bin, () => check(tool, args, opts(s.root, s.stateDir, db, allow, extra?.harness ? s.harness : undefined)));
  db.close();
  return { v, s };
}

describe("matchApprovalRule for sticky classes", () => {
  test("tool-name rules never cover self_config or persistent_effect", () => {
    expect(matchApprovalRule(["write_file"], "write_file", "self_config", true, { rel: ".git/info/x" })).toBeNull();
    expect(matchApprovalRule(["run_cmd"], "run_cmd", "persistent_effect", true)).toBeNull();
  });

  test("bare class rules and path globs opt in", () => {
    expect(matchApprovalRule(["self_config"], "run_cmd", "self_config", true)).toBe("self_config");
    expect(matchApprovalRule(["persistent_effect"], "run_cmd", "persistent_effect", true)).toBe("persistent_effect");
    expect(matchApprovalRule(["self_config:.git/info/**"], "write_file", "self_config", true, { rel: ".git/info/attributes" })).toBe("self_config:.git/info/**");
    expect(matchApprovalRule(["self_config:.git/info/**"], "write_file", "self_config", true, { rel: ".git/hooks/pre-commit" })).toBeNull();
    expect(matchApprovalRule(["self_config:.git/info/**"], "run_cmd", "self_config", true)).toBeNull();
  });

  test("harness files and outside-root paths are never covered", () => {
    expect(matchApprovalRule(["self_config"], "write_file", "self_config", true, { rel: "x", harnessFile: true })).toBeNull();
    expect(matchApprovalRule(["self_config"], "write_file", "self_config", false, { rel: "x" })).toBeNull();
  });
});

describe("self_config rules in the chain", () => {
  test("without a rule a .git write still asks", () => {
    const { v } = verdictOf("write_file", { path: ".git/info/attributes", content: "x" }, []);
    expect(v.verdict).toBe("ask");
  });

  test("a matching path rule allows the .git write and a non-matching one asks", () => {
    expect(verdictOf("write_file", { path: ".git/info/attributes", content: "x" }, ["self_config:.git/info/**"]).v.verdict).toBe("allow");
    expect(verdictOf("write_file", { path: ".git/hooks/pre-commit", content: "x" }, ["self_config:.git/info/**"]).v.verdict).toBe("ask");
  });

  test("bare self_config allows git config writes", () => {
    expect(verdictOf("run_cmd", { command: "git config user.name tester" }, ["self_config"]).v.verdict).toBe("allow");
  });

  test(".git/config stays refused under any rule", () => {
    for (const allow of [["self_config"], ["self_config:.git/**"], ["self_config:.git/config"]]) {
      expect(verdictOf("write_file", { path: ".git/config", content: "x" }, allow).v.verdict).toBe("deny");
    }
  });

  test("the harness's own config dir asks with the policy_file scope under any rule", () => {
    const v = verdictOf("write_file", { path: ".koichi/config.local.json", content: "{}" }, ["self_config", "self_config:**"]).v;
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("policy_file");
  });
});

function autoLoop(): GraphManifestSpec {
  return {
    id: "scrules-loop",
    version: "1.0.0",
    tier: "auto",
    planEnvelope: { allowedTools: ["write_file", "ask_user"], maxEffectClass: "self_config", allowOutsideRoot: false },
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

describe("auto tier with a self_config rule", () => {
  test("a .git write covered by a rule runs instead of failing the run", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "write_file", args: { path: ".git/info/attributes", content: "x" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "scr-auto", autoLoop(), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
      approvalsAllow: ["self_config:.git/info/**"],
    });
    db.close();
    expect(out.reason).not.toBe("self_config_blocked");
    expect(existsSync(join(root, ".git", "info", "attributes"))).toBe(true);
    expect(readFileSync(join(root, ".git", "info", "attributes"), "utf8")).toBe("x");
  });
});
