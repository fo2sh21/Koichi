import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { check } from "../src/gateway/chain.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { askUserTool } from "../src/tools/ask_user.ts";
import { deletePathTool } from "../src/tools/delete_path.ts";
import { editFileTool } from "../src/tools/edit_file.ts";
import { movePathTool } from "../src/tools/move_path.ts";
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-selfcfg-")));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const bin = join(base, "bin");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  for (const name of ["git", "bun"]) {
    writeFileSync(join(bin, process.platform === "win32" ? `${name}.exe` : name), "stub");
  }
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

function autoLoop(): GraphManifestSpec {
  return {
    id: "selfcfg-loop",
    version: "1.0.0",
    tier: "auto",
    planEnvelope: {
      allowedTools: ["write_file", "ask_user"],
      maxEffectClass: "self_config",
      allowOutsideRoot: false,
    },
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };
const registry = createRegistry([writeFileTool, askUserTool, runCmdTool, readFileTool, movePathTool, deletePathTool, editFileTool]);

function buildOpts(root: string, stateDir: string, db: ReturnType<typeof openLog>) {
  return { mode: "build" as const, projectRoot: root, stateDir, db, runId: "r", registry };
}

describe("self_config for git-controlled paths", () => {
  test("build keeps refusing write_file into .git/config as a secret path", () => {
    const { root, stateDir, bin } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const v = withPath(bin, () => check("write_file", { path: ".git/config", content: "x" }, buildOpts(root, stateDir, db)));
    db.close();
    expect(v.verdict).toBe("deny");
  });

  test("build asks for write_file into .git/info/attributes", () => {
    const { root, stateDir, bin } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const v = withPath(bin, () => check("write_file", { path: ".git/info/attributes", content: "x" }, buildOpts(root, stateDir, db)));
    db.close();
    if (v.verdict !== "ask") throw new Error(`want ask, got ${v.verdict}`);
    expect(v.effectiveEffectClass).toBe("self_config");
    expect(v.askScope).toBe("always_ask_class");
  });

  test("build still refuses secret names outside .git", () => {
    const { root, stateDir, bin } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const v = withPath(bin, () => check("write_file", { path: "data.db", content: "x" }, buildOpts(root, stateDir, db)));
    db.close();
    expect(v.verdict).toBe("deny");
  });

  test("plan denies write_file into .git/config", () => {
    const { root, stateDir, bin } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const v = withPath(
      bin,
      () => check("write_file", { path: ".git/config", content: "x" }, { ...buildOpts(root, stateDir, db), mode: "plan" }),
    );
    db.close();
    expect(v.verdict).toBe("deny");
  });

  test("build asks for write_file into .git/objects/pack", () => {
    const { root, stateDir, bin } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const v = withPath(bin, () => check("write_file", { path: ".git/objects/pack", content: "x" }, buildOpts(root, stateDir, db)));
    db.close();
    if (v.verdict !== "ask") throw new Error(`want ask, got ${v.verdict}`);
    expect(v.effectiveEffectClass).toBe("self_config");
  });

  test("build asks for move and delete touching .git", () => {
    const { root, stateDir, bin } = scratch();
    writeFileSync(join(root, "a.txt"), "a");
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    writeFileSync(join(root, ".git", "info", "attributes"), "*.bin binary\n");
    const db = openLog(":memory:");
    startRun(db, "r");
    const v = withPath(bin, () => check("move_path", { from: "a.txt", to: ".git/info/exclude" }, buildOpts(root, stateDir, db)));
    const d = withPath(bin, () => check("delete_path", { path: ".git/info/attributes" }, buildOpts(root, stateDir, db)));
    db.close();
    if (v.verdict !== "ask") throw new Error(`want ask, got ${v.verdict}`);
    expect(v.effectiveEffectClass).toBe("self_config");
    if (d.verdict !== "ask") throw new Error(`want ask, got ${d.verdict}`);
    expect(d.effectiveEffectClass).toBe("self_config");
  });

  test("read_file behavior inside .git is unchanged", () => {
    const { root, stateDir, bin } = scratch();
    writeFileSync(join(root, "probe.txt"), "hello");
    const db = openLog(":memory:");
    startRun(db, "r");
    const ok = withPath(bin, () => check("read_file", { path: "probe.txt" }, buildOpts(root, stateDir, db)));
    const denied = withPath(bin, () => check("read_file", { path: ".git/config" }, buildOpts(root, stateDir, db)));
    db.close();
    expect(ok.verdict).toBe("allow");
    expect(denied.verdict).toBe("deny");
  });

  test("auto tier allows a .git write like allow-all", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "write_file", args: { path: ".git/info/attributes", content: "x" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "sc-auto", autoLoop(), {
      mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true,
    });
    db.close();
    expect(out.reason).not.toBe("self_config_blocked");
    expect(readFileSync(join(root, ".git", "info", "attributes"), "utf8")).toBe("x");
  });
});

describe("run_cmd git config is self_config except reads", () => {
  test("build asks for bare set and stays read-only for get/list", () => {
    const { root, stateDir, bin } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const w = withPath(
      bin,
      () => check("run_cmd", { command: "git config user.name tester" }, buildOpts(root, stateDir, db)),
    );
    const r = withPath(
      bin,
      () => check("run_cmd", { command: "git config --get user.name" }, buildOpts(root, stateDir, db)),
    );
    db.close();
    if (w.verdict !== "ask") throw new Error(`want ask, got ${w.verdict}`);
    expect(w.effectiveEffectClass).toBe("self_config");
    expect(r.verdict).toBe("allow");
  });

  test("plan denies bare set", () => {
    const { root, stateDir, bin } = scratch();
    const db = openLog(":memory:");
    startRun(db, "r");
    const v = withPath(
      bin,
      () => check("run_cmd", { command: "git config user.name tester" }, { ...buildOpts(root, stateDir, db), mode: "plan" }),
    );
    db.close();
    expect(v.verdict).toBe("deny");
  });
});
