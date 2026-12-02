import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { check, type CheckOptions } from "../src/gateway/chain.ts";
import { mergePermissions } from "../src/gateway/permissions/config.ts";
import { DEFAULT_TABLE } from "../src/gateway/permissions/table.ts";
import { repoMapEntries } from "../src/graph/engine/repo-map-entries.ts";
import type { GraphExecutorOptions } from "../src/graph/engine/types.ts";
import { pruneIndexes, removeProjectIndex } from "../src/index/prune.ts";
import { closeIndexServices, indexServiceFor } from "../src/index/services.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { findSymbolTool, outlineTool, readSymbolTool } from "../src/tools/code_graph.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeIndexServices();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const cg = effectiveCodeGraph({ repoMap: true }, undefined);
const registry = codeGraphRegistry(cg);
const GRAPH_CALLS: [string, unknown][] = [
  ["find_symbol", { query: "alpha" }],
  ["outline", { target: "src" }],
  ["read_symbol", { handle: "src/a.ts#alphaBeta" }],
  ["repo_map", {}],
];

function setup(): { base: string; root: string; stateDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-cg-proof-")));
  dirs.push(base);
  const root = join(base, "A");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export function alphaBeta(x: number) {\n  return x;\n}\n");
  writeFileSync(join(root, ".env.ts"), "export const secretCanaryValue = 1;\n");
  const stateDir = join(base, "state");
  mkdirSync(stateDir);
  return { base, root, stateDir };
}

function opts(root: string, stateDir: string, mode: "plan" | "build", table?: Parameters<typeof mergePermissions>[1]): CheckOptions {
  return { mode, projectRoot: root, stateDir, registry, ...(table ? { permissions: mergePermissions(DEFAULT_TABLE, table, undefined) } : {}) };
}

describe("doc 37 §27.7 proofs for the code graph", () => {
  test("graph tools follow the read-inside setting in each mode, and a tool allow rule clears an ask", () => {
    const { root, stateDir } = setup();
    for (const mode of ["plan", "build"] as const) {
      for (const [tool, args] of GRAPH_CALLS) {
        expect(check(tool, args, opts(root, stateDir, mode)).verdict).toBe("allow");
        expect(check(tool, args, opts(root, stateDir, mode, { [mode]: { readProject: "deny" } })).verdict).toBe("deny");
        expect(check(tool, args, opts(root, stateDir, mode, { [mode]: { readProject: "ask" } })).verdict).toBe("ask");
      }
    }
    const allowed = check("find_symbol", { query: "alpha" }, { ...opts(root, stateDir, "build", { build: { readProject: "ask" } }), approvalsAllow: ["find_symbol"] });
    expect(allowed.verdict).toBe("allow");
  });

  test("floor files never show up in a graph answer", async () => {
    const { root, stateDir } = setup();
    const ctx = { projectRoot: root, stateDir };
    expect(await findSymbolTool.run({ query: "alpha" }, ctx)).toContain("alphaBeta");
    expect(await findSymbolTool.run({ query: "secretCanary" }, ctx)).not.toContain("secretCanaryValue");
    expect(String(await outlineTool.run({ target: "." }, ctx))).not.toContain(".env");
  });

  test("a session in project A gets nothing from project B's index, even with a shared state dir", async () => {
    const { base, root, stateDir } = setup();
    const other = join(base, "B");
    mkdirSync(other);
    writeFileSync(join(other, "b.ts"), "export function bravoOnlyHere() {\n  return 2;\n}\n");
    await indexServiceFor(other, stateDir, { watch: false }).refresh();
    const ctx = { projectRoot: root, stateDir };
    const answers = await Promise.all([
      findSymbolTool.run({ query: "bravoOnlyHere" }, ctx),
      readSymbolTool.run({ handle: "../B/b.ts#bravoOnlyHere" }, ctx),
      outlineTool.run({ target: "../B" }, ctx),
      outlineTool.run({ target: "../B/b.ts" }, ctx),
    ].map((p) => Promise.resolve(p).then(String, (e: Error) => e.message)));
    for (const a of answers) expect(a).not.toContain("return 2");
    for (const a of answers) expect(a).not.toContain("bravoOnlyHere()");
  });

  test("the repo map is only sent when a repo_map call would be allowed without asking, and never names floor files", async () => {
    const { root, stateDir } = setup();
    const transcript: TranscriptItem[] = [{ kind: "user_text", text: "fix alphaBeta" } as TranscriptItem];
    const exec = (mode: "plan" | "build", table?: Parameters<typeof mergePermissions>[1]) =>
      ({ codeGraph: cg, registry, mode, projectRoot: root, stateDir, ...(table ? { permissions: mergePermissions(DEFAULT_TABLE, table, undefined) } : {}) }) as unknown as GraphExecutorOptions;
    const sent = await repoMapEntries(exec("build"), transcript);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent)).toContain("alphaBeta");
    expect(JSON.stringify(sent)).not.toContain(".env");
    for (const mode of ["plan", "build"] as const) {
      expect(await repoMapEntries(exec(mode, { [mode]: { readProject: "deny" } }), transcript)).toEqual([]);
      expect(await repoMapEntries(exec(mode, { [mode]: { readProject: "ask" } }), transcript)).toEqual([]);
    }
  });

  test("removing a project deletes its index, and a prune drops indexes of projects that no longer exist", async () => {
    const { base, root, stateDir } = setup();
    const gone = join(base, "gone");
    mkdirSync(gone);
    writeFileSync(join(gone, "g.ts"), "export function gammaOnly() {}\n");
    const a = indexServiceFor(root, stateDir, { watch: false });
    await a.refresh();
    const g = indexServiceFor(gone, stateDir, { watch: false });
    await g.refresh();
    const aPath = a.path;
    const gPath = g.path;
    expect(await removeProjectIndex(stateDir, root)).toBe(true);
    expect(existsSync(aPath)).toBe(false);
    expect(await removeProjectIndex(stateDir, root)).toBe(false);
    await closeIndexServices();
    rmSync(gone, { recursive: true, force: true });
    const kept = indexServiceFor(root, stateDir, { watch: false });
    await kept.refresh();
    await closeIndexServices();
    expect(await pruneIndexes(stateDir)).toEqual([gone]);
    expect(existsSync(gPath)).toBe(false);
    expect(existsSync(kept.path)).toBe(true);
  });

  test("read_file and run_cmd operands naming the index database are denied", async () => {
    const { root, stateDir } = setup();
    const svc = indexServiceFor(root, stateDir, { watch: false });
    await svc.refresh();
    for (const mode of ["plan", "build"] as const) {
      const o = { ...opts(root, stateDir, mode), outsideRootPolicy: { allowedRoots: [stateDir] } };
      expect(check("read_file", { path: svc.path }, o).verdict).toBe("deny");
      expect(check("run_cmd", { command: `cat "${svc.path}"` }, o).verdict).toBe("deny");
    }
  });
});
