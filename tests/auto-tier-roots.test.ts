import { describe, expect, test, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/gateway.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { readFileTool } from "../src/tools/read_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-autoroots-")));
  dirs.push(base);
  const root = join(base, "proj");
  const outside = join(base, "outside");
  const stateDir = join(base, "state");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, outside, stateDir };
}

const registry = createRegistry([writeFileTool, readFileTool]);
const profile = { ...OPENCODE_GO, passBack: "none" as const };

describe("auto tier outside roots without allow-list", () => {
  test("auto approves an outside write with a per-call root", () => {
    const { root, outside } = scratch();
    const target = join(outside, "a.txt");
    const v = check("write_file", { path: target, content: "hi" }, { mode: "build", projectRoot: root, registry, autoTier: true });
    expect(v.verdict).toBe("allow");
    expect(v.autoApprovedBy).toBe("auto-tier");
    expect(v.inProjectRoot).toBe(false);
    expect(v.autoRoot).toBe(outside);
    expect(v.matchedRootReal).toBe(outside);
  });

  test("build tier asks for the same outside write without a list", () => {
    const { root, outside } = scratch();
    const target = join(outside, "a.txt");
    const v = check("write_file", { path: target, content: "hi" }, { mode: "build", projectRoot: root, registry });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("outside_root");
    expect(v.reason).toContain(target);
  });

  test("auto approves an outside read with a per-call root", () => {
    const { root, outside } = scratch();
    const target = join(outside, "r.txt");
    writeFileSync(target, "hello");
    const v = check("read_file", { path: target }, { mode: "build", projectRoot: root, registry, autoTier: true });
    expect(v.verdict).toBe("allow");
    expect(v.autoRoot).toBe(outside);
  });

  test("kernel denies still hold in auto", () => {
    const { root, outside, stateDir } = scratch();
    const crit = process.platform === "win32" ? "C:\\Windows\\System32\\drivers\\etc\\hosts" : "/etc/passwd";
    expect(check("write_file", { path: crit, content: "x" }, { mode: "build", projectRoot: root, registry, autoTier: true }).verdict).toBe("deny");
    expect(check("write_file", { path: join(outside, ".env"), content: "x" }, { mode: "build", projectRoot: root, registry, autoTier: true }).verdict).toBe("deny");
    expect(check("write_file", { path: join(stateDir, "x.txt"), content: "x" }, { mode: "build", projectRoot: root, registry, stateDir, autoTier: true }).verdict).toBe("deny");
  });

  test("allow-all still denies the same outside write without a list", () => {
    const { root, outside } = scratch();
    const target = join(outside, "a.txt");
    const v = check("write_file", { path: target, content: "hi" }, { mode: "build", projectRoot: root, registry, alwaysAllow: true });
    expect(v.verdict).toBe("deny");
  });

  test("auto run writes outside without allowedRoots", async () => {
    const { root, outside, stateDir } = scratch();
    const target = join(outside, "run.txt");
    const manifest: GraphManifestSpec = {
      id: "autoroots-run",
      version: "1.0.0",
      tier: "auto",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };
    const db = openLog(":memory:");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "c1", name: "write_file", args: { path: target, content: "hello" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "autoroots-run", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile, registry, approvePlan: true });
    const events = readRun(db, "autoroots-run");
    db.close();
    const denied = events.filter((e) => e.kind === "tool.denied");
    expect(denied).toEqual([]);
    const approved = events.find((e) => e.kind === "tool.approved");
    expect(approved).toBeDefined();
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("hello");
    expect(out.status).toBe("done_unverified");
    expect(out.reason).toBe("unverified_effect");
  });
  test("auto refuses to write directly in a drive root", () => {
    const { root } = scratch();
    const driveRoot = parse(root).root;
    const target = join(driveRoot, "koichi-autoroots-probe.txt");
    const w = check("write_file", { path: target, content: "x" }, { mode: "build", projectRoot: root, registry, autoTier: true });
    expect(w.verdict).toBe("deny");
    expect(w.reason).toContain("drive root");
    expect(existsSync(target)).toBe(false);
  });
});
