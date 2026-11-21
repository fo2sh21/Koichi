import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { check, type CheckOptions } from "../src/gateway/gateway.ts";
import { ensurePlanDir, planDir } from "../src/gateway/plan-carve.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { Classification, ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-plancarve-")));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  writeFileSync(join(root, "a.txt"), "a");
  return { root, stateDir };
}

const classified = (readOnly: boolean): Classification => ({
  effectClass: "network_call",
  readOnly,
  grantKey: "web",
  outsideWrite: false,
  runsProjectCode: false,
});

const webTool = (name: string, readOnly: boolean): ToolDef => ({
  name,
  description: name,
  inputSchema: z.strictObject({ url: z.string() }),
  schemaVersion: 1,
  tier: "network",
  effectClass: "network_call",
  classify: () => classified(readOnly),
  classifyRange: ["network_call"],
  validate: () => null,
  run: () => "page",
});

const registry = createRegistry([...defaultRegistry().tools.values(), webTool("web_get", true), webTool("web_post", false)]);

function planOpts(root: string, stateDir: string, over: Partial<CheckOptions> = {}): CheckOptions {
  const db = openLog(":memory:");
  startRun(db, "p1");
  return { mode: "plan", projectRoot: root, stateDir, db, runId: "p1", registry, ...over };
}

describe("plan-mode carve-outs", () => {
  test("the plan file and scratch files can be written; project files cannot", () => {
    const { root, stateDir } = setup();
    ensurePlanDir(stateDir, "p1");
    const dir = realpathSync(planDir(stateDir, "p1"));
    const o = planOpts(root, stateDir);
    const plan = check("write_file", { path: join(dir, "plan.md"), content: "# plan" }, o);
    expect(plan.verdict).toBe("allow");
    expect(plan.planCarve).toBe(dir);
    expect(check("write_file", { path: join(dir, "scratch", "n.md"), content: "x" }, o).verdict).toBe("allow");
    expect(check("write_file", { path: "a.txt", content: "b" }, o).reason).toBe("write_file is not read-tier (plan mode)");
    expect(check("write_file", { path: join(dir, "other.md"), content: "x" }, o).verdict).toBe("deny");
    expect(check("write_file", { path: join(dir, "scratch", "..", "..", "p2", "plan.md"), content: "x" }, o).verdict).toBe("deny");
    expect(check("write_file", { path: join(dir, "plan.md"), content: "x" }, { ...o, runId: "other" }).verdict).toBe("deny");
  });

  test("the rest of the state dir stays denied in plan mode", () => {
    const { root, stateDir } = setup();
    ensurePlanDir(stateDir, "p1");
    for (const f of ["harness.db", "policy-approvals.json", "trusted-configs.json"]) writeFileSync(join(stateDir, f), "{}");
    const o = planOpts(root, stateDir);
    for (const f of ["harness.db", "policy-approvals.json", "trusted-configs.json"]) {
      expect(check("write_file", { path: join(stateDir, f), content: "x" }, o).verdict).toBe("deny");
      expect(check("read_file", { path: join(stateDir, f) }, o).verdict).toBe("deny");
    }
    expect(check("write_file", { path: join(stateDir, "harness.db"), content: "x" }, { ...o, mode: "build" }).verdict).toBe("deny");
  });

  test("a symlink or junction inside the scratch dir is refused", () => {
    const { root, stateDir } = setup();
    ensurePlanDir(stateDir, "p1");
    const scratch = join(realpathSync(planDir(stateDir, "p1")), "scratch");
    try {
      symlinkSync(root, join(scratch, "link"), "junction");
    } catch {
      return;
    }
    const v = check("write_file", { path: join(scratch, "link", "a.txt"), content: "x" }, planOpts(root, stateDir));
    expect(v.verdict).toBe("deny");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("a");
  });

  test("read-only classified calls run in plan mode; others are denied", () => {
    const { root, stateDir } = setup();
    const o = planOpts(root, stateDir);
    expect(check("web_get", { url: "https://example.invalid" }, o).verdict).toBe("allow");
    expect(check("web_post", { url: "https://example.invalid" }, o).reason).toBe("web_post is not read-tier (plan mode)");
    expect(check("web_post", { url: "https://example.invalid" }, { ...o, alwaysAllow: true, db: undefined, runId: undefined, outsideRootPolicy: { allowedRoots: [] } }).verdict).toBe("deny");
  });

  test("a plan-mode run writes its plan file through the engine", async () => {
    const { root, stateDir } = setup();
    const db = openLog(":memory:");
    const planPath = join(stateDir, "plans", "run-plan", "plan.md");
    mkdirSync(join(stateDir, "plans", "run-plan"), { recursive: true });
    const realPlan = join(realpathSync(join(stateDir, "plans", "run-plan")), "plan.md");
    const manifest: GraphManifestSpec = {
      id: "plan-loop",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "r1",
      planEnvelope: { allowedTools: ["read_file", "write_file"], maxEffectClass: "file_write", allowOutsideRoot: true },
      nodes: [
        { id: "r1", kind: "reason", declaredEffectClass: "file_write" },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "r1", to: "s1" }],
    };
    const provider = createStubProvider([
      stubTurn({ calls: [{ name: "write_file", args: { path: realPlan, content: "# the plan" } }, { name: "write_file", args: { path: "a.txt", content: "changed" } }] }),
      stubTurn({ text: "planned" }),
    ]);
    const out = await runGraph(db, "run-plan", manifest, { mode: "plan", projectRoot: root, stateDir, approvePlan: true, provider });
    expect(out.pauseReason).toBe("awaiting-ask");
    expect(readFileSync(planPath, "utf8")).toBe("# the plan");
    const done = await resumeGraph(db, "run-plan", { mode: "plan", projectRoot: root, stateDir, humanApprovalId: "confirm-plan", provider });
    expect(done.status).toBe("succeeded");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("a");
    expect(existsSync(join(stateDir, "plans", "run-plan", "scratch"))).toBe(true);
    const denied = readRun(db, "run-plan").filter((e) => e.kind === "tool.denied").map((e) => JSON.parse(e.payload).reason);
    expect(denied).toEqual(["write_file is not read-tier (plan mode)"]);
    db.close();
  });
});
