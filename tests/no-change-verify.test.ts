import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { recordNoChange } from "../src/graph/engine/no-change.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
let root = "";
let stateDir = "";
let savedPath: string | undefined;
const EXE = process.platform === "win32" ? ".exe" : "";
const registry = createRegistry([runCmdTool]);

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), "lma-no-change-"));
  dirs.push(base);
  root = join(base, "proj");
  const bin = join(base, "bin");
  stateDir = join(base, "state");
  for (const d of [root, bin, stateDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, "noop.mjs"), "process.stdout.write('ok');\n");
  writeFileSync(join(root, "writes.mjs"), 'require("node:fs").writeFileSync("out.txt", String(Date.now()));\n');
  const nodeLink = join(bin, `node${EXE}`);
  try {
    linkSync(process.execPath, nodeLink);
  } catch {
    copyFileSync(process.execPath, nodeLink);
  }
  savedPath = process.env.PATH;
  process.env.PATH = [bin, savedPath ?? ""].join(delimiter);
});

afterAll(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function manifest(id: string, command: string): GraphManifestSpec {
  return {
    id,
    version: "1.0.0",
    tier: "auto",
    entryNodeId: "act-1",
    nodes: [
      { id: "act-1", kind: "act", tool: "run_cmd", args: { command } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "act-1", to: "stop-1" }],
    envelope: { allowedTools: ["run_cmd"], maxEffectClass: "persistent_effect", allowOutsideRoot: false },
  } as GraphManifestSpec;
}

async function run(id: string, command: string) {
  const db = openLog(":memory:");
  try {
    const out = await runGraph(db, id, manifest(id, command), { mode: "build", projectRoot: root, stateDir, registry, approvePlan: true });
    return { out, kinds: readRun(db, id).map((e) => e.kind) };
  } finally {
    db.close();
  }
}

test("auto: a command that leaves the project tree unchanged counts as checked", async () => {
  const r = await run("no-change", "node noop.mjs");
  expect(r.kinds).toContain("verifier.no_change");
  expect(r.out.status).toBe("succeeded");
});

test("auto: a command that changes a file stays unverified", async () => {
  const r = await run("changed", "node writes.mjs");
  expect(r.kinds).not.toContain("verifier.no_change");
  expect(r.out.status).toBe("done_unverified");
  expect(r.out.reason).toBe("unverified_effect");
});

test("the no-change event is kernel-only", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "forge", { id: "forge", version: "1.0.0" } as never);
    expect(() => appendEvent(db, "forge", "verifier.no_change", { effectEventId: 1 }, { actor: "model" })).toThrow(/kernel-authoritative/);
  } finally {
    db.close();
  }
});

test("commands that may reach past the snapshot get no no-change event", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "scope", { id: "scope", version: "1.0.0" } as never);
    const rc = { db, runId: "scope" } as unknown as RunContext;
    const parent = appendEvent(db, "scope", "tool.result", { tool: "run_cmd" }, { actor: "kernel" }).id;
    recordNoChange(rc, "n", parent, "process_spawn", { outsideWrite: true, command: "node a.mjs" });
    recordNoChange(rc, "n", parent, "process_spawn", { inProjectRoot: false, command: "node a.mjs" });
    recordNoChange(rc, "n", parent, "process_spawn", { command: "git stash" });
    recordNoChange(rc, "n", parent, "process_spawn", { command: "bun test && git checkout -b x" });
    recordNoChange(rc, "n", parent, "network_call", { command: "curl x" });
    expect(readRun(db, "scope").filter((e) => e.kind === "verifier.no_change").length).toBe(0);
    recordNoChange(rc, "n", parent, "process_spawn", { outsideWrite: false, inProjectRoot: true, command: "node a.mjs" });
    expect(readRun(db, "scope").filter((e) => e.kind === "verifier.no_change").length).toBe(1);
  } finally {
    db.close();
  }
});
