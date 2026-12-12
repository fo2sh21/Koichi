import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { readDbBlob } from "../src/core/db-blobs.ts";
import { EVENT_OUTPUT_CAP, capEventOutput } from "../src/graph/engine/event-output-cap.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const MAX_PAYLOAD_BYTES = 262144;

const dirs: string[] = [];
let savedPath: string | undefined;
const EXE = process.platform === "win32" ? ".exe" : "";

beforeAll(() => {
  const bin = mkdtempSync(join(tmpdir(), "lma-payload-cap-bin-"));
  dirs.push(bin);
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

function setup(name: string) {
  const base = join(tmpdir(), `lma-payload-cap-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(root, "gen1.mjs"),
    `for (let i = 0; i < 9000; i++) console.log("line " + i + " " + "x".repeat(30));\n`,
  );
  writeFileSync(
    join(root, "gen2.mjs"),
    `for (let i = 0; i < 4000; i++) console.log("row " + i + " " + "\\u00e9".repeat(30));\n`,
  );
  return { db: openLog(":memory:"), root, opts: { mode: "build" as const, projectRoot: root, stateDir } };
}

function loop(): GraphManifestSpec {
  return {
    id: "provider-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function toolResultPayload(db: ReturnType<typeof openLog>, runId: string) {
  const events = readRun(db, runId).filter((e) => e.kind === "tool.result");
  const found = events.find((e) => (JSON.parse(e.payload) as { tool?: unknown }).tool === "run_cmd");
  if (!found) throw new Error("missing tool.result for run_cmd");
  return found.payload;
}

describe("tool.result event payload cap", () => {
  test("a ~370KB ascii run_cmd output is capped at 262144 bytes", async () => {
    const { db, opts } = setup("ascii");
    try {
      const firstLine = `line 0 ${"x".repeat(30)}`;
      const lastLine = `line 8999 ${"x".repeat(30)}`;
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: "run_cmd", args: { command: "node gen1.mjs" } }] }),
        stubTurn({ text: "done" }),
      ]);
      const out = await runGraph(db, "payload-cap-ascii", loop(), { ...opts, provider, approvalsAllow: ["run_cmd"] });
      expect(out.status).toBe("succeeded");
      const stored = toolResultPayload(db, "payload-cap-ascii");
      expect((JSON.parse(stored) as { ok?: unknown }).ok).toBe(true);
      expect(Buffer.byteLength(stored, "utf8")).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
      expect(stored).toContain(firstLine);
      expect(stored).toContain(lastLine);
      expect(stored).toMatch(/\d+ bytes dropped; full output in blob [0-9a-f]{64}/);
    } finally {
      db.close();
    }
  });

  test("an output under 262144 chars but over 262144 bytes is capped at 262144 bytes", async () => {
    const { db, opts } = setup("multibyte");
    try {
      const firstLine = `row 0 ${"é".repeat(30)}`;
      const lastLine = `row 3999 ${"é".repeat(30)}`;
      expect(firstLine.length).toBeLessThan(MAX_PAYLOAD_BYTES);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: "run_cmd", args: { command: "node gen2.mjs" } }] }),
        stubTurn({ text: "done" }),
      ]);
      const out = await runGraph(db, "payload-cap-multibyte", loop(), { ...opts, provider, approvalsAllow: ["run_cmd"] });
      expect(out.status).toBe("succeeded");
      const stored = toolResultPayload(db, "payload-cap-multibyte");
      expect((JSON.parse(stored) as { ok?: unknown }).ok).toBe(true);
      expect(Buffer.byteLength(stored, "utf8")).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
      expect(stored).toContain(firstLine);
      expect(stored).toContain(lastLine);
      expect(stored).toMatch(/\d+ bytes dropped; full output in blob [0-9a-f]{64}/);
    } finally {
      db.close();
    }
  });

  test("capEventOutput caps a big object but keeps its shape", async () => {
    const db = openLog(":memory:");
    try {
      const lines = Array.from({ length: 10000 }, (_, i) => `line ${i} ${"x".repeat(30)}`);
      const big = lines.join("\n");
      expect(big.length).toBeGreaterThan(EVENT_OUTPUT_CAP);
      const value = { stdout: big, exitCode: 0 };
      const capped = capEventOutput(db, value) as { stdout: string; exitCode: number };
      expect(capped.exitCode).toBe(0);
      expect(capped.stdout.startsWith(lines[0]!)).toBe(true);
      expect(capped.stdout.endsWith(lines[lines.length - 1]!)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(capped), "utf8")).toBeLessThanOrEqual(EVENT_OUTPUT_CAP);
      const ref = /full output in blob ([0-9a-f]{64})/.exec(capped.stdout)?.[1];
      if (!ref) throw new Error("missing blob ref in marker");
      expect(readDbBlob(db, ref).toString("utf8")).toBe(JSON.stringify(value));
      const small = { a: 1 };
      expect(capEventOutput(db, small)).toBe(small);
    } finally {
      db.close();
    }
  });
});
